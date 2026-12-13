# Agent instructions

## Tooling and dependencies

- Use `bun` exclusively; never use `npm`, `npx`, or `bunx`.
- Keep unpinned `devDependencies` on `"latest"`; pin `@interfere/landmines` until `ultracite/oxlint/landmines` supports `>= 0.2.0`, and pin `effect` to its peer floor while keeping `@opencode/plugin` and `effect` externalized so the bundle shares the host's runtime identity.
- Never relax lint presets, raise rule allowlists, or add disable directives. Prose comments are forbidden in TypeScript, so record only non-obvious rationale and invariants here.

## Architecture and provider invariants

- Only register providers on the built-in `websearch` tool; add no custom tools and never change the user's selected provider.
- Call native provider search endpoints directly over HTTP because generic text-generation interfaces omit native search tools and citation metadata.
- Govern credential lookup through stream normalization under one timeout budget, disable HTTP tracing so gateway URLs stay out of telemetry spans, and reject HTTP redirects so credentials never cross origins.
- Ignore model-pipeline headers and body overlays from provider settings because merging them into native search payloads is unsafe.
- Never cache credentials or provider settings across searches so OpenCode's active-connection switching and OAuth renewal take effect immediately.
- OpenAI `chatgpt-token-sharing` OAuth yields a standard API token (compatible with `baseURL`), whereas `chatgpt-browser` and `chatgpt-headless` tokens work only against the ChatGPT Codex backend and ignore `baseURL`.
- The `google` integration accepts API keys only because OpenCode's Gemini OAuth belongs to the separate `google-ai-plan` integration.
- Wrap HTTP status, transport, and encode failures in synthetic `HttpClientError` values against a dummy request (retaining only status and credential-checked `retry-after`) so OpenCode preserves 429 cooldowns without leaking gateway URLs or headers; redact exact and URL-encoded secrets before heuristic regexes, and unwrap Gemini's 1-element `[{ error }]` error arrays.
- Cap reasoning and thinking options at `"medium"` to bound search latency and cost.

## Streaming and output invariants

- Keep SSE parser event size unbounded (terminal OpenAI events inline full response output), emit one SSE event per stream chunk so downstream `Stream.mapEffect` stops before trailing records after `response.completed`, and feed `"\n\n"` on clean EOF to flush unterminated final events.
- Abort fetches via the enclosing HTTP request scope rather than stream-reader cleanup so teardown errors cannot mask earlier parse or provider failures.
- OpenAI wire quirks: gateways and Codex may omit `Content-Type` on SSE streams (default headerless responses to SSE) and emit records after `response.completed` (stop immediately and prefer non-empty terminal output); `url_citation` offsets may use UTF-16 code units or Unicode code points, markdown citation URLs may contain balanced parentheses, and skipped non-HTTP citation markers still bound preceding passages.
- Gemini wire quirks: gateways returning buffered JSON may omit `Content-Type` (default headerless responses to JSON), whereas SSE streams split `finishReason`, `groundingMetadata`, and `usageMetadata` across trailing chunks through EOF and may emit placeholder `"FINISH_REASON_UNSPECIFIED"` before terminal completion; single-part chunks omit `partIndex` across `thought` transitions (requiring logical slot tracking), and `groundingSupports` indices are UTF-8 byte offsets rather than UTF-16 indices.
- Populate result `content` only from model-generated text attributed to a cited URL, never verbatim page excerpts.
- Keep Google source and redirect URLs unmodified, and never claim full Google Grounding Display Terms compliance because OpenCode results cannot render search-suggestion entry points.

## Test contracts

- Test against the real in-process OpenCode host and live APIs without mocks, loopback servers, payload fixtures, or synthetic plugin contexts, keeping `Provider`, `Credential`, `WebSearch`, and `Tool` host services unmodified; mocks drift from upstream APIs, so 429 cooldowns, redirect rejection, and error redaction rely on code invariants.
- Live E2E tests must fail rather than skip when global OpenAI or Google `baseURL` and `apiKey` prerequisites are missing (ChatGPT OAuth is not required); mask live errors so failure output never exposes response bodies, gateway URLs, or credentials, and never commit captured provider payloads.
