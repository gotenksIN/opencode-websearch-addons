import { describe, expect, test } from "bun:test";

import { WebSearch } from "@opencode/core/websearch";
import type { Plugin } from "@opencode/plugin/effect";
import { Cause, Exit, Schema } from "effect";

import { createHost } from "./host.test-utils.js";

const fixtureSecret = "fixture-secret-123456";

const fallbackKey = "fallback-placeholder-key";

const setupRejection = async (options: Plugin.Context["options"]) => {
  try {
    const host = await createHost(options);
    await host.close();
  } catch (error) {
    return error;
  }

  throw new Error("Expected plugin setup to reject");
};

const invalidOptions: Plugin.Context["options"][] = [
  { extra: true },
  { openai: [] },
  { openai: { extra: true } },
  { google: "" },
  { google: { extra: true } },
  ...["", "x".repeat(101), 7].map((model) => ({ openai: { model } })),
  { google: { model: false } },
  ...["high", "xhigh", "max", 1].map((reasoningEffort) => ({
    openai: { reasoningEffort },
  })),
  ...["high", false].map((thinkingLevel) => ({ google: { thinkingLevel } })),
  { openai: { searchContextSize: "huge" } },
  { google: { searchTimeRange: "today" } },
  { openai: { userLocation: "London" } },
  { openai: { userLocation: { zip: "" } } },
  { openai: { userLocation: { city: 1 } } },
  ...[99, 120_001, 1.5, "1000"].map((timeoutMs) => ({ timeoutMs })),
];

const invalidBaseURLs: (string | number)[] = [
  123,
  "not-a-url",
  "file:///etc/passwd",
  "https://provider.invalid/v1?x=1",
  "https://provider.invalid/v1#frag",
  `https://user:${fixtureSecret}@provider.invalid/v1`,
];

describe("plugin setup through the real host", () => {
  test("registers both providers and removes them on dispose", async () => {
    const host = await createHost();

    try {
      const registered = await host.providers();
      expect(registered).toHaveLength(2);
      expect(registered).toContainEqual({
        id: WebSearch.ID.make("openai"),
        name: "OpenAI Web Search",
      });
      expect(registered).toContainEqual({
        id: WebSearch.ID.make("google"),
        name: "Gemini Google Search",
      });
      await host.disposePlugin();
      expect(await host.providers()).toEqual([]);
    } finally {
      await host.close();
    }
  });

  test.each(invalidOptions)(
    "setup rejects %p with SchemaError",
    async (options) => {
      const error = await setupRejection(options);
      expect(Schema.isSchemaError(error)).toBe(true);
    }
  );
});

describe("fail-closed credential and settings resolution", () => {
  test("missing connections without a fallback key reject both providers", async () => {
    const host = await createHost();

    try {
      await Array.fromAsync(["openai", "google"], async (provider) => {
        const failure = await host.failureCause(provider);
        expect(failure.message).toBe(
          `No active ${provider} connection. Connect the ${provider} integration in OpenCode first.`
        );
      });
    } finally {
      await host.close();
    }
  });

  test("unsupported credential types and OAuth methods reject before any request", async () => {
    const fallback = {
      apiKey: fallbackKey,
      baseURL: "https://provider.invalid",
    };

    const host = await createHost(
      {},
      new Map([
        ["openai", fallback],
        ["google", fallback],
      ])
    );

    try {
      await host.credential("openai", {
        type: "external",
        methodID: "external",
      });
      const external = await host.failureCause("openai");
      expect(external.message).toBe("Unsupported OpenAI credential type");

      await host.credential("openai", {
        type: "oauth",
        methodID: "unknown",
        access: fixtureSecret,
        refresh: "refresh",
        expires: Date.now() + 3_600_000,
      });
      const unknown = await host.failureCause("openai");
      expect(unknown.message).toStartWith("Unsupported OpenAI OAuth method");
      expect(unknown.message).not.toContain(fixtureSecret);

      await host.credential("google", {
        type: "oauth",
        methodID: "oauth",
        access: fixtureSecret,
        refresh: "refresh",
        expires: Date.now() + 3_600_000,
      });
      const google = await host.failureCause("google");
      expect(google.message).toBe(
        "Unsupported Google credential type; expected a key credential"
      );
    } finally {
      await host.close();
    }
  });

  test.each(invalidBaseURLs)(
    "invalid settings.baseURL (%p) rejects fail-closed before any request",
    async (baseURL) => {
      const providerSettings = { apiKey: fallbackKey, baseURL };

      const host = await createHost(
        {},
        new Map([
          ["openai", providerSettings],
          ["google", providerSettings],
        ])
      );

      try {
        await Array.fromAsync(["openai", "google"], async (provider) => {
          const failure = await host.failureCause(provider);
          expect(failure.message).toBe(
            `Invalid ${provider} provider settings.baseURL`
          );
          expect(failure.message).not.toContain(fixtureSecret);
        });
      } finally {
        await host.close();
      }
    }
  );
});

describe("cancellation", () => {
  test("a pre-aborted signal interrupts both providers", async () => {
    const host = await createHost();

    try {
      const controller = new AbortController();
      controller.abort();

      await Array.fromAsync(["openai", "google"], async (provider) => {
        const exit = await host.queryExit(provider, controller.signal);
        expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(
          true
        );
      });
    } finally {
      await host.close();
    }
  });
});
