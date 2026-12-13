import {
  Cause,
  Channel,
  Duration,
  Effect,
  Option,
  Predicate,
  Pull,
  Redacted,
  Schema,
  Stream,
} from "effect";
import { Sse } from "effect/encoding";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

const safeRequest = HttpClientRequest.post("https://provider.invalid/");

const decodeJsonString = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Json)
);

export const sanitizeEncodeError = (provider: string) =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.EncodeError({
      request: safeRequest,
      description: `${provider} web search request could not be encoded`,
    }),
  });

const sanitizeTransportError = (provider: string) =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({
      request: safeRequest,
      description: `${provider} web search request failed`,
    }),
  });

const sanitizeReadError = (provider: string) =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({
      request: safeRequest,
      description: `${provider} web search response stream failed`,
    }),
  });

export const runSearch = <A, E, R>(
  timeoutMs: number,
  effect: Effect.Effect<A, E, R>
) =>
  Effect.yieldNow.pipe(
    Effect.andThen(effect),
    Effect.timeoutOrElse({
      duration: Duration.millis(timeoutMs),
      orElse: () =>
        Effect.fail(
          new DOMException("The operation timed out.", "TimeoutError")
        ),
    })
  );

const safeEncodeComponent = (value: string) => {
  try {
    return encodeURIComponent(value);
  } catch {
    return value;
  }
};

export const sanitizeProviderMessage = (
  message: string,
  credentials: readonly Redacted.Redacted[] = []
) => {
  let sanitized = message;

  for (const credential of credentials) {
    const secret = Redacted.value(credential);

    if (secret.length === 0) {
      continue;
    }

    sanitized = sanitized.replaceAll(secret, "[REDACTED]");
    const encoded = safeEncodeComponent(secret);

    if (encoded !== secret) {
      sanitized = sanitized.replaceAll(encoded, "[REDACTED]");
    }
  }

  return sanitized
    .replaceAll(
      /(?<quote>["']?)(?<key>\b(?:api[ _-]?key|x-goog-api-key|authorization|access[ _-]?token|refresh[ _-]?token|key)\b)\k<quote>(?<separator>\s*[:=]\s*)(?:Bearer\s+)?(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu,
      "$<quote>$<key>$<quote>$<separator>[REDACTED]"
    )
    .replaceAll(/\bBearer\s+[^\s,;]+/giu, "Bearer [REDACTED]")
    .replaceAll(/\bhttps?:\/\/[^\s"'<>]+/giu, "[REDACTED]")
    .replaceAll(/\b(?:sk|pk)-[A-Za-z0-9._-]{6,}\b/giu, "[REDACTED]")
    .replaceAll(/\bAIza[A-Za-z0-9_-]{20,}\b/gu, "[REDACTED]");
};

const imfFixdate =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/u;

const rfc850Date =
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT$/u;

const asctimeDate =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?: \d|\d{2}) \d{2}:\d{2}:\d{2} \d{4}$/u;

const containsCredential = (
  value: string,
  credentials: readonly Redacted.Redacted[]
) =>
  credentials.some((credential) => {
    const secret = Redacted.value(credential);

    if (secret.length === 0) {
      return false;
    }

    if (value.includes(secret)) {
      return true;
    }

    const encoded = safeEncodeComponent(secret);

    return encoded !== secret && value.includes(encoded);
  });

const parseHttpDate = (value: string) => {
  if (imfFixdate.test(value) || rfc850Date.test(value)) {
    return Date.parse(value);
  }

  if (asctimeDate.test(value)) {
    return Date.parse(`${value} GMT`);
  }

  return Number.NaN;
};

const safeRetryAfter = (
  value: string | undefined,
  credentials: readonly Redacted.Redacted[]
) => {
  if (value === undefined) {
    return null;
  }

  const trimmed = value.trim();

  if (trimmed.length === 0 || containsCredential(trimmed, credentials)) {
    return null;
  }

  let normalized: string | null = null;

  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    normalized = Number.isFinite(seconds) ? String(seconds) : null;
  } else {
    const timestamp = parseHttpDate(trimmed);
    normalized = Number.isFinite(timestamp)
      ? new Date(timestamp).toUTCString()
      : null;
  }

  if (normalized === null || containsCredential(normalized, credentials)) {
    return null;
  }

  return normalized;
};

export const isJsonObject = (
  value: Schema.Json | undefined
): value is Schema.JsonObject => Predicate.isObject(value);

export const isJsonArray = (
  value: Schema.Json | undefined
): value is Schema.JsonArray => Array.isArray(value);

const extractErrorDetail = (body: Schema.Json) => {
  const target = isJsonArray(body) && body.length === 1 ? body[0] : body;

  if (!isJsonObject(target)) {
    return null;
  }

  if (isJsonObject(target.error) && Predicate.isString(target.error.message)) {
    return target.error.message;
  }

  if (Predicate.isString(target.error)) {
    return target.error;
  }

  return null;
};

const providerError = Effect.fnUntraced(function* providerError(
  response: HttpClientResponse.HttpClientResponse,
  provider: string,
  credentials: readonly Redacted.Redacted[] = []
) {
  let detail: string | null = null;

  const text = yield* response.text.pipe(
    Effect.catch(() => Effect.succeed(""))
  );

  if (text.length > 0) {
    const body = yield* decodeJsonString(text).pipe(
      Effect.catch(() => Effect.succeed(undefined))
    );

    if (body !== undefined) {
      detail = extractErrorDetail(body);
    }
  }

  const sanitizedDetail =
    detail === null || detail.length === 0
      ? undefined
      : sanitizeProviderMessage(detail, credentials);

  const description = `${provider} web search failed (HTTP ${response.status})${sanitizedDetail === undefined || sanitizedDetail.length === 0 ? "" : `: ${sanitizedDetail}`}`;
  const headers = new Headers();

  const retryAfter = safeRetryAfter(
    response.headers["retry-after"],
    credentials
  );

  if (retryAfter !== null) {
    headers.set("retry-after", retryAfter);
  }

  const safeResponse = HttpClientResponse.fromWeb(
    safeRequest,
    new Response(null, { status: response.status, headers })
  );

  return yield* Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.StatusCodeError({
        request: safeRequest,
        response: safeResponse,
        description,
      }),
    })
  );
});

export const executeJsonRequest = Effect.fnUntraced(
  function* executeJsonRequest<A, E>(
    client: HttpClient.HttpClient,
    provider: string,
    baseRequest: HttpClientRequest.HttpClientRequest,
    body: Schema.Json,
    credentials: readonly Redacted.Redacted[],
    onResponse: (
      response: HttpClientResponse.HttpClientResponse
    ) => Effect.Effect<A, E>
  ) {
    const request = yield* HttpClientRequest.bodyJson(body)(baseRequest).pipe(
      Effect.mapError(() => sanitizeEncodeError(provider))
    );

    return yield* Effect.scoped(
      Effect.gen(function* scopedRequest() {
        const response = yield* HttpClient.withScope(client)
          .execute(request)
          .pipe(
            Effect.mapError(() => sanitizeTransportError(provider)),
            Effect.provideService(FetchHttpClient.RequestInit, {
              redirect: "error",
            }),
            Effect.provideService(HttpClient.TracerDisabledWhen, () => true)
          );

        if (response.status < 200 || response.status >= 300) {
          return yield* providerError(response, provider, credentials);
        }

        return yield* onResponse(response);
      })
    );
  }
);

export const readJSON = Effect.fnUntraced(function* readJSON(
  response: HttpClientResponse.HttpClientResponse,
  provider: string
) {
  const text = yield* response.text.pipe(
    Effect.mapError(() => sanitizeReadError(provider))
  );

  return yield* decodeJsonString(text).pipe(
    Effect.mapError(
      () => new Error("Invalid provider response: body is not valid JSON")
    )
  );
});

const parseSSEPayload = (payload: string, provider: string) =>
  decodeJsonString(payload).pipe(
    Effect.mapError(
      () =>
        new Error(
          `Invalid ${provider} web search response: malformed stream event`
        )
    )
  );

const makeSseDataChannel = (skipDone: boolean) =>
  Channel.fromTransform<
    readonly [string, ...string[]],
    HttpClientError.HttpClientError,
    unknown,
    readonly [string, ...string[]],
    HttpClientError.HttpClientError,
    unknown,
    never,
    never,
    never
  >((upstream) =>
    Effect.sync(() => {
      const queue: string[] = [];
      let doneState: Option.Option<unknown> = Option.none();

      const parser = Sse.makeParser(
        (event) => {
          if (event._tag !== "Event") {
            return;
          }

          const payload = event.data.trim();

          if (payload.length === 0 || (skipDone && payload === "[DONE]")) {
            return;
          }

          queue.push(payload);
        },
        { maxEventSize: Number.POSITIVE_INFINITY }
      );

      const nextQueued = () => {
        const next = queue.shift();

        if (next !== undefined) {
          const chunk: readonly [string, ...string[]] = [next];

          return Effect.succeed(chunk);
        }

        if (Option.isSome(doneState)) {
          return Cause.done(doneState.value);
        }

        return null;
      };

      const pull: Pull.Pull<
        readonly [string, ...string[]],
        HttpClientError.HttpClientError,
        unknown
      > = Effect.suspend(() => {
        const immediate = nextQueued();

        if (immediate !== null) {
          return immediate;
        }

        return upstream.pipe(
          Effect.map((chunks) => ({ _tag: "Chunk" as const, chunks })),
          Pull.catchDone((leftover) =>
            Effect.succeed({ _tag: "Done" as const, leftover })
          ),
          Effect.flatMap((step) => {
            if (step._tag === "Done") {
              doneState = Option.some(step.leftover);
              parser.feed("\n\n");

              return pull;
            }

            for (const text of step.chunks) {
              parser.feed(text);
            }

            return pull;
          })
        );
      });

      return pull;
    })
  );

export const sseEvents = (
  response: HttpClientResponse.HttpClientResponse,
  provider: string,
  skipDone = false
) =>
  Stream.unwrap(
    Effect.suspend(() => {
      const webResponse = HttpClientResponse.toWeb(response);

      if (Option.isNone(webResponse) || webResponse.value.body === null) {
        return Effect.fail(
          new Error(`${provider} web search response has no body`)
        );
      }

      const { body } = webResponse.value;

      return Effect.succeed(
        Stream.fromReadableStream({
          evaluate: () => body,
          onError: () => sanitizeReadError(provider),
          releaseLockOnEnd: true,
        }).pipe(
          Stream.decodeText(),
          Stream.pipeThroughChannel(makeSseDataChannel(skipDone)),
          Stream.mapEffect((payload) => parseSSEPayload(payload, provider))
        )
      );
    })
  );
