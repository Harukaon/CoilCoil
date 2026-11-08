# Runtime architecture

CoilCoil keeps the UI, process transport, Agent runtime, workflow, and Pi source as separate layers.

```text
React renderer
    │ typed Electron IPC
Electron main + sandboxed preload
    │ process IPC
Bundled CoilCoil runtime
    ├── runtime protocol and server
    ├── Pi AgentSession + ModelRuntime
    ├── CoilCoil workflow extensions (tools, policies, subagents)
    ├── bundled MCP extension
    ├── SessionManager persistence
    └── project files, Git changes, plans, and terminal projection
```

## Packages

- `@coilcoil/runtime-protocol` defines commands, responses, events, messages, sessions, plans, changes, terminal runs, and file-tree data.
- `@coilcoil/runtime-core` owns model configuration, Pi session creation, workflow loading, event translation, session persistence, and project inspection.
- `@coilcoil/runtime-server` exposes the core over Node process IPC for Desktop and strict JSONL over stdin/stdout for integrations.
- `@coilcoil/workflow` contains the CoilCoil-specific Pi extensions, including CoilCoil's own subagent extension. The runtime explicitly loads it together with the pinned `pi-mcp-adapter` release; it never reads the package list from the user's Pi settings.

## Desktop isolation

The renderer runs with `contextIsolation`, Chromium sandboxing, and Node integration disabled. It can select a project through Electron main and send only typed runtime commands through the preload bridge. The Agent loop and credentials never run in the renderer.

## Runtime ownership

Desktop starts the runtime with dedicated Agent and session directories inside the platform application-data location. CLI uses `~/.coilcoil` unless `COILCOIL_DATA_DIR` is set. The product does not implicitly read `~/.pi/agent`; credentials and model settings belong to CoilCoil's own data directory. An explicit `COILCOIL_LEGACY_AGENT_DIR` is retained only for controlled development migration and tests.

Desktop owns exactly one long-lived Runtime operating-system process. That process contains one control runtime plus an in-process map of independently addressable Pi `AgentSession` contexts. Each conversation keeps its own event bus, tools, subagents, streaming state, and persisted session path, while all conversations share the same initialized `ModelRuntime`. Selecting another conversation changes only the renderer's visible `runtimeId`; it does not abort, dispose, or pause the previously selected Agent. Reopening an already loaded conversation returns its current in-memory snapshot instead of creating another process or rebuilding its extensions.

The workflow's runtime bridge saves the final system prompt before the first turn. That session-owned snapshot includes initial memory, Skill metadata and archive instructions, survives reload and resume, and is reused after compaction. Later memory and background resource changes apply to new conversations. Explicit user MCP tool changes still reload after the session becomes idle and may rebuild the tool cache. Prompt and Skill controls remain editable until the first turn; afterward the runtime rejects changes and the inspector is read-only. Normal conversation growth appends messages; compaction and explicit rewind remain the supported ways to change the active history projection.

The session request policy runs the shared workflow cache controller against the final Anthropic payload. Its default policy budgets up to four cache points and leaves one-use summary instructions outside cache writes; caller-owned mixed TTL, scope and automatic policies pass through unchanged. Shared summaries validate both their wire prefix and transport headers before HTTP dispatch. A compact session ledger persists usage, prefix hashes and miss causes without model-visible messages, including cold summary fallbacks. Goal completion keeps a stable schema, late MCP discovery cannot rewrite a started prefix or stall the first turn, and Read deduplication requires a visible identical result and a meaningful size reduction. MCP tool definitions and disclosed schemas persist with the conversation and replay on resume. Global system partitioning and Claude's gated cache-touch protocol are not implemented. See [compaction.md](compaction.md#断点规划与缓存账本) and the [audit](claude-code-cache/suocode-audit.md) for the precise differences and remaining limits.

Workspace opening keeps only session construction and the root file listing on the response path. Git inspection, asynchronous subagent restoration, and session-list refresh run after the first snapshot. The Runtime process also begins model initialization as soon as it starts, before the renderer requests the active workspace.

Subagents run as child Pi `AgentSession`s inside CoilCoil's private Runtime process; they never discover or invoke a `pi` executable from the user's shell `PATH`. Background project-memory workers use CoilCoil's bundled runtime executable. MCP uses CoilCoil's own Agent directory plus standard/project MCP configuration files; secrets are never copied into the repository or installation image.

Project memory remains owned by the bundled `project-memory` Pi extension. Each foreground `agent_settled` only advances a persisted per-project turn counter; when it reaches the configured interval (30 turns by default) the extension starts the isolated bundled memory worker and returns without blocking the conversation UI. The worker summarizes the persisted session into the project-scoped memory directory, keeping `MEMORY.md` as an index over one file per memory under `memories/`. A new conversation captures that index in its initial prompt; later memory edits do not change an existing conversation's system prompt. Individual bodies remain readable on demand. Desktop does not maintain a second memory database or depend on the user's local Pi installation.

Each project session uses Pi's `SessionManager`. The runtime translates Pi message and tool events into stable CoilCoil events, reconstructs tool/plan/terminal state when a session is reopened, and refreshes Git and file state after mutations.

The independent usage dashboard updates only on an explicit refresh. Opening it, returning to it, changing scope/filters and editing source roots query the saved snapshot without scanning original logs. Manual refresh waits for a complete scan and persists all sources with their last refresh time; there is no interval, visibility-triggered refresh or retry polling. Per-request usage records remain available for later manual reporting, while conversation headers and composers have no cumulative-usage button or popover. The sidebar's metadata timer does not run accounting transcript scans.

## Native Claude Code conversations

Workspace conversation creation can launch the installed official Claude Code CLI in a dedicated PTY. The main conversation surface becomes an xterm terminal, so native input, queued prompts, permissions, tool execution, context management and account authentication remain owned by Claude Code. Coil does not translate this session into Pi messages or inject its tools/system prompt. CLI discovery checks the login-shell PATH and known installation paths with a bounded `--version` probe; an explicit `COILCOIL_CLAUDE_EXECUTABLE` is authoritative and never silently falls back to a different installation. `CLAUDE_CONFIG_DIR` follows the detected login environment and stays unset when no override is configured. The default transcript directory `~/.claude` is only an internal lookup path: exporting it would move Claude's global configuration from `~/.claude.json` to `~/.claude/.claude.json` and change its macOS Keychain namespace, losing access to the existing initialization and login state.

The sidebar merges normal Coil summaries with only the Claude sessions registered by Coil. A durable ownership registry records the session UUID, workspace, Claude configuration directory and transcript path when Coil launches the session. Native `/clear`, `/fork` or a user-initiated `/resume` inside an owned terminal registers the resulting session as well. Merely having an official Claude transcript in the same workspace does not import it. Empty registries perform no history reads; refreshes access only exact registered UUID files, never enumerate the official projects or conversation directories. Canonical workspace and UUID checks retain symlink isolation. Official custom titles take precedence over AI titles and initial user text, and incremental parsing keeps those registered titles current. New sessions receive `--session-id`; persisted registered histories use `--resume` with that exact UUID. Coil never rewrites official transcripts or replaces normal Coil history with Claude history.

The native runtime owns PTYs independently of the selected renderer view. Running tasks, permission waits and background monitors/crons survive navigation. Coil adds neutral lifecycle hooks through per-launch `--settings` without modifying user settings; official settings merge semantics preserve existing hooks. A `Stop` event is provisional because another user hook may continue the turn. An inactive process is reclaimed after the official idle notification and an explicit empty background-task/cron snapshot, while unsubmitted input remains protected. Startup/login sessions without an authoritative idle event stay alive and can be closed explicitly. Cleanup validates process generation and ancestry before terminating the owned process tree. Application shutdown waits for cleanup.

Terminal replay and live output carry a process generation plus monotonic sequence number, preventing lost or duplicated chunks across reattachment. Each desktop window and remote connection owns a separate attachment; only the final viewer leaving permits idle cleanup, and a disconnected connection releases its own attachment. Native session changes reported by lifecycle hooks can change the session ID while retaining the PTY generation; the sidebar and input binding follow the new ID. Hook ownership is checked against the actual CLI PID so inherited hooks in a child CLI cannot take over the parent conversation. The lifecycle contract requires Claude Code 2.1.145 or newer; unsupported installations receive an update notice.

`SessionStart` with source `compact` is a continuation. With the same UUID it preserves one conversation. If the authenticated owning CLI reports a new UUID, Coil atomically replaces its previous registry entry while preserving the title and original creation time; neither official transcript is deleted. The compacted entry durably requires `--resume`, even if the process stops before its first metadata refresh, so it cannot reopen as a fresh placeholder. Real history readers skip `isCompactSummary` when deriving a title.

Native continuation does not always produce a lifecycle hook. Local reopen/finalization and the SSH supervisor therefore also resolve explicit `continued-in` UUID pointers from the already registered exact transcript. Only same-project, same initial workspace, valid main-session files with recoverable content qualify; changed worktree directories later in the conversation remain valid. The resolver considers terminal pointers after the last real conversation record, follows at most 16 hops, validates file identities again before adopting the result, and never enumerates unrelated histories. Missing/empty targets cannot replace a verified continuation; different valid final branches, cycles or exceeded limits stop automatic recovery instead of guessing by file modification time. An abandoned native history-picker destination containing only verified title/owner metadata is ignored, keeping the existing recoverable session; unknown, damaged or intermediate records do not qualify, and the ignored file remains part of the startup stability proof. Local parsing caches bounded metadata, and the SSH parser incrementally checks file changes.

The SSH supervisor resolves before choosing the actual `--resume` argument and sends an authenticated lineage proof with its ready/metadata frames. Its ready snapshot is immutable, and startup hooks, metadata and usage are replayed in transport order. Final metadata remains eligible while closing, and the ownership registry is flushed after process finalization. This transfers logical transcript identity, not ownership of an arbitrary worker PID: inherited child hooks remain rejected. A user's explicit native `/resume` creates a persisted selection-time boundary, so historical pointers cannot immediately undo that selection; only newer handoffs may advance it. Continuation aliases support late input/removal of the same logical conversation, while independent fork histories retain their existing removal behavior. A removed Coil entry cannot be recreated by later history reads.

Claude's OSC 52 copy commands are decoded from ordered live PTY output and written through Electron's native clipboard IPC. The incremental decoder supports UTF-8 and split BEL/ST commands, ignores queries and malformed data, and tracks replay provenance so old snapshots cannot overwrite the clipboard, including an escape completed by a later live chunk. Keyboard and context-menu selection copy share the same device-local writer; browser clients use their own browser clipboard without falling back to the server's clipboard.

The shared conversation action menu also offers Claude Code over SSH. Its configuration dialog uses the existing Modal, Field, TextField and searchable Select components. Alias discovery reads literal Host entries and bounded Include files from the local OpenSSH configuration without connecting or executing Match commands. An explicit connection check validates the remote directory, Python 3 and Claude Code; OpenSSH handles the existing host configuration, keys, agent and proxy settings. Local model credentials are not forwarded. Remote CLI discovery uses the remote login environment, preserving its existing Claude configuration and authentication.

SSH sessions use a Python standard-library supervisor with a real remote PTY. Terminal bytes, sizes, authenticated lifecycle hooks and exact registered transcript metadata share the SSH channel; no reverse port is opened. The sidebar stores a host-scoped identity plus the native UUID, remote directory and configuration scope. Listing cached SSH sessions never connects or scans remote histories, and remote creation works without a local Claude installation. Work/permission/background activity remains separate from process presence: gray means stopped, the normal warm Claude icon means alive, and the work animation is reserved for actual work. Navigation preserves active work and reclaims confirmed idle processes. Disconnects retain an explicit error until remote cleanup is verified; a private run identity and process birth tokens support safe cleanup recovery, and a remote session lease prevents overlapping owners after a desktop restart.

The terminal captures image paste and file drop before xterm's text-only paste handler. Desktop screenshot paste reads this device's image; browser clients send only files from their own paste/drop event. Local file drops insert the local path. New binary attachments use random private directories under each host's system temporary directory (`os.tmpdir()` locally and Python `tempfile` remotely), with directory/file permissions of 0700/0600. They do not create a permanent user-data attachment cache. The SSH lifecycle manifest retains its original durable location; the ready frame identifies the separate temporary attachment root, and upload acknowledgements must resolve to its direct child files. Completed images are not eagerly removed at session exit, but may disappear when the OS cleans temporary storage; no fixed retention period is promised. Existing cached files are not moved or deleted.

SSH attachments travel in bounded, acknowledged chunks on the existing authenticated connection, with a size/checksum check and atomic private-file commit before the remote path is pasted into Claude. Ordinary files use shell quoting; when Claude enables bracketed paste, each image is delivered separately as an exact unquoted path so its native image detector can attach it. This follows the remote-upload pattern used by [iTerm2](https://iterm2.com/documentation-shell-integration.html#upload-with-scp) and [Kitty](https://sw.kovidgoyal.net/kitty/kittens/dnd/), and the [Claude image-paste adaptation](https://github.com/benjaminwood/vscode-claude-image-paste). No Enter is injected. Transfers validate the active owner and process generation. Limits are 10 files, 20 MiB per file and 50 MiB per operation; directories are rejected explicitly.

SSH verification on 2026-11-02: all 767 desktop tests pass, including 12 real Python PTY/transport tests and 19 SSH runtime/ownership tests. Regressions cover disconnected cleanup retries, stale run recovery, A→B→A native session changes, root exit with inherited PTY handles, detached children and normal Node CLI idle teardown without a recovery connection. The native, rendering, default-profile and SSH Electron scenarios pass 41 checks in total; normal SSH closure is asserted to use its original connection without residual errors. A real `orb` connection found Claude Code 2.1.314, received ANSI terminal output and confirmed cleanup with no remaining owned processes; no model prompt was submitted.

Verification on 2026-11-01: Desktop (706), runtime protocol (14), workflow (515) and runtime core (368) suites pass, along with workspace type/architecture checks and the desktop production build. The native CLI E2E scenario runs 13 checks through real Electron, PTY, xterm and the remote bridge with an isolated CLI fixture. A separate installed Claude Code 2.1.302 `--init-only` probe confirms real lifecycle events and PID ownership without a model call; its local API trap received no requests. These checks update source and local build output, not the installed macOS application.

Ownership scope verification on 2026-11-02: all 722 desktop tests and 17 native-CLI E2E checks pass. Filesystem guards reject any directory enumeration or access to unregistered transcripts. Registry tests cover restart persistence, legacy placeholder migration, configuration isolation, more than 1,000 registered sessions, and keeping `--resume` semantics after an official transcript disappears. UI checks verify ordinary Coil history and registered Claude history coexist in the same workspace while unrelated official histories remain excluded.

The native PTY advertises `xterm-256color` and truecolor, removing inherited host `NO_COLOR` / `FORCE_COLOR` overrides so the CLI detects the actual interactive terminal. User configuration remains owned by the CLI. The measured xterm host is padding-free: visual spacing uses margins, keeping FitAddon dimensions inside the visible surface. The official WebGL addon draws block glyphs as adjoining cells with terminal line height; unsupported graphics hosts and context loss use xterm's DOM renderer. A real Electron/PTY fixture verifies screenshot pixels for RGB and ANSI colors, continuous block glyphs, and visible bottom/right cells across window resizing.

Terminal appearance is configured under Settings → Appearance for both native Claude terminals (local or SSH) and inspector shells. A single palette definition supplies xterm's background, text, cursor, selection and sixteen ANSI colors, plus the surrounding CSS surfaces and IME background. Choices are follow interface, light, paper, dark and midnight, persisted locally; follow interface is the default. Only an actual palette change updates existing xterm options, retaining the PTY and terminal buffer. Hidden Electron tests verify every palette's canvas pixels, light/dark following, preference persistence and unchanged CLI process generation. E2E windows now stay hidden by default and use sRGB for reproducible pixel assertions.

Installed on macOS on 2026-11-02 as `0.1.0-beta.166.local.20261102.1`. Application signing and DMG/ZIP integrity checks pass. The installed UI confirms the new version, terminal palette controls, existing provider configuration and both Coil-owned native Claude sessions migrated from the preview profile. All 807 existing primary/legacy session files retain their SHA-256 hashes. The previous beta.166 application backup and its four installer/blockmap files were removed after launch verification; the preview process was closed.

## Concurrent actions and failure contracts

Opening a conversation creates a bounded restoration window in the renderer. Events for that conversation wait until the authoritative snapshot arrives, then only newer revisions replay. A timeout or overflow ends restoration with an explicit error. Navigation epochs prevent late open/create results from selecting a conversation after the user has selected another one. Steering and rejection events invalidate the server snapshot cache.

Runtime commands pin their session against idle eviction until the command finishes. Session and workspace mutations reject busy sessions and hold path locks while closing writers and changing files; shutdown rejects new work and disposes sessions whose initialization finishes late.

A foreground terminal remains owned by the current Agent activity when its initial wait expires and it continues in the background. Aborting that activity stops those terminals and suppresses their pending completion notifications. Explicit background services retain their independent lifetime. Unix process cleanup checks recorded process identity and parent ancestry before signalling; a reused terminal device or PID alone never establishes ownership. Cleanup failures remain visible as failed terminal state.

Missing application-owned MCP files mean first use. Malformed or unreadable existing files are errors and must not become empty configuration before a write. Provider removal requires credential deletion to succeed. File rewind snapshots every affected current file before writing, rejects changed symlink targets, and rolls back partial writes or cancelled navigation; rollback errors propagate with the original failure. These are error contracts, not best-effort success paths.

Extension hook failures reach the runtime diagnostic log and the owning active conversation's error channel, including after extension reload. Late failures from a retired session remain in its diagnostics without appearing in the new session. Failed session initialization preserves its original error and separately logs any cleanup failure with its runtime ID.

### Regression verification, 2026-10-28

The final workspace suites pass 1,614 tests with no failures or skips: Desktop 661, CLI 2, diagnostics 10, MCP 105, runtime-core 343, runtime-protocol 14, runtime-server 61, OpenAI Responses WebSocket 7, and workflow 411. `npm run check` and the Desktop production build pass. The full workspace run passed 1,613 tests; one additional terminal startup regression was then added, followed by the complete 411-test workflow suite and the real AgentSession abort integration. Tests use temporary projects, local MCP fixtures and simulated model HTTP responses.

- `node scripts/renderer-session-restore-smoke.mjs` mounts the real App and conversation/composer components. Actual DOM clicks exercise steering, switching away and back, a newer delta arriving before the full snapshot, continued output, and Stop. It reports no page errors or external requests. The reducer suite also checks 200 fixed-seed snapshot/delta interleavings.
- Terminal tests execute real PTYs, exercise cross-process-group descendants, graceful/forced cleanup, reused TTYs and startup cancellation. A real AgentSession abort stops a command that has already returned a background result without issuing another model request.
- Configuration tests inject malformed files and real filesystem permission failures. Goal stop tests verify that a journal write failure still publishes the actual stopped state and reports the write error.
- Runtime tests cover concurrent initialization, eviction, shutdown and session/workspace mutations. Git and rewind tests use temporary repositories, literal special-character filenames, redirected parent symlinks, partial writes and failed rollback.

The verified source was packaged and installed on macOS as `0.1.0-beta.163.local.20261028.3`. The installed app launched successfully, signature and DMG/ZIP integrity checks passed, and packaged MCP background/window and browser-isolation smoke tests passed. All 840 existing files across the primary and legacy session directories retained their SHA-256 hashes. The previous `.2` application and its DMG/ZIP/blockmaps were removed after verification.

## Background monitors and suspended agent loops

Long-running commands use process events to resume the agent. `bash` has a ten-second default and maximum foreground window, returning immediately when a command completes; an unfinished command stays in its managed terminal and reports completion asynchronously. `terminal await` creates an exit or literal-output subscription and returns immediately with Pi's existing `terminate: true` result. It does not wait for a model-selected duration. The retained `timeoutMs` input is ignored for `await`; hard process lifetimes and Stop cleanup deadlines are separate controls. Pi terminates when all finalized results in a tool batch request termination, so the tools direct the model to call a suspending monitor alone; mixed batches can finish their independent work before settling.

The `monitor` tool can observe an existing terminal or start a watcher command. By default, `start` registers the monitor and returns without suspending the model loop, so independent work continues. Events are delivered automatically even if the agent never calls `wait`. Only an explicit `monitor wait` or `start` with `suspend: true` requests suspension when no independent work remains; these return a ready result without suspension if an event is already available. Watcher stdout produces complete-line events, coalesced over 200ms; stderr is written to its own file. Recurring output is bounded, and an excessively noisy watcher is stopped. A new watcher command has a five-minute default safety lifetime, configurable up to thirty minutes; an existing terminal subscription follows that process and session's lifecycle.

`terminal/monitor.ts` owns subscriptions, event sequencing, bounded results, and wait-any state. `terminal/notify.ts` batches notifications, preserves incremental monitor output while the agent is busy, and consumes already-returned events without a second wake-up. A delivered event releases the waiting state before `sendMessage(..., {triggerTurn: true})` resumes the same session. Events are appended as task data and do not change system prompts or earlier messages.

Goal stops scheduling rounds while a monitor owns the wait. Clearing the wait alone does not schedule another round: a real resumed request must run first, including events delivered as steering into an existing run. Child AgentSessions retain their lifecycle across suspension and complete only after the resumed run settles. Their cancellation closes their own monitors and processes. These controls use the existing Pi extension/event interfaces; the feature does not patch the vendor agent loop.

The runtime projects `backgroundWait` separately from `running`, so idle monitoring does not masquerade as an active model request or queue new user input. Desktop shows the wait, permits a new message, and keeps a cancellation button available. Stop synchronously revokes subscriptions and queued notifications before awaiting owned watcher cleanup. Cancelling a subscription to an existing service leaves that service running; stopping the terminal explicitly stops its process. Session shutdown removes every subscription and cleans managed processes. Failed wake-ups and cleanup failures are surfaced.

The implementation was compared with the [Claude Code Monitor reference](https://code.claude.com/docs/en/tools-reference#monitor-tool) and actual Orb Monitor calls; the source evidence is recorded in [claude-monitor-20261031.json](claude-code-cache/evidence/claude-monitor-20261031.json). Claude's monitor lifetime timeout also remains distinct from blocking an agent for a result.

Verification on 2026-10-31: all **1,703 workspace tests** pass with no skips or failures; workspace type/architecture checks and the Desktop production build pass. Real Runtime/AgentSession tests use local simulated model streams and file-triggered watcher processes to verify one request, idle suspension, then exactly one resumed request. The real React App DOM smoke verifies the monitor status, available composer, session switching and idle cancellation, with no external requests or page errors. Waiting status travels through a synchronous `background_wait_updated` event, so it cannot overwrite a newer running/aborting state with a delayed full snapshot. [Verification evidence](claude-code-cache/evidence/monitor-verification-20261031.json) records the logs and scenarios. This verification updates source and build output; it does not replace the installed macOS application.

## Unified browser and workspace memory curation

The agent sees one `browser` tool. `list` returns common operations without a browser connection; `tools` discovers operation descriptions and, when given a name, that operation's input schema; `call` validates the arguments and executes it. Common operations retain the managed page handles and snapshots. Additional built-in browser MCP operations are exposed under `devtools.*` through the same gateway. The agent-facing `mcp` gateway excludes this server, while the external local MCP CLI retains its existing access. Child agents remain unable to control the shared desktop browser.

Each conversation permits eight total browser tabs. Creation reserves capacity synchronously, including concurrent CDP/MCP and UI requests; exceeding the limit returns an error asking the caller to reuse or close an existing page. Ordinary pages are never evicted to make room. When an Agent turn settles, untouched Agent-owned blank pages are cleaned up only after loading ends and a DOM check confirms they have no content. User pages and new navigation remain protected. Reading browser version information does not create a tab.

Application upgrades activate `monitor` in restored main conversations and replace the former individual browser declarations with `browser`. This explicit upgrade changes the next request's tool declarations; it preserves saved conversation messages and the session's system-prompt snapshot. Routine turns continue to use the stable prompt.

Main and child agents write memory candidates into the workspace's `jottings/` directory. These notes are not injected as durable memory. The file-tool policy directs writes away from the long-term index, documents and global memory. A workspace curator reads changed notes and workspace conversation transcripts, selects durable facts, removes duplication and maintains `MEMORY.md` plus its documents. Global memory remains user-managed. Successful batches acknowledge only the input revisions they captured, so notes changed during a run remain pending; failures do not acknowledge inputs. Source notes remain available for review.

Automatic curation is enabled by default while the application is running: it runs at the configured turn threshold or after five minutes of workspace inactivity. Sibling main/child sessions share an idle coordinator, and a workspace file lease permits one curator process at a time. Successful batches drain pending inputs in bounded batches; no new inputs means no model call, and failed work is not retried in a loop. Users can disable automatic curation or run it manually. The memory panel provides a separate notes view and one provider/model configuration shared by all workspace curators; an unset selection explicitly follows the current conversation model.

New workspace memory directories use canonical path identities, keeping same-named folders isolated. Old directories with a verified owner remain in place for saved prompt compatibility. Ambiguous legacy directories remain untouched and are shown with an import notice instead of being assigned to a workspace automatically.

Mounted folders and browser partitions use the same canonical workspace identity, including symlinks and macOS `/var` aliases. The browser retains an existing alias cookie partition when no canonical partition exists, persisting that association. If both already exist, it selects the canonical partition and leaves the other data untouched; it never merges or overwrites login stores.

Named Claude and Codex subscription providers are initialized from the same account definitions for the main runtime, child sessions and headless memory workers. Account credentials stay under their own IDs in the existing auth store. Children initialize their local model catalog before restoring a saved selection and report unavailable models or credentials without switching accounts. Headless workers load the subscription extension before resolving their configured model.

## Operational diagnostics

Main, child and memory agents share metadata-only observers for model requests, responses and tool execution. Records include session/workspace identity, provider/model, elapsed time, provider-reported token/cache/cost usage, tool routing, parameter shapes and fingerprints, output size, and the preceding failed call for the same target. These failure associations support investigating parameter corrections without retaining the arguments. MCP adds backend invocation IDs, connection/reconnection/transport failures and returned-error results. Browser lifecycle, monitor wake/cancel and memory scheduling/completion events use the same diagnostic format.

Tool text token counts are explicitly estimates (`text_chars_div_4`), separate from model-reported usage; an MCP call generally does not report an exact model token charge. Byte measurements count string content and mark bounded traversal. Diagnostic records do not contain full model request bodies, prompts or tool results. Existing conversation JSONL remains the source transcript rather than being duplicated into diagnostic logs. Observers do not change model payloads or saved context.

Diagnostics rotate into gzip at 10 MiB, keep ordinary archives for 7 days and error mirrors for 30 days within a shared 256 MiB budget, and prioritize error history when trimming. Active writes and unfinished compression sources are protected. See [diagnostic retention and configuration](../packages/diagnostics/README.md) for recovery, privacy and size limits.

## Extension-first product architecture

CoilCoil follows an extension-first rule: when a mature Pi extension already implements a capability, the product bundles and reuses that extension, then adds a GUI control and visualization layer around it. CoilCoil must not build a second competing implementation merely because the original extension exposes a TUI-first experience.

The preferred order is:

1. Bundle a pinned, reviewed Pi extension inside CoilCoil.
2. Use the extension's existing configuration format, runtime behavior, lifecycle, and tool implementation.
3. Project its state and events through a thin typed bridge for the Desktop UI.
4. Provide GUI configuration, status, preview, cancellation, and diagnostics without moving core behavior into the renderer.
5. If a stable headless API is missing, add the smallest possible public API to the extension or maintain a thin patch while proposing the change upstream.
6. Reimplement the capability in CoilCoil only when no suitable extension exists or the extension cannot satisfy product safety and lifecycle requirements.

Examples:

- MCP reuses `pi-mcp-adapter`; CoilCoil only adds configuration and status UI.
- Subagents run in CoilCoil's own extension, which executes child AgentSessions in-process and publishes typed activity events plus an RPC channel for stop/status/resume. Runtime Core consumes that contract; the dedicated Desktop cards, execution details, and controls will be rebuilt against the stable CoilCoil protocol instead of extension-internal types.
- Workflow tools remain Pi extensions; the activity panel visualizes goals, queued messages, and subagents.

When `pi-mcp-adapter` is reloading, its native `not_initialized` or `init_failed` result is projected as “初始化中” or “暂不可用”. CoilCoil does not mistake that lifecycle state for a new MCP schema and does not fall back to a second protocol implementation.

MCP enable/disable uses the adapter's native `disabled` field and project override writer. Tool, resource, connection, and disabled counts come from the adapter's stable `pi-mcp-adapter/status/v1` event. The Desktop does not infer these states by opening its own MCP connection.

The Desktop logout control invokes the adapter's existing `/mcp logout <server>` command through the same event bridge. CoilCoil does not delete or reinterpret the adapter's credential store itself.

Sensitive MCP environment and header values remain in the adapter-compatible configuration, but the editor renders sensitive keys as masks and preserves the stored value when the mask is left untouched. Adapter diagnostics are recursively redacted in Runtime Core before crossing the Desktop IPC boundary.

This rule also applies to future capabilities: configuration screens, previews, dashboards, and controls are product UI, while the corresponding Agent behavior should remain an extension whenever a suitable extension exists. A Desktop-facing bridge may expose extension events and commands, but it must not duplicate the extension's protocol client, lifecycle manager, credential store, or tool implementation.

Every new Agent-facing requirement must pass an extension-reuse review before implementation begins:

1. Check Pi core and the extensions already bundled by CoilCoil for the capability.
2. Check maintained third-party Pi extensions when the bundled set does not provide it.
3. Record which extension owns execution, configuration, lifecycle, persistence, cancellation, and diagnostics.
4. Design the Desktop work as configuration, visualization, and control surfaces over that owner.
5. Document any missing headless event or command as a thin adapter/fork requirement instead of silently creating a parallel implementation.

This review applies equally to MCP, subagents, skills, memory, approvals, browser automation, background jobs, and future Agent tools.

Bundled extensions are still part of the CoilCoil runtime distribution. Extension-first does not mean loading packages from the user's local Pi installation.

## Pi thin fork

Pi is committed under `vendor/pi` through Git subtree. CoilCoil builds against that local source so desktop releases are reproducible and debuggable. Product-specific behavior remains outside the fork unless Pi's public SDK cannot provide a required runtime capability.
