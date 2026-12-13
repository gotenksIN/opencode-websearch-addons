import { Effect, Predicate, Stream } from "effect";
import type { Redacted, Schema } from "effect";
import { HttpClientRequest } from "effect/http";
import type { HttpClient, HttpClientResponse } from "effect/http";

import { resolveCredential } from "./auth.js";
import type { IntegrationContext } from "./auth.js";
import type { OpenAIOptions } from "./config.js";
import {
  executeJsonRequest,
  isJsonArray,
  isJsonObject,
  readJSON,
  runSearch,
  sanitizeProviderMessage,
  sseEvents,
} from "./http.js";
import {
  SourceCollector,
  isSourceURL,
  parsedTimestamp,
  sliceSpan,
} from "./sources.js";

const publicEndpoint = "https://api.openai.com/v1/responses";
const codexEndpoint = "https://chatgpt.com/backend-api/codex/responses";

const buildResponsesBody = (config: OpenAIOptions, query: string) => {
  const tool: Record<string, Schema.Json> = {};
  tool.type = "web_search";
  tool.search_context_size = config.searchContextSize;
  tool.external_web_access = true;

  if (config.userLocation !== undefined) {
    const location: Record<string, string> = {};

    for (const [key, value] of Object.entries(config.userLocation)) {
      if (value !== undefined && value.length > 0) {
        location[key] = value;
      }
    }

    if (Object.keys(location).length > 0) {
      tool.user_location = { type: "approximate", ...location };
    }
  }

  const body: Record<string, Schema.Json> = {};
  body.model = config.model;
  body.input = [
    { role: "user", content: [{ type: "input_text", text: query }] },
  ];
  body.tools = [tool];
  body.reasoning = { effort: config.reasoningEffort };
  body.include = ["web_search_call.action.sources"];
  body.store = false;
  body.stream = true;

  return body;
};

const incompleteError = (
  response: Schema.JsonObject,
  credentials: readonly Redacted.Redacted[]
) => {
  const details = isJsonObject(response.incomplete_details)
    ? response.incomplete_details
    : {};

  const reason = Predicate.isString(details.reason)
    ? sanitizeProviderMessage(details.reason, credentials)
    : "unknown reason";

  return new Error(`OpenAI web search incomplete: ${reason}`);
};

const streamErrorMessage = (payload: Schema.JsonObject) => {
  const response = isJsonObject(payload.response) ? payload.response : {};
  const responseError = isJsonObject(response.error) ? response.error : {};
  const error = isJsonObject(payload.error) ? payload.error : {};
  let message: string | undefined;
  let code: string | undefined;

  for (const value of [payload.message, error.message, responseError.message]) {
    if (Predicate.isString(value) && value.length > 0) {
      message = value;
      break;
    }
  }

  for (const value of [payload.code, error.code, responseError.code]) {
    if (Predicate.isString(value) && value.length > 0) {
      code = value;
      break;
    }
  }

  if (message !== undefined && code !== undefined) {
    return `${code}: ${message}`;
  }

  return message ?? code ?? "unknown error";
};

const readOutputItems = Effect.fnUntraced(function* readOutputItems(
  response: HttpClientResponse.HttpClientResponse,
  credentials: readonly Redacted.Redacted[]
) {
  const body = yield* readJSON(response, "OpenAI");

  if (!isJsonObject(body)) {
    return yield* Effect.fail(
      new Error("Invalid OpenAI web search response: body is not an object")
    );
  }

  if (body.status === "incomplete") {
    return yield* Effect.fail(incompleteError(body, credentials));
  }

  if (body.status === "failed" || isJsonObject(body.error)) {
    const message = streamErrorMessage(body);

    return yield* Effect.fail(
      new Error(
        `OpenAI web search failed: ${sanitizeProviderMessage(message, credentials)}`
      )
    );
  }

  if (body.error !== undefined && body.error !== null) {
    return yield* Effect.fail(
      new Error("Invalid OpenAI web search response: malformed error")
    );
  }

  if (!isJsonArray(body.output)) {
    return yield* Effect.fail(
      new TypeError("Invalid OpenAI web search response: missing output")
    );
  }

  return body.output;
});

const collectOutputItems = Effect.fnUntraced(function* collectOutputItems(
  response: HttpClientResponse.HttpClientResponse,
  credentials: readonly Redacted.Redacted[]
) {
  const contentType = (response.headers["content-type"] ?? "")
    .trim()
    .toLowerCase();

  if (contentType.length > 0 && !contentType.includes("text/event-stream")) {
    return yield* readOutputItems(response, credentials);
  }

  const items: Schema.Json[] = [];
  let completed: Schema.JsonArray | undefined;
  let terminal = false;

  yield* Stream.runForEachWhile(
    sseEvents(response, "OpenAI", true),
    (payload) => {
      if (!isJsonObject(payload)) {
        return Effect.succeed(true);
      }

      if (
        payload.type === "response.output_item.done" &&
        isJsonObject(payload.item)
      ) {
        items.push(payload.item);

        return Effect.succeed(true);
      }

      if (payload.type === "response.incomplete") {
        return Effect.fail(
          incompleteError(
            isJsonObject(payload.response) ? payload.response : {},
            credentials
          )
        );
      }

      if (payload.type === "response.completed") {
        terminal = true;

        const output = isJsonObject(payload.response)
          ? payload.response.output
          : undefined;

        if (isJsonArray(output)) {
          completed = output;
        }

        return Effect.succeed(false);
      }

      if (payload.type === "response.failed" || payload.type === "error") {
        const message = streamErrorMessage(payload);

        return Effect.fail(
          new Error(
            `OpenAI web search failed: ${sanitizeProviderMessage(message, credentials)}`
          )
        );
      }

      return Effect.succeed(true);
    }
  );

  if (!terminal) {
    return yield* Effect.fail(
      new Error(
        "Invalid OpenAI web search response: stream ended without a terminal event"
      )
    );
  }

  return completed !== undefined && completed.length > 0 ? completed : items;
});

interface TextRange {
  readonly start: number;
  readonly end: number;
}

const citationMarker =
  /^(?:\(?\[[^\]\r\n]*\]\(https?:\/\/(?:\([^\s()\r\n]*\)|[^\s()\r\n])[^\s()\r\n]*(?:\([^\s()\r\n]*\)[^\s()\r\n]*)*\)\)?|\[\d+(?:[ ,–-]+\d+)*\]|\uE200cite\uE202[^\uE201]+\uE201)$/u;

const markerSeparator = /^[\s.,;:!?]*$/u;
const blankLine = /\r?\n[\t ]*\r?\n/u;
const paragraphBreaks = /\r?\n[\t ]*\r?\n/gu;
const listItemBreaks = /\r?\n(?=[\t ]*(?:[-*+]|\d+[.)])\s)/gu;
const leadingPunctuation = /^[.,;:!?]+\s*/u;

const trimmedMarkerRange = (text: string, start: number, end: number) => {
  const raw = text.slice(start, end);
  const trimmed = raw.trim();

  if (!citationMarker.test(trimmed)) {
    return null;
  }

  const offset = raw.indexOf(trimmed);

  return { start: start + offset, end: start + offset + trimmed.length };
};

const utf16Offset = (text: string, points: number) => {
  let offset = 0;

  for (let count = 0; count < points; count += 1) {
    const point = text.codePointAt(offset);

    if (point === undefined) {
      return null;
    }

    offset += point > 0xff_ff ? 2 : 1;
  }

  return offset;
};

const markerRange = (
  text: string,
  rawStart: Schema.Json | undefined,
  rawEnd: Schema.Json | undefined
) => {
  if (
    !Predicate.isNumber(rawStart) ||
    !Predicate.isNumber(rawEnd) ||
    !Number.isSafeInteger(rawStart) ||
    !Number.isSafeInteger(rawEnd) ||
    rawStart < 0 ||
    rawEnd <= rawStart
  ) {
    return null;
  }

  if (rawEnd <= text.length) {
    const direct = trimmedMarkerRange(text, rawStart, rawEnd);

    if (direct !== null) {
      return direct;
    }
  }

  const start = utf16Offset(text, rawStart);
  const end = utf16Offset(text, rawEnd);

  if (
    start === null ||
    end === null ||
    (start === rawStart && end === rawEnd)
  ) {
    return null;
  }

  return trimmedMarkerRange(text, start, end);
};

const isAdjacent = (text: string, before: TextRange, start: number) => {
  const gap = text.slice(Math.min(before.end, start), start);

  return markerSeparator.test(gap) && !blankLine.test(gap);
};

const groupStart = (
  text: string,
  marker: TextRange,
  markers: readonly TextRange[]
) => {
  let { start } = marker;

  for (let index = markers.length - 1; index >= 0; index -= 1) {
    const other = markers[index];

    if (
      other !== undefined &&
      other.start < start &&
      isAdjacent(text, other, start)
    ) {
      ({ start } = other);
    }
  }

  return start;
};

const lastMatchEnd = (pattern: RegExp, text: string) => {
  let end = 0;

  for (const match of text.matchAll(pattern)) {
    end = match.index + match[0].length;
  }

  return end;
};

const passageBefore = (
  text: string,
  marker: TextRange,
  markers: readonly TextRange[]
) => {
  const start = groupStart(text, marker, markers);
  const before = text.slice(0, start);

  let boundary = Math.max(
    lastMatchEnd(paragraphBreaks, before),
    lastMatchEnd(listItemBreaks, before)
  );

  for (const other of markers) {
    if (other.end <= start && other.end > boundary) {
      boundary = other.end;
    }
  }

  return text.slice(boundary, start).trim().replace(leadingPunctuation, "");
};

const collectPart = (
  text: string,
  annotations: Schema.JsonArray,
  collector: SourceCollector
) => {
  const citations = annotations
    .filter(isJsonObject)
    .filter((annotation) => annotation.type === "url_citation");

  const ranges = citations.map((annotation) =>
    markerRange(text, annotation.start_index, annotation.end_index)
  );

  const markers = ranges
    .filter((range) => range !== null)
    .toSorted((left, right) => left.start - right.start);

  for (const [index, annotation] of citations.entries()) {
    const url = Predicate.isString(annotation.url) ? annotation.url : undefined;

    if (url === undefined || url.length === 0 || !isSourceURL(url)) {
      continue;
    }

    const marker = ranges[index];

    const span =
      marker === undefined || marker === null
        ? sliceSpan(text, annotation.start_index, annotation.end_index)
        : passageBefore(text, marker, markers);

    const title = Predicate.isString(annotation.title)
      ? annotation.title
      : undefined;

    const published = parsedTimestamp(
      annotation.published_date ?? annotation.published
    );

    collector.add(url, { title, published, span });
  }
};

const collectMessage = (
  item: Schema.JsonObject,
  collector: SourceCollector
) => {
  if (!isJsonArray(item.content)) {
    return;
  }

  for (const part of item.content) {
    if (
      isJsonObject(part) &&
      part.type === "output_text" &&
      Predicate.isString(part.text) &&
      isJsonArray(part.annotations)
    ) {
      collectPart(part.text, part.annotations, collector);
    }
  }
};

const collectActionSources = (
  item: Schema.JsonObject,
  collector: SourceCollector
) => {
  const action = isJsonObject(item.action) ? item.action : {};

  if (!isJsonArray(action.sources)) {
    return;
  }

  for (const rawSource of action.sources) {
    if (!isJsonObject(rawSource) || rawSource.type !== "url") {
      continue;
    }

    const url = Predicate.isString(rawSource.url) ? rawSource.url : undefined;

    if (url === undefined || url.length === 0 || !isSourceURL(url)) {
      continue;
    }

    const title = Predicate.isString(rawSource.title)
      ? rawSource.title
      : undefined;

    const published = parsedTimestamp(
      rawSource.published_date ?? rawSource.published
    );

    collector.add(url, { title, published });
  }
};

const normalizeOutput = (output: Schema.JsonArray) => {
  const collector = new SourceCollector();

  for (const rawItem of output) {
    if (!isJsonObject(rawItem)) {
      continue;
    }

    if (rawItem.type === "message") {
      collectMessage(rawItem, collector);
    } else if (rawItem.type === "web_search_call") {
      collectActionSources(rawItem, collector);
    }
  }

  return collector.toResults();
};

const runOpenAIRequest = (
  client: HttpClient.HttpClient,
  endpoint: string,
  auth: {
    readonly token: Redacted.Redacted;
    readonly originator?: string;
    readonly accountID?: string;
  },
  config: OpenAIOptions,
  query: string,
  credentials: readonly Redacted.Redacted[]
) => {
  let baseRequest = HttpClientRequest.post(endpoint).pipe(
    HttpClientRequest.bearerToken(auth.token),
    HttpClientRequest.accept("text/event-stream")
  );

  if (auth.originator !== undefined && auth.originator.length > 0) {
    baseRequest = HttpClientRequest.setHeader(
      baseRequest,
      "originator",
      auth.originator
    );
  }

  if (auth.accountID !== undefined && auth.accountID.length > 0) {
    baseRequest = HttpClientRequest.setHeader(
      baseRequest,
      "chatgpt-account-id",
      auth.accountID
    );
  }

  return executeJsonRequest(
    client,
    "OpenAI",
    baseRequest,
    buildResponsesBody(config, query),
    credentials,
    (response) =>
      collectOutputItems(response, credentials).pipe(
        Effect.map(normalizeOutput)
      )
  );
};

const executeOpenAI = Effect.fnUntraced(function* executeOpenAI(
  ctx: IntegrationContext,
  client: HttpClient.HttpClient,
  config: OpenAIOptions,
  query: string
) {
  const { credential, baseURL } = yield* resolveCredential(ctx, "openai");

  if (credential.type === "key") {
    return yield* runOpenAIRequest(
      client,
      baseURL === undefined ? publicEndpoint : `${baseURL}/responses`,
      { token: credential.key },
      config,
      query,
      [credential.key]
    );
  }

  if (credential.type === "oauth") {
    if (credential.methodID === "chatgpt-token-sharing") {
      return yield* runOpenAIRequest(
        client,
        baseURL === undefined ? publicEndpoint : `${baseURL}/responses`,
        { token: credential.access },
        config,
        query,
        [credential.access, credential.refresh]
      );
    }

    if (
      credential.methodID !== "chatgpt-browser" &&
      credential.methodID !== "chatgpt-headless"
    ) {
      return yield* Effect.fail(
        new Error(
          "Unsupported OpenAI OAuth method; expected chatgpt-token-sharing, chatgpt-browser, or chatgpt-headless"
        )
      );
    }

    const auth = {
      token: credential.access,
      originator: "opencode",
    };

    return yield* runOpenAIRequest(
      client,
      codexEndpoint,
      credential.accountID === undefined
        ? auth
        : { ...auth, accountID: credential.accountID },
      config,
      query,
      [credential.access, credential.refresh]
    );
  }

  return yield* Effect.fail(new Error("Unsupported OpenAI credential type"));
});

export const searchOpenAI = (
  ctx: IntegrationContext,
  client: HttpClient.HttpClient,
  config: OpenAIOptions,
  timeoutMs: number,
  query: string
) => runSearch(timeoutMs, executeOpenAI(ctx, client, config, query));
