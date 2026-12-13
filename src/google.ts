import type { WebSearch } from "@opencode/plugin/effect";
import { DateTime, Effect, Predicate, Redacted, Stream } from "effect";
import type { Schema } from "effect";
import { HttpClientRequest } from "effect/http";
import type { HttpClient, HttpClientResponse } from "effect/http";

import { resolveCredential } from "./auth.js";
import type { IntegrationContext } from "./auth.js";
import type { GoogleOptions, SearchTimeRange } from "./config.js";
import {
  executeJsonRequest,
  isJsonArray,
  isJsonObject,
  readJSON,
  runSearch,
  sanitizeEncodeError,
  sanitizeProviderMessage,
  sseEvents,
} from "./http.js";
import { SourceCollector, isSourceURL, parsedTimestamp } from "./sources.js";

const apiBase = "https://generativelanguage.googleapis.com/v1beta";
const thinkingLevelWire = { minimal: "MINIMAL", low: "LOW", medium: "MEDIUM" };
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

const blockedFinishReasons = new Set([
  "BLOCKED",
  "SAFETY",
  "IMAGE_SAFETY",
  "RECITATION",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "MODEL_ARMOR",
  "IMAGE_PROHIBITED_CONTENT",
  "IMAGE_RECITATION",
  "LANGUAGE",
  "ESCALATION",
  "PUP_LIMITED_DISABLED",
]);

const rangeOffsets = {
  lastDay: { days: 1 },
  lastWeek: { weeks: 1 },
  lastMonth: { months: 1 },
  lastYear: { years: 1 },
} as const;

const stripMilliseconds = (value: DateTime.Utc) =>
  DateTime.formatIso(value).replace(/\.\d{3}Z$/u, "Z");

const timeRangeFilterFor = (
  range: Exclude<SearchTimeRange, "any">,
  now: DateTime.Utc
) => ({
  startTime: stripMilliseconds(DateTime.subtract(now, rangeOffsets[range])),
  endTime: stripMilliseconds(now),
});

const buildGenerateContentBody = Effect.fnUntraced(
  function* buildGenerateContentBody(config: GoogleOptions, query: string) {
    const tool: Record<string, Schema.Json> = {};

    if (config.searchTimeRange === "any") {
      tool.googleSearch = {};
    } else {
      const now = yield* DateTime.now;
      tool.googleSearch = {
        timeRangeFilter: timeRangeFilterFor(config.searchTimeRange, now),
      };
    }

    const body: Record<string, Schema.Json> = {};
    body.contents = [{ role: "user", parts: [{ text: query }] }];
    body.tools = [tool];
    body.generationConfig = {
      thinkingConfig: {
        thinkingLevel: thinkingLevelWire[config.thinkingLevel],
      },
    };

    return body;
  }
);

interface MergedCandidate {
  readonly parts: (string | undefined)[];
  activePartIndex: number;
  lastPartThought?: boolean;
  grounding?: Record<string, Schema.Json>;
  finishReason?: string;
  blockReason?: string;
}

const createMergedCandidate = () => {
  const merged: MergedCandidate = {
    parts: [],
    activePartIndex: 0,
  };

  return merged;
};

const validGenerateContentEnvelope = (body: Schema.JsonObject) => {
  if (body.promptFeedback !== undefined && !isJsonObject(body.promptFeedback)) {
    return false;
  }

  if (body.usageMetadata !== undefined && !isJsonObject(body.usageMetadata)) {
    return false;
  }

  if (body.candidates !== undefined && !isJsonArray(body.candidates)) {
    return false;
  }

  if (isJsonArray(body.candidates)) {
    return body.candidates.every((candidate) => {
      if (!isJsonObject(candidate)) {
        return false;
      }

      if (
        candidate.finishReason !== undefined &&
        !Predicate.isString(candidate.finishReason)
      ) {
        return false;
      }

      if (
        candidate.groundingMetadata !== undefined &&
        !isJsonObject(candidate.groundingMetadata)
      ) {
        return false;
      }

      if (isJsonObject(candidate.groundingMetadata)) {
        const { groundingChunks, groundingSupports } =
          candidate.groundingMetadata;

        if (groundingChunks !== undefined && !isJsonArray(groundingChunks)) {
          return false;
        }

        if (
          groundingSupports !== undefined &&
          !isJsonArray(groundingSupports)
        ) {
          return false;
        }
      }

      if (candidate.content === undefined) {
        return true;
      }

      return (
        isJsonObject(candidate.content) &&
        (candidate.content.parts === undefined ||
          (isJsonArray(candidate.content.parts) &&
            candidate.content.parts.every(
              (part) =>
                isJsonObject(part) &&
                (part.text === undefined || Predicate.isString(part.text)) &&
                (part.thought === undefined ||
                  Predicate.isBoolean(part.thought))
            )))
      );
    });
  }

  return isJsonObject(body.promptFeedback) || isJsonObject(body.usageMetadata);
};

const mergeGrounding = (
  merged: MergedCandidate,
  metadata: Schema.JsonObject
) => {
  if (
    !isJsonArray(metadata.groundingChunks) &&
    !isJsonArray(metadata.groundingSupports)
  ) {
    return;
  }

  merged.grounding ??= {};
  const { grounding } = merged;

  for (const key of ["groundingChunks", "groundingSupports"]) {
    const incoming = metadata[key];

    if (!isJsonArray(incoming)) {
      continue;
    }

    const previous = grounding[key];
    grounding[key] = isJsonArray(previous)
      ? [...previous, ...incoming]
      : [...incoming];
  }
};

const mergeParts = (merged: MergedCandidate, parts: Schema.JsonArray) => {
  if (parts.length === 1) {
    const [part] = parts;

    if (!isJsonObject(part)) {
      return;
    }

    const isThought = part.thought === true;

    if (!isThought && !Predicate.isString(part.text)) {
      return;
    }

    if (merged.lastPartThought === undefined) {
      merged.activePartIndex = 0;
      merged.lastPartThought = isThought;
    } else if (merged.lastPartThought !== isThought) {
      merged.activePartIndex += 1;
      merged.lastPartThought = isThought;
    }

    if (!isThought && Predicate.isString(part.text)) {
      merged.parts[merged.activePartIndex] =
        (merged.parts[merged.activePartIndex] ?? "") + part.text;
    }

    return;
  }

  for (const [index, part] of parts.entries()) {
    if (
      isJsonObject(part) &&
      part.thought !== true &&
      Predicate.isString(part.text)
    ) {
      merged.parts[index] = (merged.parts[index] ?? "") + part.text;
    }
  }

  const lastPart = parts.at(-1);

  if (isJsonObject(lastPart)) {
    merged.activePartIndex = parts.length - 1;
    merged.lastPartThought = lastPart.thought === true;
  }
};

const mergeChunk = Effect.fnUntraced(function* mergeChunk(
  merged: MergedCandidate,
  payload: Schema.Json,
  credentials: readonly Redacted.Redacted[]
) {
  if (!isJsonObject(payload)) {
    return merged;
  }

  if (payload.error !== undefined) {
    if (!isJsonObject(payload.error)) {
      return yield* Effect.fail(
        new Error("Invalid Gemini web search response: malformed stream error")
      );
    }

    const message = Predicate.isString(payload.error.message)
      ? payload.error.message
      : "unknown error";

    return yield* Effect.fail(
      new Error(
        `Gemini web search failed: ${sanitizeProviderMessage(message, credentials)}`
      )
    );
  }

  if (
    isJsonObject(payload.promptFeedback) &&
    Predicate.isString(payload.promptFeedback.blockReason) &&
    payload.promptFeedback.blockReason.length > 0
  ) {
    merged.blockReason = sanitizeProviderMessage(
      payload.promptFeedback.blockReason,
      credentials
    );
  }

  if (!isJsonArray(payload.candidates) || payload.candidates.length === 0) {
    return merged;
  }

  const [candidate] = payload.candidates;

  if (!isJsonObject(candidate)) {
    return merged;
  }

  const content = isJsonObject(candidate.content) ? candidate.content : {};

  if (isJsonArray(content.parts)) {
    mergeParts(merged, content.parts);
  }

  if (isJsonObject(candidate.groundingMetadata)) {
    mergeGrounding(merged, candidate.groundingMetadata);
  }

  if (
    Predicate.isString(candidate.finishReason) &&
    candidate.finishReason.length > 0 &&
    candidate.finishReason !== "FINISH_REASON_UNSPECIFIED"
  ) {
    merged.finishReason = sanitizeProviderMessage(
      candidate.finishReason,
      credentials
    );
  }

  return merged;
});

const hasTerminalMetadata = (merged: MergedCandidate, payload: Schema.Json) =>
  merged.finishReason !== undefined ||
  merged.blockReason !== undefined ||
  (isJsonObject(payload) && isJsonObject(payload.usageMetadata));

const collectGenerateContent = Effect.fnUntraced(
  function* collectGenerateContent(
    response: HttpClientResponse.HttpClientResponse,
    credentials: readonly Redacted.Redacted[]
  ) {
    const contentType = response.headers["content-type"] ?? "";

    if (!contentType.includes("text/event-stream")) {
      const body = yield* readJSON(response, "Gemini");

      if (
        !isJsonObject(body) ||
        (body.error === undefined && !validGenerateContentEnvelope(body))
      ) {
        return yield* Effect.fail(
          new Error(
            "Invalid Gemini web search response: malformed response envelope"
          )
        );
      }

      const merged = yield* mergeChunk(
        createMergedCandidate(),
        body,
        credentials
      );

      if (!hasTerminalMetadata(merged, body)) {
        return yield* Effect.fail(
          new Error(
            "Invalid Gemini web search response: response ended without terminal metadata"
          )
        );
      }

      return merged;
    }

    const merged = createMergedCandidate();
    let terminal = false;

    yield* Stream.runForEach(sseEvents(response, "Gemini"), (payload) =>
      mergeChunk(merged, payload, credentials).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            terminal ||= hasTerminalMetadata(merged, payload);
          })
        )
      )
    );

    if (!terminal) {
      return yield* Effect.fail(
        new Error(
          "Invalid Gemini web search response: stream ended without a terminal event"
        )
      );
    }

    return merged;
  }
);

const collectChunks = (
  chunks: Schema.JsonArray,
  collector: SourceCollector
) => {
  const chunkIndexToURL = new Map<number, string>();

  for (const [index, rawChunk] of chunks.entries()) {
    if (!isJsonObject(rawChunk)) {
      continue;
    }

    const web = isJsonObject(rawChunk.web) ? rawChunk.web : {};
    const url = Predicate.isString(web.uri) ? web.uri : undefined;

    if (url === undefined || url.length === 0 || !isSourceURL(url)) {
      continue;
    }

    const title = Predicate.isString(web.title) ? web.title : undefined;
    const published = parsedTimestamp(web.published_date ?? web.published);
    collector.add(url, { title, published });
    chunkIndexToURL.set(index, url);
  }

  return chunkIndexToURL;
};

const getEncodedPart = (
  encodedParts: Map<number, Uint8Array>,
  partIndex: number,
  part: string
) => {
  let bytes = encodedParts.get(partIndex);

  if (bytes === undefined) {
    bytes = textEncoder.encode(part);
    encodedParts.set(partIndex, bytes);
  }

  return bytes;
};

const segmentSpan = (
  part: string,
  segment: Schema.JsonObject,
  encodedParts: Map<number, Uint8Array>,
  partIndex: number
) => {
  const supplied =
    Predicate.isString(segment.text) && part.includes(segment.text)
      ? segment.text
      : "";

  const start = segment.startIndex ?? 0;
  const end = segment.endIndex;

  if (
    !Predicate.isNumber(start) ||
    !Predicate.isNumber(end) ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start
  ) {
    return supplied;
  }

  const bytes = getEncodedPart(encodedParts, partIndex, part);

  if (end > bytes.length) {
    return supplied;
  }

  try {
    return textDecoder.decode(bytes.subarray(start, end));
  } catch {
    return supplied;
  }
};

const collectSupports = (
  merged: MergedCandidate,
  chunkIndexToURL: ReadonlyMap<number, string>,
  collector: SourceCollector
) => {
  const supports = merged.grounding?.groundingSupports;

  if (!isJsonArray(supports)) {
    return;
  }

  const encodedParts = new Map<number, Uint8Array>();

  for (const rawSupport of supports) {
    if (!isJsonObject(rawSupport)) {
      continue;
    }

    const segment = isJsonObject(rawSupport.segment) ? rawSupport.segment : {};
    const partIndex = segment.partIndex ?? 0;

    if (
      !Predicate.isNumber(partIndex) ||
      !Number.isSafeInteger(partIndex) ||
      partIndex < 0
    ) {
      continue;
    }

    const part = merged.parts[partIndex];

    if (part === undefined) {
      continue;
    }

    const span = segmentSpan(part, segment, encodedParts, partIndex);

    if (span.length === 0 || !isJsonArray(rawSupport.groundingChunkIndices)) {
      continue;
    }

    for (const rawIndex of rawSupport.groundingChunkIndices) {
      if (!Predicate.isNumber(rawIndex)) {
        continue;
      }

      const url = chunkIndexToURL.get(rawIndex);

      if (url === undefined) {
        continue;
      }

      collector.add(url, { span });
    }
  }
};

const normalizeGenerateContent = Effect.fnUntraced(
  function* normalizeGenerateContent(merged: MergedCandidate) {
    const { finishReason, blockReason } = merged;

    if (blockReason !== undefined && blockReason.length > 0) {
      return yield* Effect.fail(
        new Error(
          `Gemini web search blocked by the provider (prompt block reason ${blockReason})`
        )
      );
    }

    if (finishReason !== undefined && finishReason !== "STOP") {
      const message = blockedFinishReasons.has(finishReason)
        ? `Gemini web search blocked by the provider (finish reason ${finishReason})`
        : `Gemini web search failed (finish reason ${finishReason})`;

      return yield* Effect.fail(new Error(message));
    }

    const chunks = merged.grounding?.groundingChunks;

    if (!isJsonArray(chunks)) {
      const empty: readonly WebSearch.Result[] = [];

      return empty;
    }

    const collector = new SourceCollector();
    const chunkIndexToURL = collectChunks(chunks, collector);
    collectSupports(merged, chunkIndexToURL, collector);

    return collector.toResults();
  }
);

const executeGoogle = Effect.fnUntraced(function* executeGoogle(
  ctx: IntegrationContext,
  client: HttpClient.HttpClient,
  config: GoogleOptions,
  query: string
) {
  const { credential, baseURL } = yield* resolveCredential(ctx, "google");

  if (credential.type !== "key") {
    return yield* Effect.fail(
      new Error("Unsupported Google credential type; expected a key credential")
    );
  }

  const encodedModel = yield* Effect.try({
    try: () => encodeURIComponent(config.model),
    catch: () => sanitizeEncodeError("Gemini"),
  });

  const endpoint = `${baseURL ?? apiBase}/models/${encodedModel}:streamGenerateContent?alt=sse`;
  const payload = yield* buildGenerateContentBody(config, query);

  const baseRequest = HttpClientRequest.post(endpoint).pipe(
    HttpClientRequest.accept("text/event-stream"),
    HttpClientRequest.setHeader(
      "x-goog-api-key",
      Redacted.value(credential.key)
    )
  );

  const credentials = [credential.key];

  return yield* executeJsonRequest(
    client,
    "Gemini",
    baseRequest,
    payload,
    credentials,
    (response) =>
      collectGenerateContent(response, credentials).pipe(
        Effect.flatMap(normalizeGenerateContent)
      )
  );
});

export const searchGoogle = (
  ctx: IntegrationContext,
  client: HttpClient.HttpClient,
  config: GoogleOptions,
  timeoutMs: number,
  query: string
) => runSearch(timeoutMs, executeGoogle(ctx, client, config, query));
