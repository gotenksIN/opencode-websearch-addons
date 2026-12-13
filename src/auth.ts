import { Provider } from "@opencode/plugin/effect";
import type { Credential, Plugin } from "@opencode/plugin/effect";
import { Effect, Predicate, Redacted } from "effect";

export type IntegrationContext = Pick<
  Plugin.Context,
  "integration" | "provider"
>;

export type ResolvedCredential =
  | {
      readonly type: "key";
      readonly key: Redacted.Redacted;
    }
  | {
      readonly type: "oauth";
      readonly methodID: string;
      readonly access: Redacted.Redacted;
      readonly refresh: Redacted.Redacted;
      readonly accountID?: string;
    }
  | {
      readonly type: "other";
    };

export interface ResolvedAuth {
  readonly credential: ResolvedCredential;
  readonly baseURL?: string;
}

const extractAccountID = (credential: Credential.OAuth) => {
  const { metadata } = credential;
  const account = Predicate.isObject(metadata) ? metadata.accountID : undefined;

  return Predicate.isString(account) && account.length > 0
    ? account
    : undefined;
};

const toResolvedCredential = (credential: Credential.Value) => {
  let resolved: ResolvedCredential = { type: "other" };

  if (credential.type === "key") {
    resolved = {
      type: "key",
      key: Redacted.make(credential.key),
    };
  } else if (credential.type === "oauth") {
    const accountID = extractAccountID(credential);

    const base = {
      type: "oauth",
      methodID: credential.methodID,
      access: Redacted.make(credential.access),
      refresh: Redacted.make(credential.refresh),
    } as const;

    resolved = accountID === undefined ? base : { ...base, accountID };
  }

  return resolved;
};

const parseBaseURL = (
  settings: Provider.Settings | undefined,
  providerID: string
) => {
  const rawBaseURL: unknown = Predicate.isObject(settings)
    ? settings.baseURL
    : undefined;

  if (rawBaseURL === undefined) {
    return Effect.succeed(undefined);
  }

  if (!Predicate.isString(rawBaseURL)) {
    return Effect.fail(
      new Error(`Invalid ${providerID} provider settings.baseURL`)
    );
  }

  const trimmed = rawBaseURL.trim();

  if (trimmed.length === 0) {
    return Effect.succeed(undefined);
  }

  if (!URL.canParse(trimmed)) {
    return Effect.fail(
      new Error(`Invalid ${providerID} provider settings.baseURL`)
    );
  }

  const parsed = new URL(trimmed);

  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0 ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    parsed.username.length > 0 ||
    parsed.password.length > 0
  ) {
    return Effect.fail(
      new Error(`Invalid ${providerID} provider settings.baseURL`)
    );
  }

  return Effect.succeed(trimmed.replace(/\/+$/u, ""));
};

export const resolveCredential = Effect.fnUntraced(function* resolveCredential(
  ctx: IntegrationContext,
  integrationID: string
) {
  const connection = yield* ctx.integration.connection.active(integrationID);

  if (!connection) {
    const provider = yield* ctx.provider
      .get({ providerID: Provider.ID.make(integrationID) })
      .pipe(Effect.catch(() => Effect.succeed(undefined)));

    const settings = provider?.data?.settings;

    const apiKey: unknown = Predicate.isObject(settings)
      ? settings.apiKey
      : undefined;

    if (Predicate.isString(apiKey) && apiKey.trim().length > 0) {
      const baseURL = yield* parseBaseURL(settings, integrationID);

      return {
        credential: {
          type: "key",
          key: Redacted.make(apiKey.trim()),
        },
        baseURL,
      } satisfies ResolvedAuth;
    }

    return yield* Effect.fail(
      new Error(
        `No active ${integrationID} connection. Connect the ${integrationID} integration in OpenCode first.`
      )
    );
  }

  const rawCredential = yield* ctx.integration.connection
    .resolve(connection)
    .pipe(
      Effect.mapError(
        () =>
          new Error(
            `Unable to resolve ${integrationID} credentials. Reconnect the ${integrationID} integration and try again.`
          )
      )
    );

  if (!rawCredential) {
    return yield* Effect.fail(
      new Error(
        `Unable to resolve ${integrationID} credentials. Reconnect the ${integrationID} integration and try again.`
      )
    );
  }

  const credential = toResolvedCredential(rawCredential);

  const provider = yield* ctx.provider
    .get({ providerID: Provider.ID.make(integrationID) })
    .pipe(
      Effect.mapError(
        () =>
          new Error(
            `Unable to read ${integrationID} provider settings. Try again.`
          )
      )
    );

  const baseURL = yield* parseBaseURL(provider?.data?.settings, integrationID);

  return { credential, baseURL } satisfies ResolvedAuth;
});
