import { defineConfig } from "oxlint";
import antiSlop from "ultracite/oxlint/anti-slop";
import core from "ultracite/oxlint/core";
import landmines from "ultracite/oxlint/landmines";

export default defineConfig({
  extends: [core, antiSlop, landmines],
  jsPlugins: landmines.jsPlugins,
  env: core.env,
  ignorePatterns: core.ignorePatterns,
  options: {
    typeAware: true,
  },
  rules: {
    "no-console": "error",
    "no-restricted-imports": [
      "error",
      {
        paths: [
          {
            name: "bun:test",
            importNames: ["jest", "mock", "spyOn"],
            message:
              "Mocks and spies are forbidden; test against the real host and APIs.",
          },
          {
            name: "msw",
            message:
              "Network mocking is forbidden; test against the real host and APIs.",
          },
          {
            name: "node:http",
            message:
              "Loopback servers are forbidden; test against the real host and APIs.",
          },
          {
            name: "node:https",
            message:
              "Loopback servers are forbidden; test against the real host and APIs.",
          },
          {
            name: "node:http2",
            message:
              "Loopback servers are forbidden; test against the real host and APIs.",
          },
          {
            name: "node:net",
            message:
              "Loopback servers are forbidden; test against the real host and APIs.",
          },
        ],
        patterns: [
          {
            group: ["msw/*"],
            message:
              "Network mocking is forbidden; test against the real host and APIs.",
          },
        ],
      },
    ],
    "no-restricted-properties": [
      "error",
      {
        object: "Bun",
        property: "serve",
        message:
          "Loopback servers are forbidden; test against the real host and APIs.",
      },
    ],
    "oxc/no-accumulating-spread": "error",
    "anti-slop/no-runtime-typeof": ["error", { allowInTypeGuards: false }],
    "landmines-testing/no-flake-masking": [
      "error",
      { allow: { "test/live.test.ts": 3 } },
    ],
  },
});
