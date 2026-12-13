import type { Plugin } from "@opencode/plugin/effect";
import { Effect, Schema } from "effect";

const reasoningEffortSchema = Schema.Literals([
  "none",
  "minimal",
  "low",
  "medium",
]);

export type ReasoningEffort = typeof reasoningEffortSchema.Type;

const thinkingLevelSchema = Schema.Literals(["minimal", "low", "medium"]);

export type ThinkingLevel = typeof thinkingLevelSchema.Type;

const searchContextSizeSchema = Schema.Literals(["low", "medium", "high"]);

export type SearchContextSize = typeof searchContextSizeSchema.Type;

const searchTimeRangeSchema = Schema.Literals([
  "any",
  "lastDay",
  "lastWeek",
  "lastMonth",
  "lastYear",
]);

export type SearchTimeRange = typeof searchTimeRangeSchema.Type;

const modelSchema = Schema.String.check(Schema.isBetweenLength(1, 100));

const timeoutMsSchema = Schema.Int.check(
  Schema.isBetween({ minimum: 100, maximum: 120_000 })
);

const userLocationSchema = Schema.Struct({
  city: Schema.optional(Schema.String),
  country: Schema.optional(Schema.String),
  region: Schema.optional(Schema.String),
  timezone: Schema.optional(Schema.String),
});

export type UserLocation = typeof userLocationSchema.Type;

const openaiSchema = Schema.Struct({
  model: modelSchema.pipe(
    Schema.withDecodingDefault(Effect.succeed("gpt-6-luna"))
  ),
  reasoningEffort: reasoningEffortSchema.pipe(
    Schema.withDecodingDefault(Effect.succeed("medium" as const))
  ),
  searchContextSize: searchContextSizeSchema.pipe(
    Schema.withDecodingDefault(Effect.succeed("medium" as const))
  ),
  userLocation: Schema.optional(userLocationSchema),
});

export type OpenAIOptions = typeof openaiSchema.Type;

const googleSchema = Schema.Struct({
  model: modelSchema.pipe(
    Schema.withDecodingDefault(Effect.succeed("gemini-3.5-flash-lite"))
  ),
  thinkingLevel: thinkingLevelSchema.pipe(
    Schema.withDecodingDefault(Effect.succeed("medium" as const))
  ),
  searchTimeRange: searchTimeRangeSchema.pipe(
    Schema.withDecodingDefault(Effect.succeed("any" as const))
  ),
});

export type GoogleOptions = typeof googleSchema.Type;

const configSchema = Schema.Struct({
  openai: openaiSchema.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  google: googleSchema.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  timeoutMs: timeoutMsSchema.pipe(
    Schema.withDecodingDefault(Effect.succeed(120_000))
  ),
});

export type PluginConfig = typeof configSchema.Type;

const decodePluginConfig = Schema.decodeUnknownEffect(configSchema, {
  onExcessProperty: "error",
});

export const decodeConfig = (options: Plugin.Context["options"] = {}) =>
  decodePluginConfig(options);
