# Pi upstream maintenance

CoilCoil carries a thin fork of Pi under `vendor/pi`.

- Upstream: `https://github.com/earendil-works/pi.git`
- Upstream branch: `main`
- Local remote name: `pi-upstream`
- Current sync point is Pi `v1.8.0` at `867444aa64f64a5dd69efe74a620530fa5fd37ea`.
  The previous full sync was `b45e0ebcc` (2026-10-14).
- The vendored tree contains the Pi SDK, CLI, and supporting packages.
  Pi's separate `apps/` workspaces are outside this import.
- CoilCoil checks in `packages/ai/src/providers/data/*.json` for offline
  builds. This release uses `packages/ai/catalog/` to generate those files.
  Run `hydrate:model-data` before building when updating the bundled catalog.

The initial import intentionally contains no CoilCoil-specific Pi changes.
Product behavior should remain in CoilCoil packages whenever Pi's public SDK or
extension APIs are sufficient. Changes belong in `vendor/pi` only when the
embedded runtime requires a capability that cannot be implemented outside Pi.

## Long provider waits (2026-12-22)

- `provider-retry.ts` reports a 429 whose requested wait exceeds
  `maxRetryDelayMs` even when no provider retries remain, and `retry.ts` treats
  that report as non-retryable. On 2026-12-19 a 90-minute subscription limit was
  retried 18 times in six minutes because the wait never reached the agent loop.
  Keep both changes at the next Pi sync.

## GPT-6.3 Astra catalog update (2026-12-12)

- Pi main at `d71e7d693` still lacked the Codex entry. Added `gpt-6.3-astra` to
  the catalog rules and generated just its OpenAI, Codex and Azure entries
  for the offline snapshot. The snapshot timestamp and GPT-6.2 Sol fallback
  are unchanged. Reconcile these rules at the next Pi sync.
- [Codex](https://learn.chatgpt.com/docs/models) defaults to 272K context.
  Direct OpenAI keeps the same short-tier cap. Azure inherits the 1.05M
  window from the [model specification](https://developers.openai.com/api/docs/models/gpt-6.3-astra).
  All three use 128K maximum output and the long-context rates above 272K
  input tokens. Azure uses provider ID `azure` and API ID `azure-openai-responses`.
- The fixed efforts are `low`, `medium`, `high`, `xhigh` and `max`. Codex maps
  Pi's `minimal` to `low`. Ultra and [persistent reasoning](https://developers.openai.com/api/docs/guides/persistent-reasoning)
  require separate orchestration. The Responses WS extension fills missing
  limits, input types and reasoning metadata from exact Codex model IDs
  returned by a proxy. Explicit proxy settings take precedence.

## Pi v1.8.0 sync (2026-12-08)

- Pi now uses OpenAI Chat Completions for Kimi Coding. Custom Kimi Coding
  base URLs using this protocol need to include `/v1`.
- CoilCoil's cache controller opts Anthropic requests out of server-side
  message threads so conversation and summary requests replay the same
  prefix. The vendored Pi SDK retains its own default for other callers.
- The SDK restores persisted tool order before adding newly registered
  tools. Subsequent tool activation uses Pi's order-preserving loadout.
- Desktop usage estimates keep the last bundled rates for models removed
  from the catalog in `apps/desktop/src/main/retired-usage-prices.json`.
- The sync also includes upstream's fresh-catalog test fix (`ab8525f0c`)
  and its example TypeScript path fix (`5f0cb2d3c`).

## GPT-6.2 catalog backport (2026-11-18)

- Imported GPT-6.2 Astra and Sol from Pi main (`e56d35ce5`, `cead615b4`),
  adapting the model rules to our monolithic generator. OpenAI starts at 272K
  to stay in its standard price tier. Codex uses 272K for Astra and 500K for
  Sol. Azure uses 1.05M for both and retains the long-context price tier.
- Set GPT-6.2 Sol as the fallback for OpenAI, Azure, and OpenAI Codex when
  no model is selected. Codex maps its `minimal` UI level to `low` on the wire.
- Generated the catalogs in a temporary directory and imported the six GPT-6.2
  entries into the bundled snapshot. The manifest keeps its original snapshot
  timestamp. This backport used the `b45e0ebcc` baseline.

## Selective backports (2026-11-11)

This backport reviewed upstream through `v1.5.2` and kept the
`b45e0ebcc` package versions and dependencies.

- Restore the `OpenAI Codex` display name (`36142c1c7`). The `legacy` suffix
  came from `02eed88fd` when upstream added a separate ChatGPT login to the
  `openai` provider. Only the label changes: `openai-codex`, its OAuth identity,
  saved credentials and backend URL are unchanged.
- Backport GPT-6.1 Terra (`363ad78bf`), MiniMax M3.1 Flash (`d2e7d8b7c`),
  and Claude Fable 5.2 (`0d1793c2b`, adapted to our monolithic generator).
  Regenerated the catalog into a temporary directory, then imported only
  `openai/gpt-6.1-terra`, `openai-codex/gpt-6.1-terra`,
  `anthropic/claude-fable-5-2`, and `MiniMax-M3.1-Flash` for `minimax` and
  `minimax-cn`. Also disable unsupported Sonnet 5 temperature (`4b9777737`).
  Other model entries are unchanged. Manifest hashes are updated, while its
  original generation timestamp is retained to represent the unrefreshed base
  snapshot. This is not a full model-catalog refresh.
- Fix Codex SSE retry abort-listener cleanup (`90b42bca6`) and Responses
  session affinity's `session-id` header (`c5d397835`). The completions API's
  separately defined `session_id` header is unchanged.
- Backport retry status boundaries (`6e491cfa9`), disconnected/cut-short stream
  errors (`29057ece3`, `566344046`), and permanent usage-limit exclusions for
  Z.ai code 1308 (`c719d5b08`) and ChatGPT Business individual limits
  (`cedefc532`, classifier only). Preserve CoilCoil's gateway retry phrases.
- Defer upstream catalog/schema restructuring, Anthropic server-side threads,
  dependency upgrades and broad catalog removals to a separate migration.
  User `models.json` overrides and runtime model-network policy are unchanged.

The local Responses call-id/status fixes, Anthropic call-id fix, and
`models.json` metadata inheritance are still absent in `v1.5.2`; keep them.
Upstream native compaction has changed substantially, including rejecting
length-limited summaries, but does not contain our old prefix retry. This
selective update leaves native compaction and CoilCoil's active extension alone.
Regression coverage includes retry cancellation/cleanup, Terra request effort,
session affinity, duplicate call IDs and built-in metadata inheritance.
Validation: 203 targeted tests passed; CoilCoil workspace checks, Pi AI
production type-checking, model-data integrity and browser smoke checks passed.
Pi's full `npm run check` reaches existing test type errors. An isolated HEAD
comparison found 57 diagnostics before and 55 after, with none introduced;
most refer to retired catalog IDs, plus older transcript test types. These
unrelated test migrations are deferred.

## CoilCoil thin patches

- `packages/coding-agent/src/core/system-prompt.ts` omits Pi's default
  `<docs>` section. It describes the embedded Pi package's SDK, examples, and
  documentation paths, not CoilCoil's own documentation. CoilCoil retains the
  `coilcoil` guide tool and all tool declarations. A full Anthropic OAuth Haiku
  request with 15 tools failed with Pi's `<docs>` section and succeeded when
  only that section was removed. Preserve this omission during Pi updates;
  `packages/coding-agent/test/system-prompt.test.ts` guards it.
- `packages/coding-agent/src/index.ts` re-exports Pi's existing HTTP dispatcher
  helper for SDK embedders. The CLI and RPC entry points already invoke this
  helper; CoilCoil invokes the same implementation before embedded provider SDKs
  make requests, preserving Pi's proxy, timeout, HTTP/2 and Undici error
  handling instead of maintaining a second network stack.
- `packages/coding-agent/src/index.ts` also re-exports `AuthStorage` and
  `processImage`. CoilCoil's desktop app reads and writes provider credentials
  through Pi's own storage rather than a parallel credential store, and it runs
  pasted or dropped images through Pi's image pipeline so the runtime and the UI
  agree on size limits and formats.
- `packages/coding-agent/src/index.ts` exposes MCP result conversion and
  output limiting. The limiter keeps the full text available as a file for
  CoilCoil's MCP and browser tools after Pi moved truncation into `pi-mcp`.
- `packages/coding-agent/src/core/agent-session.ts` emits `session_start` after
  SDK reloads whenever an extension registered that lifecycle handler, even
  when the embedder has no TUI bindings. Extensions such as `pi-mcp-adapter`
  clean their state on `session_shutdown`; without the matching reload start
  event they remain uninitialized in headless AgentSession consumers.
- `packages/coding-agent/src/core/agent-session.ts` exposes
  `refreshModelFromRegistry()`, the public form of Pi's private
  `_refreshCurrentModelFromRegistry`. CoilCoil re-resolves the running session's
  model after `models.json` or an auth refresh changes underneath it, and must
  do so without appending a `model_change` session entry the way `setModel`
  does. Regression test:
  `packages/coding-agent/test/suite/agent-session-model-extension.test.ts`.

- `packages/coding-agent/src/core/agent-session.ts` adds an optional
  `summarizationModel` (and the `effectiveSummarizationModel` getter), used by
  manual compaction, automatic compaction and branch summarization in place of
  the hard-coded `this.model`. Summaries are separate, frequent, and large
  requests; CoilCoil lets the user run them on a cheap model while the
  conversation stays on an expensive one. Everything else about those requests
  is untouched — auth resolution, the embedder's stream function, retries and
  their progress events — which is why this is a property rather than a
  reimplementation of compaction inside an extension. Unset means Pi's own
  behaviour. Regression guard:
  `packages/runtime-core/tests/summarization-model.test.ts` asserts the getter
  still exists, because losing the patch in an upgrade would silently send the
  summaries back to the expensive model with the panel still claiming
  otherwise.
- `packages/coding-agent/src/core/settings-defaults.ts` raises Pi's turn-retry
  defaults from 3 attempts / 2000 ms to 8 attempts / 1500 ms and uses a 30 s
  ceiling. Upstream moved these defaults out of `settings-manager.ts` into this
  file. An unstable gateway usually recovers, and giving up after three tries
  left the user resuming a half-finished run by hand; without a ceiling the
  doubling reaches minutes per attempt and reads as a hang.
- `packages/ai/src/utils/retry.ts` adds the wordings gateways use for a dropped
  upstream stream (`upstream_error`, `stream ended prematurely`, and
  `premature close`). Pi handles bare Node socket error codes in v1.8.0.
- The Anthropic adapter defaults Claude models to omitted thinking display.
  On Anthropic's official endpoint, managed-effort Claude models can replay
  signed thinking with prefix-mismatch handling when changing Claude models.
- `packages/coding-agent/src/core/agent-session.ts` keeps Pi's canonical
  projection-based mid-turn compaction but adds guards for an already-running
  compaction, aborted/error responses, and model mismatch. Automatic compaction
  also emits `compaction_start` only after the `session_before_compact` hook
  agrees to run, and reports failures through `_emitSessionCompactFailed`; this
  avoids showing a compaction that an extension cancels. See below.

## Upstream features we deliberately do not take

### Mid-turn compaction (`_compactBeforeNextAssistantResponse`)

- In v0.87.0 upstream's canonical session projection includes oversized tool
  results and steering that arrived during compaction. Our older
  `_checkMidTurnCompaction` looked only at assistant usage and failed upstream's
  regression tests for both cases, so it was removed during this sync.
- We retained the guards against overlapping compaction, aborted/error assistant
  messages and a provider/model mismatch inside upstream's projection-based
  method. The projection is built from the persisted branch, which also avoids
  estimating against pre-compaction assistant usage.
- On the next pull, check whether upstream adds these guards and drop the local
  additions if it does.

## Upstream bugs we patch ourselves

These are Pi defects, not CoilCoil behavior. Each one is carried until upstream
fixes it, so **check the upstream status of every entry before accepting an
upstream sync** and drop the patch once the fix lands there.

### Compaction summaries: active CoilCoil path and native fallback

- Pi v1.8.0 uses the model's output limit for native summaries from the
  first attempt (`6fcb48670`). This replaces CoilCoil's former split-turn
  retry at the full reserve. Pi still rejects length-limited summaries.
- The active CoilCoil workflow registers `./extensions/compaction.ts`. Its
  `session_before_compact` handler supplies a custom compaction result, so
  `AgentSession` skips Pi's native summary generator; on failure it cancels
  instead of falling back. Normal CoilCoil compaction therefore uses the
  extension's own two-layer algorithm. Pi still provides triggering, cut-point
  preparation, persistence, and retrying the interrupted turn.
- Do not change the native fallback as a way of changing active CoilCoil
  summaries; work in `packages/workflow/extensions/compaction.ts` for that.
- Upstream issues for the old summary failures: earendil-works/pi#8196 and #8371
  (both closed as not planned).

### Duplicate `call_id` when replaying a chat-completions history to Responses

- Added 2026-08-20. Patch: `packages/ai/src/api/openai-responses-shared.ts`
  (`claimCallId` / `resolveCallId` in `convertResponsesMessages`). Regression
  test: `packages/ai/test/openai-responses-duplicate-call-id.test.ts`.
- Symptom: `invalid function_call at input[12]: duplicate call_id "call_0"
  already used at input[3]`. Every later turn of the session fails the same way,
  and compaction does not reliably clear it — `firstKeptEntryId` can retain the
  offending turns.
- Cause: providers on `openai-completions` (DeepSeek and friends) number their
  tool calls per response, so each assistant turn hands out `call_0` again.
  `convertResponsesMessages` replayed those ids verbatim, and the Responses API
  validates call id uniqueness across the whole input. CoilCoil hits this on any
  session that switches mid-way from a completions model to a Responses model,
  which the model picker makes a one-click action.
- Upstream status when written: no issue filed, and `main` still had no
  cross-input uniqueness check. Upstream already fixed the neighbours —
  earendil-works/pi#6796 → PR #6854 (same bug in the Responses → completions
  direction) and #5151 (duplicate `msg_*` item ids in this same function) — so
  the patch is shaped to be cherry-picked upstream as-is.
- On the next pull: if `convertResponsesMessages` now keeps call ids unique
  across the input, drop our patch and keep the regression test if it still
  compiles. Otherwise re-apply. If we upstream it, link the issue and PR here.
- Pi `v1.8.0` still needs the local patch.

### Response-only `status` on replayed Responses input

- Added 2026-08-21. Patch: `packages/ai/src/api/openai-responses-shared.ts`
  (the assistant `message` item pushed by `convertResponsesMessages` no longer
  carries `status: "completed"`). Regression test: the final assertion in
  `packages/ai/test/openai-responses-message-id.test.ts`.
- Symptom: OpenAI-compatible gateways reject a replayed history because the
  input item carries a field only a response may have.
- Cause: `status` is required by the official SDK's `ResponseOutputMessage`
  type, so Pi sets it even though these items are request input, not output.
  The patch casts to `ResponseInputItem` instead.
- On the next pull: keep the patch unless upstream starts building these items
  as `ResponseInputItem`.
- Pi `v1.8.0` still needs the local patch for replayed assistant text.

### Duplicate tool call id replayed to Anthropic-shaped endpoints

- Added 2026-09-07. Patch: `packages/ai/src/api/transform-messages.ts`
  (`claimToolCallId` in `transformMessages`). Regression test:
  `packages/ai/test/duplicate-tool-call-id-replay.test.ts`.
- Symptom: the mirror image of the Responses bug above. Providers on
  `openai-completions` restart their tool call ids at `call_0` every turn, and
  an Anthropic-shaped endpoint rejects the replayed history because each
  `tool_use` must have exactly one result.
- Cause: `transformMessages` replayed the stored ids verbatim; only the
  cross-provider *normalization* path rewrote them, so a same-shape replay kept
  the duplicates. The patch renames repeats and routes the following tool
  result to the renamed call through `toolCallIdMap`.
- Pi `v1.8.0` still needs the local patch.

### `models.json` entries drop what the entry cannot say

- Added 2026-10-13. Patch: `packages/coding-agent/src/core/provider-composer.ts`
  (`modelFromJson`: `compat`, `promptCache` and `inputLimits` start from the base
  provider's model with the same id and API, and the entry's own keys are merged over
  them key by key, the way `modelOverrides` merge). Regression test:
  `packages/coding-agent/test/models-json-builtin-defaults.test.ts`.
- Symptom: once a settings page had listed a built-in model in `models.json` (custom
  model directory, "fetch latest models"), three things were lost without any message.
  Claude thinking fell back from adaptive thinking to a fixed token budget, so the
  chosen effort level barely mattered and the thinking text came back empty. Pi's
  cache warmer stopped with "cache lifetime unavailable", so a step longer than five
  minutes let the prompt cache expire and the next request paid to re-read the whole
  conversation at the cache-write price. And the model's own image limits (request
  size, images per request, resize rules) were replaced by the generic defaults.
- Cause: `modelFromJson` builds a listed model from its entry alone. The base
  provider's model with that id is passed in as `defaults` but only supplies `api`
  and `baseUrl`. The settings pages never write `promptCache` or `inputLimits`, and
  fetched entries carry no `compat`, so all three were lost the moment a model was
  listed. Merging key by key (not replacing the whole object) matters too: an entry
  that states only the `long` cache tier would otherwise drop `short` and stop the
  cache warmer again.
- `cost` is deliberately not inherited: the settings pages always write it, and a
  price of zero is a legitimate choice for an entry.
- Pi `v1.8.0` still needs the local patch.
- On the next pull: if `modelFromJson` (or its replacement) lets an entry for a
  built-in model keep the base model's `compat`, `promptCache` and `inputLimits`,
  drop our patch and keep the regression test. Otherwise re-apply.

## Update from upstream

The recorded subtree metadata is stale. Apply a three-way patch from the
current sync point to the release being imported.

```bash
git fetch --no-tags pi-upstream refs/tags/<release-tag>
git diff --binary <last-upstream-sync-commit> FETCH_HEAD -- . ':(exclude)apps' \
  | git apply --3way --directory=vendor/pi
```

Resolve conflicts by preserving upstream changes and every still-needed
CoilCoil patch listed above. Before accepting an update, re-check each patch
against the incoming tree, then run Pi's own checks and the CoilCoil runtime and
workflow tests.
Prune the upstream `apps/*` workspace from Pi's package manifest and refresh
both npm lockfiles after dependency changes.

If the tree is ever refreshed by copying upstream files over `vendor/pi` instead
of by a real subtree merge, **the files upstream deleted stay behind**. The
2026-08-25 sync left 35 of them, including the whole of `packages/storage`,
which upstream had renamed to `packages/session-backends`; a stale copy of a
renamed package is invisible to type-checking and only shows up later as a
confusing duplicate. After any such refresh, compare the file list against the
upstream commit and delete whatever upstream no longer has:

```bash
comm -13 <(git ls-tree -r <upstream-commit> --name-only | sort) \
         <(git ls-files vendor/pi | sed 's|^vendor/pi/||' | sort)
```

Everything it prints should be a documented CoilCoil patch file; the rest is
stale and must go.

## Why `build:pi` cleans first

CoilCoil depends on the vendored Pi packages through `file:` links, so the root
`npm ci` installs their devDependencies a second time into
`vendor/pi/packages/<pkg>/node_modules` even though Pi's own install already
hoisted them to `vendor/pi/node_modules`. Pi type-checks against the nested
copy, and two `@types/node` trees in one program collapse the global fetch
types: `Response` resolves to an empty type and `packages/agent/src/proxy.ts`
fails with "Property 'ok' does not exist on type 'Response'". The 2026-08-25
sync exposed this when upstream moved Pi from `@types/node` 24.12.4 to
22.19.19; before that the two trees happened to agree.

`npm run build:pi` therefore runs `scripts/clean-vendor-pi-nested-deps.mjs`
first. It removes nested copies only when the same package version already
exists at the Pi root. Package-specific versions required by Pi must stay
nested. If a Pi build fails on global web
types again, check for duplicate `@types/node` copies rather than deleting all
package-local dependencies.
