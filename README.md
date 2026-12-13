# opencode-websearch-addons

This OpenCode plugin adds OpenAI and Gemini native web search providers to the built-in `websearch` tool:

- `openai`: OpenAI Web Search
- `google`: Gemini Google Search

## Installation

Add the plugin and select a provider in `opencode.json` or `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-websearch-addons",
    },
  ],
  "websearch": {
    "provider": "google",
  },
}
```

## Authentication

Connect the selected provider integration in OpenCode before searching.
When no connection is active, the plugin falls back to `apiKey` in that provider's OpenCode settings.

- `openai` accepts API keys and ChatGPT OAuth connections.
- `google` accepts API keys only.

Only the `baseURL` and `apiKey` provider settings apply.
The plugin ignores custom headers and other model settings.
A custom `baseURL` must support the provider's native search API.
Use an `http:` or `https:` `baseURL` without credentials, query parameters, or fragments.
ChatGPT browser and headless OAuth connections always use the ChatGPT endpoint and ignore `baseURL`.

## Options

Configure options on the plugin entry:

```jsonc
{
  "plugins": [
    {
      "package": "opencode-websearch-addons",
      "options": {
        "timeoutMs": 60000,
        "openai": { "reasoningEffort": "low" },
        "google": { "searchTimeRange": "lastMonth" },
      },
    },
  ],
}
```

| Option                     | Default                   | Allowed values                                                      |
| -------------------------- | ------------------------- | ------------------------------------------------------------------- |
| `openai.model`             | `"gpt-6-luna"`            | Non-empty string up to 100 characters                               |
| `openai.reasoningEffort`   | `"medium"`                | `"none"`, `"minimal"`, `"low"`, or `"medium"`                       |
| `openai.searchContextSize` | `"medium"`                | `"low"`, `"medium"`, or `"high"`                                    |
| `openai.userLocation`      | none                      | Object with optional string `city`, `country`, `region`, `timezone` |
| `google.model`             | `"gemini-3.5-flash-lite"` | Non-empty string up to 100 characters                               |
| `google.thinkingLevel`     | `"medium"`                | `"minimal"`, `"low"`, or `"medium"`                                 |
| `google.searchTimeRange`   | `"any"`                   | `"any"`, `"lastDay"`, `"lastWeek"`, `"lastMonth"`, or `"lastYear"`  |
| `timeoutMs`                | `120000`                  | Integer from 100 through 120000                                     |

## Output and caveats

Result content contains model-generated text attributed to each cited web URL.
Google results keep the source and redirect URLs that Gemini returns.

OpenCode cannot display Google's rendered search suggestions.
Therefore, this plugin does not satisfy all [Grounding with Google Search terms](https://ai.google.dev/gemini-api/terms#grounding-with-google-search).
Review those terms before commercial or product use.
