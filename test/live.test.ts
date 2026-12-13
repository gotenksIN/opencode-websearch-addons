import { beforeAll, describe, expect, test } from "bun:test";

import type { Provider } from "@opencode/core/provider";
import { WebSearchTool } from "@opencode/core/tool/plugin/websearch";
import { WebSearch } from "@opencode/core/websearch";
import type { Plugin } from "@opencode/plugin/effect";
import { Schema } from "effect";

import { createHost } from "./host.test-utils.js";

const defaultTimeoutMs = 120_000;

const configuredTimeoutMs = 60_000;

const testTimeout = (timeoutMs: number) => timeoutMs + 5000;

const configured = {
  timeoutMs: configuredTimeoutMs,
  openai: { reasoningEffort: "low", searchContextSize: "low" },
  google: { thinkingLevel: "minimal", searchTimeRange: "lastYear" },
};

const searchQuery =
  "Use web search to find the latest stable Bun JavaScript runtime release and its release date. Answer in two short sentences and cite the official Bun blog and the GitHub release page inline.";

const ungroundedQuery =
  "What is 2 + 2? Answer with the number only. Do not search the web and do not cite sources.";

const Output = Schema.Array(
  Schema.Struct({
    url: WebSearch.Result.fields.url,
    title: WebSearch.Result.fields.title,
    published: WebSearch.Result.fields.time.fields.published,
    content: WebSearch.Result.fields.content,
  })
);

interface RenderedSearch {
  readonly output: typeof Output.Type;
  readonly content: string;
}

const Metadata = Schema.Struct({ provider: Schema.String });

const bareLink =
  /^\(?\[[^\]\r\n]*\]\(https?:\/\/(?:\([^\s()\r\n]*\)|[^\s()\r\n])[^\s()\r\n]*(?:\([^\s()\r\n]*\)[^\s()\r\n]*)*\)\)?$/u;

const credentials = Schema.Struct({
  baseURL: Schema.String,
  apiKey: Schema.String,
});

let settings: ReadonlyMap<string, Provider.Settings>;

beforeAll(async () => {
  const reader = await createHost({}, undefined, true).catch(() => {
    throw new Error(
      "Live E2E prerequisite: unable to resolve your OpenCode global provider configuration."
    );
  });

  try {
    settings = await reader.settings();

    for (const id of ["openai", "google"]) {
      const value = settings.get(id);

      if (
        !Schema.is(credentials)(value) ||
        !value.baseURL.trim() ||
        !value.apiKey.trim() ||
        !URL.canParse(value.baseURL)
      ) {
        throw new Error(
          `Live E2E prerequisite: configure ${id} settings.baseURL and settings.apiKey in your OpenCode global config.`
        );
      }
    }
  } finally {
    await reader.close();
  }
}, 15_000);

const live = async (
  provider: string,
  options: Plugin.Context["options"],
  query: string,
  verify: (result: RenderedSearch) => void
) => {
  let host: Awaited<ReturnType<typeof createHost>> | undefined;

  let rendered: RenderedSearch | undefined;

  let failure: Error | undefined;

  try {
    host = await createHost(options, settings);
    const result = await host.render(provider, query);
    const metadata = Schema.decodeUnknownSync(Metadata)(result.metadata);
    expect(metadata.provider).toBe(provider);
    rendered = {
      output: Schema.decodeUnknownSync(Output)(result.output),
      content: Schema.decodeUnknownSync(Schema.String)(result.content),
    };
  } catch {
    failure = new Error(
      `Live ${provider} host E2E failed. Check gateway search support, credentials, model access, and the request budget.`
    );
  }

  try {
    await host?.close();
  } catch {
    failure ??= new Error(`Live ${provider} host cleanup failed.`);
  }

  if (failure) {
    throw failure;
  }

  if (rendered !== undefined) {
    verify(rendered);
  }
};

const expectAttributedSources = ({ output, content }: RenderedSearch) => {
  expect(output.length).toBeGreaterThan(0);
  expect(
    output.some(
      (source) =>
        source.content !== undefined &&
        source.content.trim().length > 0 &&
        !bareLink.test(source.content.trim())
    )
  ).toBe(true);

  for (const source of output) {
    expect(["http:", "https:"]).toContain(new URL(source.url).protocol);
    expect(content.includes(source.url)).toBe(true);

    if (source.published !== undefined) {
      expect(Number.isFinite(new Date(source.published).valueOf())).toBe(true);
    }
  }
};

describe("live host E2E", () => {
  test.each(["openai", "google"])(
    "%s returns attributed web sources with default options",
    async (provider) => {
      await live(provider, {}, searchQuery, expectAttributedSources);
    },
    testTimeout(defaultTimeoutMs)
  );

  test.each(["openai", "google"])(
    "%s returns attributed web sources with configured options",
    async (provider) => {
      await live(provider, configured, searchQuery, expectAttributedSources);
    },
    testTimeout(configuredTimeoutMs)
  );

  test.each(["openai", "google"])(
    "%s returns no results for a prompt without web search",
    async (provider) => {
      await live(
        provider,
        configured,
        ungroundedQuery,
        ({ output, content }) => {
          expect(output.length).toBe(0);
          expect(content === WebSearchTool.NO_RESULTS).toBe(true);
        }
      );
    },
    testTimeout(configuredTimeoutMs)
  );
});
