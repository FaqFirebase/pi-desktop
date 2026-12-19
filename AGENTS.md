# Pi Desktop

An Electron desktop application that is a GUI for the Pi coding agent. It also runs OMP (oh-my-pi). The project is in alpha; see Version below.

## Version

The project is in **alpha**. APIs, IPC contracts, on-disk config formats, and packaged-app behavior can change without notice. Do not treat anything as stable.

- Never call an alpha release production-ready
- Breaking changes are acceptable before 1.0.0
- Keep forward migration paths when practical

## Architecture

### Stack

- **Electron 43**: desktop shell with secure IPC
- **React 19**: UI framework
- **TypeScript**: strict typing throughout
- **Vite**: build tooling through electron-vite
- **Tailwind CSS v4**: styling
- **Zustand**: state management
- **Pi RPC mode**: JSONL over the agent subprocess's stdin/stdout

### Security

- `contextIsolation: true`
- `nodeIntegration: false`
- `sandbox: true`
- All IPC channels use typed contracts and validate their payloads
- The renderer has no access to Node APIs
- Main-window navigation is pinned to the packaged renderer; privileged IPC checks that the sender frame is the app renderer
- Every IPC channel serves the main and Quick Chat windows only: `ipc-sender-guard.ts` wraps `ipcMain.handle` and `ipcMain.on` before any handler is registered and refuses `<webview>` guests and preview/Browser pane partitions
- The Browser pane `<webview>` uses its own in-memory partition: http/https main-frame loads only, no permissions, no downloads, a picker preload that exposes nothing to the page; the file-preview rules are unchanged
- Per-workspace trust gate: until the user trusts a workspace, the allow rules in its own `.pi-desktop/permission-rules.json` are ignored and its HTML preview runs without scripts or network
- Programs the app starts by bare name resolve from PATH only, not from the working folder (`windows-exe-search.ts`; Windows)
- Attachment reads are limited to picked or in-workspace paths; session deletion is confined to the session stores; package specs are validated before the Pi CLI runs
- Open with system app refuses runnable files (extension blocklist, execute bit on macOS/Linux); every open-path action is limited to open workspaces, session stores and listed session folders

### Interface text

- One i18next default instance per process (`src/shared/i18n`), starting in English; language files live in `resources/locales/<code>/translation.json`
- Components call `useTranslation()` from `react-i18next`; other code imports `t` from `src/shared/i18n`. Text is built when called, never stored translated at module load
- Logs, `appLog.*`, and the diagnostics report use `tEnglish` (also from `src/shared/i18n`) instead of `t`, so they stay in English whatever the interface language
- Product names ("Pi Desktop", "Pi", "OMP") are never translation keys. They come from `agentEngineLabel()`, `councilAgentLabel()`, or a named constant
- `npm run lint` runs `i18next-cli lint` and `i18next-cli extract --ci --dry-run`, so hard-coded text and stale keys fail CI
- Code never decides behavior from a translated display string. It reads the underlying values (failure codes, `kind`/`ToolKind` enums, error types) instead
- `t` from `useTranslation()` changes identity on every language switch. List it in the deps of a `useMemo`/`useCallback` that builds text, but never in the deps of a `useEffect` that does I/O or resets state (a re-run once discarded unsaved editor edits). Keep the outcome as data and translate it at render (`utils/preview-load-error.ts`)
- `i18next-cli extract` finds keys only in `t('literal.key')` calls on an identifier named `t`, or through a key map declared in the same file. A translator passed to a helper must be a parameter named `t`. A key map imported from another file is invisible to the extractor, and `removeUnusedKeys` deletes its keys. Share labels through a helper that calls `t` directly (`utils/process-status-label.ts`)

## Project structure

Modules have colocated `*.test.ts` files, and `resources/` and `scripts/` have tests too. CI runs `npx tsx --test $(find src resources scripts -name '*.test.ts')`.

```
src/
├── shared/                       # Code shared by main + renderer (pure, typed)
│   ├── ipc-contracts.ts          # Typed IPC channel definitions
│   ├── default-settings.ts       # Single source of truth for AppSettings defaults
│   ├── app-settings.ts           # Merge a settings file over the defaults; replace unknown enum values
│   ├── keyboard-shortcuts.ts     # Configurable shortcut actions, defaults, matching, conflict checks
│   ├── permission-mode.ts        # Permission modes in UI order
│   ├── council-config.ts         # Council planning config, prompts, parsers
│   ├── models-config.ts          # Custom models.json validate/merge
│   ├── package-filter.ts         # Tokenized catalog search, shared main+renderer
│   ├── skill-groups.ts           # Skills panel groups: a display setting keyed by skill name; skill files never move
│   ├── package-spec.ts           # Validate package specs before the Pi CLI runs
│   ├── omp-profile.ts            # OMP profile name rule
│   ├── version-compare.ts        # x.y.z-prerelease ordering (app and package update checks)
│   ├── path-compare.ts           # Platform-aware path equality (win32 case-fold); main+renderer
│   ├── folder-drop.ts            # Pure helpers for drag-drop folder -> workspace
│   ├── attachment-rules.ts       # Rules for picked and dropped chat attachments
│   ├── git-diff.ts               # Diff path model (Git C-quoting), pinned diff options, splitting, repository-root -> workspace path helpers
│   ├── file-url.ts               # file:// URLs for local paths, every segment percent-encoded (drive and UNC paths)
│   ├── preview-partitions.ts     # File-preview <webview> partition names, the ones main hardens; the Browser pane partition
│   ├── browser-pane.ts           # Browser pane: address-bar URL rule (http/https only), fixed pane keys, zoom steps, saved URLs
│   ├── chat-import.ts            # Chat import contracts: sources, source labels, imported-message markers
│   ├── browser-pick.ts           # Element picker: selector, label, caps, pick payload check, capture rect
│   ├── split-pane.ts             # Split pane slots, their bound-chat channels, the pane update event
│   ├── repo-set-draft.ts         # Repo set editing: unique names; the first repository is the main one
│   ├── subagent-task.ts          # Subagent rows for the Subagents panel, rail badge and composer strip: parsers and reducers
│   ├── agent-monitor.ts          # OMP role monitor contracts: Main/Smol/Slow/Advisor usage, models, Advisor state
│   ├── agent-roles.ts            # Smol/Slow/Advisor selectors (`provider/id[:thinking]`): parse, build, normalize
│   ├── extension-status.ts       # Extension statuses (ctx.ui.setStatus) of one runtime: apply one setStatus request; tell a statuses-only snapshot change apart
│   ├── untrusted-data.ts         # Wrap file/agent text as a labeled untrusted-data block
│   ├── agent-engine-label.ts     # Display names for the Pi/OMP engines (every surface reads this one map)
│   ├── product-name.ts           # "Pi Desktop" display name (a named constant, never a translation key)
│   ├── i18n/                     # i18next instance, t/tEnglish, bundled languages, OS-language resolver, pseudo-language, locale checks
│   ├── pi-command.ts             # Slash-command filtering
│   ├── fork-point.ts             # Fork/branch message helpers
│   ├── session-lineage.ts        # Cross-session lineage tree
│   ├── session-preview.ts        # First user message -> one-line row label
│   ├── stopped-answer.ts         # The one rule for an answer the user stopped (stopReason "aborted")
│   ├── sidebar-width.ts          # Bounds/resolution for the user-adjustable sidebar width
│   ├── chat-width.ts             # Chat column width setting values (normal / full)
│   ├── keep-awake.ts             # Keep-awake modes (off / while agents work / always) and status values
│   ├── editors.ts                # Editor ids, open-path request/result types, preferred-editor fallback rule
│   ├── terminal-slot.ts          # Terminal slots (shell, editor) of a workspace and their PTY pool keys
│   ├── terminal-height.ts        # Default and bounds for the resizable terminal
│   ├── typesafe.ts               # TypeSafe (Jev) values shared by both processes
│   ├── voice-models.ts           # On-device speech-to-text model catalog (other voice-*.ts hold dictation helpers)
│   ├── voice-server.ts           # Transcription server settings, endpoint rule, which transcriber dictation uses
│   ├── workflow-control.ts       # Control eligibility for persisted workflow runs
│   └── theme/                    # Theme-file format, resolver, syntax defaults, tokens
├── main/
│   ├── index.ts                  # App lifecycle, window creation, hardening
│   ├── window-hints.ts           # Optional window title label from the environment
│   ├── i18n.ts                   # Main-process language: OS language list, pseudo-language gate, apply the setting
│   ├── ipc-handlers.ts           # IPC composition root (creates context, calls ipc/ modules)
│   ├── ipc/                      # Domain-specific IPC handler modules (pi, session, files, ...)
│   │   ├── editor-handlers.ts    # SYSTEM_OPEN_PATH and EDITORS_DETECT, main-sender checked
│   │   └── chat-import-handlers.ts # CHAT_IMPORT_LIST and CHAT_IMPORT_RUN, main-sender checked, one run at a time
│   ├── app-log.ts                # Main-process log: ring buffer + JSONL file in the GUI data dir
│   ├── log-redaction.ts          # Remove tokens, URL credentials and secret env values from log text
│   ├── log-export.ts             # Export logs file: report + both log files, redacted; dated file name
│   ├── renderer-error-log.ts     # Renderer error records -> app log, checked, capped and rate limited
│   ├── renderer-crash-recovery.ts # Renderer gone: ignore, reload once, or ask Reload/Quit
│   ├── workspace-activity.ts     # Per-workspace activity state machine (working/approval/completed/failed)
│   ├── notify-decision.ts        # Pure should-we-notify decision (focus/active-workspace aware)
│   ├── diagnostics.ts            # Assembles the Diagnostics view's report
│   ├── diagnostics-report.ts     # Pure report helpers (provider key classification etc.)
│   ├── git-availability.ts       # git --version at start and on Check again, cached; missing / failed / found
│   ├── pi-rpc-manager.ts         # Agent subprocess management (pi or omp), startup readiness probe, descendant-tree kill
│   ├── pi-binary-resolution.ts   # Locate and identify installed pi/omp executables
│   ├── pi-paths.ts               # Per-engine session-store roots; which engine owns a session file
│   ├── omp-paths.ts              # OMP's directories for the profile OMP runs under
│   ├── pi-dotenv.ts              # Read ~/.pi/.env for agent processes, the terminal, and Diagnostics
│   ├── agent-resources.ts        # Path of a file shipped in resources/ (an agent extension), dev and packaged
│   ├── latest-project-session.ts # Per-engine session directories of a project; its latest session
│   ├── streaming-text-tracker.ts # Offsets of streamed text, so a view that returns mid-message stays in sync
│   ├── session-trash.ts          # Deleted sessions go to the desktop trash (trash-cli, then gio)
│   ├── path-authorization.ts     # Path containment checks (attachment/session IPC)
│   ├── renderer-origin.ts        # Trusted-renderer URL check (navigation + IPC sender)
│   ├── ipc-sender-guard.ts       # Every IPC channel: main and Quick Chat windows only, guests refused
│   ├── preview-guest.ts          # File-preview guest rules: which guest is the PDF preview, scripts, per-partition request block
│   ├── browser-pane-guest.ts     # Browser pane guest rules: web preferences, pop-up decision, main-frame request block
│   ├── browser-pane-session.ts   # Browser pane partition hardening and per-guest rules (pop-ups, navigation, pane keys)
│   ├── window-background.ts      # Native window background that follows the theme
│   ├── workspace-trust.ts        # Per-workspace trust registry (gates allow rules + preview)
│   ├── workspace-manager.ts      # Multi-workspace management
│   ├── git-conveyor.ts           # Validated commit, push, branch, and GitHub PR commands
│   ├── commit-message-generator.ts # One-shot engine run that suggests a commit subject
│   ├── commit-message-service.ts # Commit message suggestions cached per workspace and diff
│   ├── file-service.ts           # Folder listings for the tree, search, git status, disk watcher (native recursive on Windows/macOS, one watch per folder on Linux), read/write
│   ├── terminal-service.ts       # node-pty PTY management
│   ├── workspace-terminals.ts    # One PTY per workspace, independent of the visible panel
│   ├── terminal-program.ts       # The program an editor PTY starts: direct, or through cmd.exe for a Windows shim
│   ├── editor-detection.ts       # Editor table, install paths, PATH probe, line arguments per editor family
│   ├── open-path-policy.ts       # Open-path roots, containment, runnable-file check
│   ├── path-opener.ts            # Open in editor / with system app / show in folder, effects injected
│   ├── agent-detection.ts        # Detect claude/codex/pi CLIs (council)
│   ├── council-manager.ts        # Council consultant fan-out + streaming
│   ├── notes-manager.ts          # Reusable prompts/notes persistence
│   ├── session-tags.ts           # Session tag persistence
│   ├── session-paths.ts          # Session dir <-> real path (de)sanitization, Windows-safe
│   ├── session-name.ts           # Read a session's display name from its .jsonl
│   ├── activity-stats.ts         # Persisted per-day message/token/model stats store
│   ├── package-catalog.ts        # pi.dev catalog crawl, concurrent + prefetched + cached
│   ├── package-updates.ts        # npm-registry update check + OMP npm-plugin update spec
│   ├── auto-tag.ts               # Machine-derived session tags
│   ├── archived-sessions.ts      # Archived session persistence
│   ├── session-timestamp-store.ts # {sessionId: epochMs} registry file behind archived, pinned and unread sessions
│   ├── pinned-sessions.ts        # Pinned sessions file; pinned rows stay listed past the list cap
│   ├── session-unread.ts         # Unread sessions: a turn ended while the session was not on screen
│   ├── app-data-paths.ts         # Resolve app data directories
│   ├── attachment-reader.ts      # Read chat attachments (image base64 / text)
│   ├── fs-errors.ts              # Friendly file-system error messages
│   ├── models-file.ts            # Per-engine models file (Pi models.json / OMP models.yml) resolve + parse
│   ├── omp-fork-points.ts        # Fork candidates read from an OMP session file (no get_fork_messages RPC)
│   ├── omp-stopped-answers.ts    # Stopped answers a reloaded OMP session leaves out of get_messages, read back from its file
│   ├── omp-events.ts             # OMP events Pi names differently, renamed to Pi's shape as they arrive (manual compaction)
│   ├── omp-plugin-list.ts        # Parse `omp plugin list --json` for the installed-packages panel
│   ├── omp-usage.ts              # Parse `omp usage --json` (account usage limits, saved resets) for the status popover
│   ├── cli-json.ts               # The JSON object an engine CLI printed with `--json`, behind any warnings
│   ├── skills-discovery.ts       # Per-engine skill roots scan + catalog merge
│   ├── session-claims.ts         # Cross-instance claims: one Pi Desktop runs an agent on a session file at a time
│   ├── session-metadata.ts       # Bounded reader: session name, header, first-message preview; header-only (disposable) means metadata only
│   ├── session-jsonl.ts          # Session JSONL text -> entries (a partial last line is skipped)
│   ├── chat-import-turns.ts      # Chat import: neutral events and turns, the assembler between converters and writers
│   ├── chat-import-writer.ts     # Chat import: session v3 lines per engine (OMP title slot, Pi session_info, built-in tools)
│   ├── chat-import-claude-code.ts # Chat import: Claude Code records -> events; active-branch scan
│   ├── chat-import-codex.ts      # Chat import: Codex records -> events; shell and patch calls, index titles
│   ├── chat-import-sources.ts    # Chat import: source roots, file layout check, the chat list
│   ├── chat-import-index.ts      # Chat import: chats already imported per engine (chat-imports.json)
│   ├── chat-import-runner.ts     # Chat import: stream each source, write a temp file, rename into the engine's store
│   ├── session-lineage-reader.ts # Parent links and labels across the session store
│   ├── get-messages-trim.ts      # Shrink a get_messages response before IPC
│   ├── message-update-trim.ts    # Drop the whole-message copies from each streamed message_update as it arrives
│   ├── map-concurrent.ts         # Bounded-concurrency mapper
│   ├── extension-ui-ipc.ts       # Extension-UI half of the IPC surface
│   ├── pi-event-router.ts        # Routes every runtime's Pi events to the renderer; secondary views (Quick Chat, split panes) own their runtime's approvals
│   ├── subagent-transcripts.ts   # Subagent transcripts: OMP RPC, pi-subagents inspect command, foreground session files
│   ├── agent-monitor.ts          # Per-process OMP role monitor: picker roles, Advisor on/off, project role change + restart
│   ├── agent-advisor.ts          # `/advisor` built-in calls and their output capture
│   ├── agent-ledger.ts           # Role, advisor and subagent usage read from OMP session journals
│   ├── agent-roles.ts            # Role overrides: Settings defaults + project choice merged into one `--config` overlay; OMP config.yml read only
│   ├── git-worktree.ts           # Isolated Git worktrees for New Task; a missing git binary is GitNotInstalledError
│   ├── git-head-watcher.ts       # Reports a HEAD or local branch change made outside the app; always on for the active workspace
│   ├── folder-tree-watcher.ts    # Linux disk watcher: one fs.watch per folder, none per file; follows folders made or removed later
│   ├── repo-sets.ts              # Saved repo sets (repo-sets.json); a picked folder resolves to the top of its checkout
│   ├── linked-worktrees.ts       # Worktrees of an isolated linked task, one shared branch
│   ├── linked-ship.ts            # Ship all: commit, push, and pull request per repository, linked repositories first
│   ├── linked-task-status.ts     # One repo bar row per repository of a linked task
│   ├── theme-store.ts            # User theme files: list, save, delete, install from URL, gallery
│   ├── api-key-store.ts          # API key rule; one key in an owner-only file in the GUI data dir
│   ├── typesafe-key-store.ts     # TypeSafe API key in an owner-only file in the GUI data dir
│   ├── typesafe-skill.ts         # Install the TypeSafe agent skill from a pinned release, digest-checked
│   ├── voice-model-store.ts      # Downloaded speech models under the GUI data dir
│   ├── voice-model-download.ts   # Pick and download one speech model's files
│   ├── voice-protocol.ts         # `pi-voice` scheme that serves model files to the renderer
│   ├── voice-gpu-switches.ts     # Chromium GPU switches for the saved voice device, read before app ready
│   ├── voice-server-transcription.ts # One segment as WAV to the user's OpenAI-compatible server; its API key file
│   ├── global-dictation-shortcut.ts # System-wide dictation key (Electron globalShortcut), toggles the composer mic
│   ├── workflow-monitor.ts       # ~/.pi/workflows run and project discovery
│   ├── tray-manager.ts           # System-tray lifecycle (minimize to tray on close)
│   ├── tray-decision.ts          # Pure tray-availability decision
│   ├── dbus-probe.ts             # Session-bus probes shared by tray and keep-awake
│   ├── keep-awake.ts             # Sleep-block layer: Electron power-save blocker
│   ├── keep-awake-system-inhibitor.ts # Sleep-block layer: systemd sleep lock for Linux desktops with no power service
│   ├── keep-awake-coordinator.ts # Picks the sleep-block layer that works on this system
│   ├── keep-awake-controller.ts  # Mode + work -> hold, release delay, status
│   ├── keep-awake-service.ts     # Keep-awake Electron singletons
│   ├── runtime-turn-state.ts     # Is one runtime running a turn (not waiting on the user)
│   ├── agent-work-tracker.ts     # Is any agent work running (turns, council, background subagents)
│   ├── background-subagent-runs.ts # Subagent runs that outlive a turn
│   ├── startup-launch.ts         # Cross-platform "Run on startup"
│   ├── autostart-linux.ts        # Linux freedesktop autostart entry helpers
│   ├── editor-guard.ts           # Unsaved-editor guard for quit/close/reload
│   ├── windows-exe-search.ts     # Windows: no program starts from the working folder by bare name; child env for direct and cmd.exe launches
│   └── cmd-escape.ts             # cmd.exe escaping for Windows shell:true spawns
├── preload/
│   ├── index.ts                  # contextBridge API
│   └── browser-pane.ts           # Browser pane picker preload: overlay, pick on a real click, sendToHost only
└── renderer/
    ├── index.html                # Entry HTML with CSP
    ├── public/theme-boot.js      # Paints the last theme's colors before the first frame
    └── src/
        ├── main.tsx              # React root
        ├── app.tsx               # App shell with view routing
        ├── store.ts              # Zustand state management
        ├── hooks.ts              # Event subscriptions, lifecycle, command catalog
        ├── hooks/use-folder-drop.ts # Drop a folder onto the window to open it as a workspace
        ├── global.d.ts           # Renderer ambient types
        ├── i18n.ts               # Boot language, language picker options, apply the language setting
        ├── message-parsing.ts    # Pi messages -> display messages
        ├── message-grouping.ts   # Tool-name labels and message grouping
        ├── next-steps.ts         # Hide next-steps calls from the chat; the latest turn's suggested steps
        ├── send-queue.ts         # Messages sent while the agent works, per workspace; the store sends the oldest at turn end
        ├── frame-batch.ts        # Hold streamed message_update events until the next frame (main store and Quick Chat); other events apply them first
        ├── streaming-markdown.ts # Split a streaming answer into finished Markdown blocks, the tail being written, and an open code fence
        ├── editor-terminal-state.ts # Store reducers for a workspace's Editor terminal tab
        ├── turn-activity.ts      # Running-turn elapsed time and the "no event for 30 s" stall rule
        ├── reattached-tool-calls.ts # Mark unfinished tool calls as running when a view returns mid-turn
        ├── claude-cli-markers.ts # Parse pi-claude-cli tool markers into tool cards
        ├── subagent-transcript-view.ts # What the Subagents panel's transcript view shows
        ├── hooks/use-subagent-transcript.ts # Keep a subagent's transcript live while it runs and the chat is on screen
        ├── theme/engine.ts       # Apply a resolved theme to the document
        ├── themes/               # Built-in theme JSON files
        ├── index.css             # Tailwind + theme overrides
        ├── voice/                # Mic capture, speech-model Web Worker, live dictation hook
        ├── utils/
        │   ├── app-shortcuts.ts  # Dispatch configurable shortcuts to app actions
        │   ├── commit-push-shortcut.ts # Review / Commit and push shortcut flow
        │   ├── tab-navigation.ts # Project/session tab order, closed project tabs, next/previous tab
        │   ├── planning-prompt.ts # Plan/read-only prompt wrapper
        │   ├── compose-prompt.ts # Typed text + staged files -> prompt (text files inlined as data, images as blocks)
        │   ├── browser-pick-attachments.ts # Browser pane pick -> composer attachments (text block + PNG)
        │   ├── ssh-chat-draft.ts       # Durable unsent composer drafts (local + SSH): per-session keys, per-surface unsaved keys, migration, sweep on delete
        │   ├── ipc-error.ts      # Strip Electron's remote-method prefix from IPC errors
        │   ├── renderer-error-report.ts # Window errors, rejections and boundary catches -> main; crash details text
        │   ├── launch-view.ts    # First view after load: a reload returns to Chat
        │   ├── quick-switcher.ts # Token filters for the palette's workspace/session/file sections
        │   ├── rank-file-results.ts # Basename-tiered ranking for file search hits
        │   ├── session-title.ts  # Distinguishable fallback session titles
        │   ├── session-pin-order.ts # Pinned rows first in pin order, then newest first
        │   ├── session-diff.ts   # Filter diff files to those the session's edit/write calls touched
        │   ├── heatmap-grid.ts   # Weeks/intensity layout for the stats mini-heatmap
        │   ├── model-search.ts   # Tokenized model-picker search (treats -_./: as spaces)
        │   ├── model-recency.ts  # Last-picked time per model, for picker ordering
        │   ├── thinking-levels.ts # Thinking levels a model offers
        │   ├── theme.ts          # Theme application
        │   ├── ui-font.ts        # Apply the UI font setting
        │   ├── debounced-buffer.ts # Debounced editor text buffer
        │   ├── format-relative-time.ts # Relative-time labels capped at days
        │   ├── format-duration.ts # Short countdowns ("4d 10h") in the interface language
        │   ├── format-number.ts # Decimals and percents in the interface language
        │   ├── relative-time.tsx # Shared ticking "now" for relative labels
        │   ├── stale-guard.ts    # Last-write-wins guard for overlapping loads
        │   ├── single-flight.ts  # One run at a time; calls during a run share one follow-up run
        │   ├── file-tree-listing.ts # File tree: which folders are open, and listing the root plus every open folder
        │   ├── preview-load-error.ts # Preview load/save failure kept as data, translated at render
        │   ├── chat-width.ts     # Chat column width setting -> message/composer max-width classes
        │   ├── process-status-label.ts # Translated agent process status (status popover, Diagnostics)
        │   ├── extension-status-line.ts # Extension statuses as plain text: the status bar's (by key) and the subagent strip's
        │   ├── open-path-action.ts # Run an open-path action: show the Editor tab, or the refusal with its follow-up
        │   ├── open-path-refusal.ts # Open-path refusal -> message and follow-up action
        │   └── workflow-runs.ts  # Session id used to scope workflow runs
        └── components/
            ├── sidebar.tsx        # Workspace switcher, nav, sessions grouped by folder, inline rename
            ├── sidebar-session-labels.ts # Session row label helpers
            ├── home-screen.tsx    # Full Home launcher (stats, recents, open folder / new session)
            ├── task-launcher.tsx  # New-task modal that starts a real background session
            ├── mission-control.tsx # Global live-session and workflow inbox
            ├── git-conveyor-actions.tsx # Git bar: Commit, Commit + Push, Push, PR / Open PR #N, commit dialog
            ├── git-missing-banner.tsx # Git missing or not running: Home and workspace banner, How to install, Check again
            ├── project-branch-selector.tsx # Status-bar branch menu: switch branch, New branch
            ├── stats-panel.tsx    # Activity stats dashboard on Home
            ├── chat-panel.tsx     # Main streaming chat; empty session = center prompt + project picker
            ├── chat-project-picker.tsx # Empty-chat project / no-project picker under the composer
            ├── chat-input.tsx     # Composer: mentions, attachments, model/thinking/permission pickers, mic, #tags
            ├── composer-draft.ts  # Composer draft kept apart from recalled prompts
            ├── model-selector.tsx # Composer model picker (searchable, keyboard-driven)
            ├── subagent-progress.tsx # Compact live subagent strip on the composer
            ├── subagent-panel.tsx # Right-side Subagents panel: the chat's subagents and one live transcript
            ├── agent-monitor.tsx  # Subagents panel: role models, usage, Advisor toggle, project model change
            ├── agent-role-settings.tsx # Settings > Agent Configuration: Smol/Slow/Advisor models for every OMP session
            ├── subagent-task-row.tsx # One subagent row with its status icon
            ├── voice-mic-button.tsx # Composer mic button for voice dictation
            ├── chat-code-highlight.ts # Fenced-code syntax highlighting -> HTML
            ├── chat-file-link.ts  # Detect/classify filenames mentioned in chat text
            ├── copy-button.tsx    # Shared copy-to-clipboard button
            ├── image-viewer.tsx   # Read-only image preview pane
            ├── council-panels.tsx # Council planning live cards + gate
            ├── message-bubble.tsx # Messages with edit/branch/copy/export
            ├── streaming-bubble.tsx # Live streaming indicator
            ├── streaming-markdown.tsx # Streaming Markdown: finished blocks render once; an open code fence stays plain until it closes
            ├── next-steps-bar.tsx # Suggested next steps under the reply; a click fills the composer
            ├── send-queue-list.tsx # Queued messages on the composer: Send now, Edit, Remove; shows when the queue is paused
            ├── turn-activity-line.tsx # "Working · 1m12s" while a turn runs; a stall warning with Stop
            ├── markdown-renderer.tsx # Markdown + syntax highlight
            ├── code-editor.tsx    # CodeMirror 6 editor
            ├── code-editor-language.ts   # Language detection
            ├── code-editor-highlight.ts  # Theme-aware highlight style
            ├── code-editor-git.ts # Git change markers in the editor gutter
            ├── code-editor-setup.ts # codemirror basicSetup without the lint keymap (no linter; Mod+Shift+M stays the app's)
            ├── status-bar.tsx     # Agent status, branch menu, extension statuses, workflows, context, compact, cost, panel toggles
            ├── status-popover.tsx # System status popup
            ├── settings-panel.tsx # Language, theme, font, behavior, shortcuts, council settings (live-preview draft)
            ├── shortcut-settings.tsx # Settings > Keyboard shortcuts recorder
            ├── editor-settings.tsx # Settings > Editor: detected editors, System default, Rescan
            ├── settings-controls.tsx # Settings rows and select fields shared by the Settings sections
            ├── voice-settings.tsx # Settings > Voice dictation
            ├── typesafe-settings.tsx # Settings > TypeSafe Jev
            ├── chat-import-settings.tsx # Settings > Import chats (Claude Code and Codex chats into Pi or OMP)
            ├── custom-models-editor.tsx # Custom models/providers editor
            ├── permission-selector.tsx # Permission mode selector
            ├── permission-mode.ts # Permission mode helpers
            ├── permission-rules-editor.tsx # Permission rules editor (Settings > Behavior)
            ├── permission-rules-editor-helpers.ts # Permission rules editor parse/validate helpers
            ├── session-panel.tsx  # Sessions grouped by project
            ├── session-menu-position.ts # Session menu placement
            ├── timeline.tsx       # Agent activity timeline
            ├── review-rail.tsx    # Review panel: permissions, approvals, changed files, session status
            ├── chat-tool-rail.tsx # Right-edge icon rail: review, files, diff, subagents, browser, and terminal toggles
            ├── package-browser.tsx # Package/skill browser, fetch-once + local filter, update check
            ├── skills-panel.tsx   # Skills browser: search, user-made groups (settings `skillGroups`)
            ├── notes-panel.tsx    # Reusable prompts/notes
            ├── note-picker.tsx    # Insert a saved note
            ├── command-palette.tsx # Ctrl/Cmd+K quick switcher (commands, workspaces, sessions, files)
            ├── sidebar-activity.ts # Workspace activity dot mapping for the sidebar
            ├── diagnostics-panel.tsx # Diagnostics view (Pi binary, providers, permissions, log)
            ├── file-tree.tsx      # File tree + search + preview
            ├── webview-tag.tsx    # Typed `<webview>` tag shared by the file preview and the Browser pane
            ├── browser-pane.tsx   # Browser view of the chat side slot: address bar, history, zoom, element picker
            ├── diff-viewer.tsx    # Git diff viewer: session filter, discard, open file
            ├── terminal.tsx       # ANSI terminal, resizable
            ├── terminal-clipboard.ts # Ctrl+C / Ctrl+V copy and paste rules per OS
            ├── context-menu.tsx   # Right-click context menu, themed confirm dialog
            ├── error-boundary.tsx # Renderer error boundary
            ├── app-crash-screen.tsx # Root boundary fallback: Reload and Copy details
            ├── extension-ui-dialog.tsx # Extension UI protocol + AppConfirmDialog
            ├── chat-search.tsx    # Ctrl/Cmd+F find in conversation
            ├── chat-panel-widths.ts # Width math for the chat side panel
            ├── command-results.tsx # Grouped command rows (palette + inline slash popup)
            ├── composer-permission-menu.tsx # Permission-mode picker on the composer
            ├── line-numbered-code.tsx # Line-numbered highlighted code rows
            ├── resize-handle.tsx  # Drag handle reporting deltas along one axis
            ├── session-runtime-indicator.tsx # Per-session engine/status indicator
            ├── session-row-markers.tsx # Session row pin icon and unread dot
            ├── session-name-input.tsx # Inline session name field shared by the sidebar row and the session tab
            ├── theme-editor.tsx   # Custom theme editor
            ├── theme-editor-helpers.ts # Pure theme-editor helpers
            ├── theme-gallery.tsx  # Theme gallery browser
            ├── thinking-level-selector.tsx # Thinking level picker
            ├── tool-call-icon.ts  # Icon per tool-call operation
            ├── workflow-navigator.tsx # Workflow runs navigator
            ├── repo-bar.tsx       # Linked task repositories under the tab bar; selecting one switches the panels to it
            ├── linked-task-dialog.tsx # Start or edit a linked task across a repo set's repositories
            ├── ship-all-dialog.tsx # Ship all: one commit message and pull request text for every changed repository
            ├── split-panes.tsx    # Chat columns beside the main chat, one session each (the Quick Chat view in pane mode)
            └── workspace-tabs.tsx # Project tabs (drag to reorder) and the project's session tabs
resources/
├── pi-desktop-permissions.ts     # Pi extension that enforces permission modes and rules
├── pi-desktop-repo-set.ts        # Pi extension that tells the agent the repositories of a linked task
├── pi-desktop-next-steps.ts      # Pi extension: the suggest_next_steps tool and the rule for when to call it
├── next-steps.ts                 # Next-steps tool contract and step parsing (both call forms), shared by the extension, main, and renderer
├── system-prompt.ts              # Append to the system prompt in the shape each engine uses
├── repo-set-map.ts               # Linked task repo map; the target paths of a tool call, expanded the way Pi does
├── path-within.ts                # Path containment and real-path resolution, shared by the extensions and main
├── permission-rules.ts           # Rules engine shared by the extension and the main process
├── permission-prompt-text.ts     # Approval prompt text read from the language files
└── locales/                      # Interface language files
```

## Features

### Engines (Pi and OMP)

- The app runs either the standard `pi` CLI or the compatible `omp` binary from oh-my-pi. Settings > Agent Configuration picks one (auto-detect, a detected install, or a custom executable); `pi-binary-resolution.ts` finds and identifies installs.
- The two engines keep separate session stores: Pi under `~/.pi/agent/sessions`, OMP under `~/.omp/agent/sessions`. OMP ignores `--session-dir` for new sessions, so no shared store is forced; the session index reads both roots.
- Each session list row carries the engine that owns it (`SessionListItem.engine`, set from the store it was found in). Opening, forking, or resuming a session starts the engine that wrote it, not the configured default (`engineForBoundSession` in `pi-paths.ts` is the single rule).
- Tool names differ per engine (Pi ships `find`/`ls`, OMP ships `glob`), so Plan/Read-only mode derives its tool list from the session's engine, never from the configured one.
- Every surface that names the running agent (status bar, empty chat, permission prompts, Diagnostics, session tags) reads `shared/agent-engine-label.ts`; the permission extension gets the label through `PI_DESKTOP_AGENT_LABEL`. Session rows show the Pi/OMP tag only when both engines appear in one list.
- OMP specifics: protocol-v2 chunked frames are decoded with the limits the engine advertises in its ready frame. OMP starts subagents in a new process group, so shutdown walks the descendant tree before it sends signals. OMP's plugin verbs back the package actions. OMP reports a manual compaction as `manual_compaction_start`/`manual_compaction_end`; `PiRpcManager` renames them to Pi's `compaction_start`/`compaction_end` (reason `manual`) as they arrive (`omp-events.ts`), so the chat notices, timeline and compact buttons handle one shape.
- OMP RPC gaps the GUI bridges: OMP has no `fork`/`clone`/`get_fork_messages`/`get_commands`. Fork maps to OMP's `branch` (same entryId argument), fork candidates are read from the session file (`omp-fork-points.ts`), the Clone action is hidden under OMP, and the command catalog uses `get_available_commands` (`skills-mcp-handlers.ts`). OMP reports its own commands with source `builtin`; a GUI action of the same name replaces it, and the rest are sent as typed text, which OMP runs. A session OMP loads from disk leaves stopped answers out of `get_messages`; they are read back from the file (`omp-stopped-answers.ts`).
- OMP names the session directory of a project under the home or temporary directory `-<relative path>` / `-tmp-<relative path>` (`ompSessionDirName`). Resume Last Session reads only the selected engine's store. Session tabs are live runtimes and are not restored after a restart: only the resume target starts.
- Per-engine config files: Pi keeps `~/.pi/agent/models.json` (JSON); OMP 18 keeps `~/.omp/agent/models.yml` (YAML). `models-file.ts` resolves and (de)serializes both, and keeps reading a not-yet-migrated OMP `models.json`. OMP's installed-package list comes from `omp plugin list --json` (`omp-plugin-list.ts`), not from a settings.json `packages` array. `omp plugin upgrade` covers marketplace plugins only, so an npm plugin updates by reinstalling from its dist-tag with its feature selection and disabled state carried over (`package-updates.ts`). Per-engine IPC decisions read `ipc/active-engine.ts`, so the active session's engine wins over the configured default.
- Session names: Pi appends `session_info` records; OMP rewrites a fixed first-line `{"type":"title"}` slot. `session-name.ts`/`session-metadata.ts` read both (session_info outranks the title slot).
- Skills are listed per engine (`skills-discovery.ts`): Pi scans `~/.pi/agent/skills`, `~/.agents/skills` and project `.pi/skills`/`.agents/skills` recursively; OMP scans `.omp`, `.claude` and `.agents` roots one level deep. Skills only the other engine can load are never shown. When the engine is running, plugin-shipped skills from its command catalog are merged in (`rpc:`-prefixed pseudo-paths render from the description).
- `~/.pi/.env` (`pi-dotenv.ts`) adds its variables to every Pi or OMP process, the council's Pi run, commit message suggestions, package CLI runs, and the terminal, and Diagnostics uses it for the provider key check. A variable already in the app's environment wins.
- OMP profiles: OMP runs under the profile its arguments name (`--profile <name>` or `--profile=<name>`, the last one before `--`), else the one its environment names (`OMP_PROFILE`, else the legacy `PI_PROFILE`, also read from `~/.pi/.env`; empty or `default` is the default profile), and a named profile moves OMP's whole tree to `~/.omp/profiles/<name>`. Agent processes inherit the app's environment and get the "default args" setting, so every OMP file the app reads follows the same profile: the session store, `models.yml`, `mcp.json`, global skills and the plugin store (`omp-paths.ts`; name rule in `shared/omp-profile.ts`, mirroring OMP's). A `--profile` in the default args is also set as `OMP_PROFILE` for every OMP child that does not get those arguments (`buildPiRunEnv`: CLI commands, commit messages, council runs). A name OMP would refuse falls back to the default profile's files and is logged at startup and on save. `OMP_CODING_AGENT_DIR` still relocates only the default profile's session store.

### Workspace management

- Multiple workspaces (project directories). No workspace is created automatically: a fresh install opens to Home, and opening a folder or resuming a session creates and activates one
- Each workspace owns a file service; every live session in that project owns an independent Pi process bound to the workspace cwd and its own `--session` file
- Session navigation is immediate; Pi startup and history loading continue in the background
- Workspace switcher in the sidebar
- Project tabs keep creation order until the user drags one to a new place; the custom order is saved (`utils/tab-navigation.ts`), and the project-tab shortcuts follow it
- Closing a project tab asks: **Remove** (drop the project from the sidebar and stop its Pi processes; a worktree tab also removes its clean worktree) or **Keep in sidebar** (close only the tab; the project stays in the sidebar, dimmed, and its Pi processes keep running). The project on screen always has a tab: closing the active one first switches to the neighbouring tab, the last visible tab has no close button, and activating a project from anywhere (sidebar, palette, session, notification) shows its tab again. Closed tabs are saved and stay closed after a restart (`closeProjectTab` in `store.ts`)
- Switching to a session from a different project creates that project's workspace if needed
- **Drag and drop a folder** onto the window to open it as a project (create the workspace if needed, switch, show Chat); this is the same path as File > Open Project
- Mission Control summarizes all live session runtimes and workflow runs across projects; New Task sends a prompt to a dedicated background runtime

### Session management

- Sessions are organized by working directory (Pi native) and decoded correctly on every platform, including Windows drive-letter paths
- One independent Pi runtime per live session, including several sessions that share one project directory
- Switching sessions never sends a destructive `switch_session` to the previous process; the previous turn continues in the background
- Session tabs and sidebar rows show working, approval, completed, and failed indicators
- Sessions grouped by project in the session panel
- **Session tags**: type `#tag-name` in chat to tag the current session. Tags are saved to `<GUI data dir>/session-tags.json`, shown in the session list, and filterable
- Session names come from each session's `session_info` record (Pi) or first-line `title` slot (OMP). The fallback title is a distinguishable local timestamp, not a shared id prefix
- Inline rename of the active session from its sidebar row or its session tab (double-click, or right-click > Rename…) through the `set_session_name` RPC. The store applies a confirmed name itself, since OMP sends no `session_info_changed` (Pi does, and auto-title extensions use it). Main keeps the name on the runtime snapshot (`SessionRuntimeInfo.sessionName`), so the tab of a session not yet in the session list (no messages) keeps showing it after a switch
- Delete asks in an in-app themed dialog, not the native OS dialog
- Branch/fork tree, clone, and cross-session lineage in the Timeline; one-click context compaction (status bar and status popover)
- An answer the user stopped keeps a "Stopped" mark (`shared/stopped-answer.ts`)
- **Pinned and unread**: right-click > Pin keeps a session at the top of its folder group in the sidebar and the Sessions view, first pinned on top; archive unpins, delete drops the pin. A session gets a dot when a turn in it ends (completed, failed or stopped) while it is not on screen, which means shown in the main view of the focused main window. The renderer reports the shown session (`session:set-visible`), main knows focus and keeps the state (`session-unread.ts`); viewing the session clears the dot. In-app only, no OS badge
- **Import chats** (Settings): Claude Code and Codex chats become real, resumable Pi or OMP sessions in the chat's own project folder. Imports read the source files only, write session v3 files to the chosen engine's store, drop thinking, and mark imported answers with the import provider so the engine treats them as another model's history

### Chat

- Streaming responses with live updates
- Message editing (edit and resend)
- Conversation branching
- Per-message copy and export (Markdown file)
- File attachments, picked (several at once), pasted, or dropped anywhere on the chat pane (`shared/attachment-rules.ts`, `utils/attachment-batch.ts`): text is inlined into the prompt; images are sent as Pi image blocks. A dropped folder still opens as a workspace
- **Unsent composer drafts** (`utils/ssh-chat-draft.ts`): durable in renderer `localStorage` for local and SSH chats alike, in the main chat, split panes and Quick Chat. A saved session keys by host + project + session file (the pre-existing SSH key, unchanged); an unsaved session or new task keys by host + project + surface (`main`/`quick`/`split:<slot>`) until its session file exists, then the draft migrates and the unsaved copy retires. Only text and file references are stored — never image bytes or inlined file bodies. Recovery only fills the composer (never replays); an accepted send or a session/workspace deletion clears the draft, a refused send keeps it; a send that fails without an answer leaves the `send-unconfirmed` mark until the draft is sent or emptied. Storage failures keep the live in-window draft and surface `chat.draftRecoveryFailed`; draft text never reaches the logs
- Markdown rendering with syntax highlighting; bundled Inter/JetBrains Mono variable fonts and OpenMoji color emoji, so rendering does not depend on system fonts
- Fenced SVG documents render as a sandboxed `data:` image with a source/render toggle (no scripts, no external loads)
- File names mentioned in chat text become links that open a code/image preview pane
- Tool-call results are collapsible (first line as header, expand for the rest); edit/write results fold into the call badge with an inline diff; each message shows its model
- `#tag` extraction from messages

### Model and thinking

- Model picker on the composer, with tokenized search ("sonnet 4" matches `claude-sonnet-4`), arrow-key navigation, and recently used models first (`utils/model-recency.ts`)
- `Mod+Shift+M` (configurable) opens the picker; `Ctrl+P` in the composer cycles models
- Thinking level selector: the efforts the model advertises, or off/minimal/low/medium/high/xhigh/max when it advertises none (`utils/thinking-levels.ts`)
- Context usage and cost in the status bar

### Command palette / quick switcher

- Open with `Ctrl/Cmd+K` (configurable; works with Pi stopped), or type `/` at the start of the composer for the inline command popup
- One searchable list: commands plus Workspaces, Sessions, and Files sections; a leading `/` narrows it to commands only
- Results grouped by source: Skills, Prompts, Commands (Pi built-ins), Extensions
- Skills, prompts, and extensions insert their token (`/skill:name`, `/template`, `/cmd`) for Pi to expand. Built-ins (`/compact`, `/reload`, `/model`, `/clone`, `/new`, `/task`, `/resume`, `/fork`, `/settings`) run the GUI action directly; `/clone` is offered under Pi only (`useCommandCatalog` in `hooks.ts`)
- Workspace, session, and file picks go through the store's guarded actions, so the streaming and dirty-editor confirmations still apply

### Keyboard shortcuts

- Settings > Keyboard shortcuts records a new combination per action or disables it. `src/shared/keyboard-shortcuts.ts` holds the actions, the defaults, matching, and the conflict checks; `utils/app-shortcuts.ts` dispatches them
- Bindings are stored with `Mod` (Cmd on macOS, Ctrl elsewhere). A binding needs Cmd or Ctrl plus a letter, digit, punctuation key, Space, or F1 to F12. Keys the system takes first (Cmd+Space opens Spotlight on macOS, Ctrl+Space switches the input method on some desktops) are not reserved: the system may never deliver them
- Default bindings: diff `Mod+G`, terminal `Ctrl+Backquote`, settings `Mod+Comma`, command palette `Mod+K`, model selector `Mod+Shift+M`, note picker `Ctrl+Shift+P`, Review / Commit and push `Mod+Shift+H`, sidebar `Mod+B`, file tree `Mod+Shift+E`, Review panel `Mod+Shift+U`, new session `Mod+N`, previous/next project `Mod+Shift+BracketLeft`/`Mod+Shift+BracketRight`, previous/next open session `Mod+BracketLeft`/`Mod+BracketRight`, push to talk `Mod+Shift+T`; the system-wide dictation key is off by default
- Voice keys: hold push to talk to record into the composer and let go to stop (silence does not end it while held; losing window focus does). The system-wide dictation key works while other apps are in front: the main process binds it with Electron `globalShortcut` (`global-dictation-shortcut.ts`), which reports presses only, so each press starts or stops dictation like a mic click. It is bound at startup and on Save; a key another app holds is logged to the app log. On Linux Wayland the desktop's global-shortcuts portal must accept the bind
- Native menu and editing shortcuts are reserved and cannot be assigned (`RESERVED_SHORTCUTS`), for example `Mod+Shift+N` (New Workspace), `Mod+O` (Open Project), `Mod+F`, and `Ctrl+P`. A duplicate or reserved binding blocks dispatch until it is fixed
- Inside the code editor and the terminal, their own keys come first: a key the editor's keymap handles (indent, find next, fold) and a plain Ctrl key the terminal sends to the shell (Ctrl+K, Ctrl+B, Ctrl+[) run no app shortcut. Other chords still do, and the terminal toggle always works (`utils/app-shortcuts.ts`)
- Fixed keys outside the configurable set: `Enter` sends, `Shift+Enter` adds a line, `Esc` stops the running turn, `Up`/`Down` recall prompts, `Ctrl/Cmd+F` finds in the conversation, `Ctrl/Cmd+Shift+F` searches workspace files

### Chat tool rail and side panels

- The right-edge tool rail (`chat-tool-rail.tsx`) toggles the Review panel, file tree, diff viewer, Subagents panel, Browser view, and terminal. It has no workflow button
- The Review panel (`review-rail.tsx`) shows the permission mode, pending approvals, changed files, and session status. It is hidden by default
- Click a workspace file link (chat or file tree) to open it in a side pane: code (CodeMirror), image, PDF, or HTML. HTML runs in a sandboxed `<webview>` (no Node access, isolated partition, `file://` source only). HTML preview runs scripts and network only when the workspace is trusted; an untrusted workspace gets a static preview with a "Trust workspace" banner. A PDF preview gets plugins and scripts only when its URL loads a .pdf file, and for an untrusted workspace its partition loads only PDF files and the built-in viewer's own files (`preview-guest.ts`)
- The Browser view (rail button) shows any http or https page, one per workspace, and remembers the last page per workspace. Pick highlights an element and adds a text block (page, selector, text, HTML) and a screenshot to the composer; nothing is sent until the user presses Send. A pop-up loads in the pane only right after a click; downloads are refused. Fixed keys while the page has focus: Mod+R, Mod+L, Mod+= / Mod+- / Mod+0, Esc ends picking

### Split panes

- Up to three more chats sit beside the main chat, one session each (`components/split-panes.tsx`). While panes are open, every chat column (main and panes) starts with a bar holding its session name; a pane's bar also has Show in main view and Close. A pane's session tab carries the split icon, and a click on it goes to the pane. A new-task pane looks like the main chat's empty session (prompt, example prompts, composer, project and session pickers). Open one from the split button next to New session (a new task), or with Open beside on a session tab or a session row (sidebar, Sessions view) of an open project
- Each pane is the Quick Chat view in pane mode on its own slot (`shared/split-pane.ts`): main runs one bound-chat host per slot (`createBoundChatHandlers` in `ipc/quick-chat-handlers.ts`), so a pane streams, takes prompts and stops only its own session. The main window's store still follows only the active session
- A pane owns its session's approvals while main shows another session; the router keys owners per view (`SecondaryView` in `pi-event-router.ts`), so only the view that shows a dialog can answer it. A focused Quick Chat popup comes first, then main, then panes ahead of the popup
- Escape stops only the chat that holds focus: a pane root carries `data-chat-scope="pane"`, and focus outside every pane belongs to the main chat (`useChatKeyboard`)
- Dragging the bar between two columns moves width between those two only (each column keeps at least 320 px); widths are shares of the row in the store (`mainSplitWeight`, `SplitPaneEntry.weight`) and reset when the last pane closes
- Panes are not saved: closing one (or reloading the window) releases its session, and a session the pane only looked at closes. Pane channels are relayed in SSH windows like the main window's

### Workflow runs

- `workflow-monitor.ts` reads runs of the pi-dynamic-workflows extension from `~/.pi/workflows`
- Workflow runs open from the sidebar (Workflows for the project, All Workflows for every project), the status bar, and the session context menu (Workflow Runs). Project and session scope open a floating panel; All Workflows fills the main pane
- Abort and Resume follow the extension's own state matrix (`shared/workflow-control.ts`)

### Issue-to-PR conveyor

- Task Launcher accepts an issue description or URL, optionally creates or reuses a local Git worktree, and sends the task to a dedicated Pi runtime. PR URLs are resolved with `gh pr view`; unrelated or ambiguous worktrees are never guessed.
- The diff viewer's Git bar has Commit, Commit + Push, Push, and PR (Open PR #N when the branch has an open pull request). Mutating Git operations never happen implicitly.
- The diff viewer can filter to the files the session's edit/write calls touched (`utils/session-diff.ts`), discard shown unstaged changes, and open a file in the editor.
- **Suggest message** in the Commit dialog runs only on click. It sends the selected changes to a one-shot run of the session's engine and model with tools off (`commit-message-generator.ts`); results are cached per workspace and diff (`commit-message-service.ts`).
- Untracked files reach a commit only when the user checks them in the Commit dialog (listed unchecked; ignored files and directories are refused). An upstream whose remote-tracking branch is missing counts as not published, so Push publishes it with `--set-upstream`.
- The status-bar branch menu (`project-branch-selector.tsx`) switches only a clean worktree, and its New branch… item creates a branch from HEAD (`git switch --create`), which is allowed with uncommitted changes because they move with it.
- PR creation uses GitHub CLI when available, targets the configured `upstream` remote when present, and opens the returned PR URL. An open pull request of the branch (`gh pr list`, cached for a minute with the status poll) turns the button into Open PR #N.

### Workspace activity and desktop notifications

- Main derives per-workspace activity (working / needs approval / completed / failed) from every session runtime's Pi events. The renderer's stream state follows only the active runtime, so this ships as its own map (`workspace-activity.ts`, broadcast on `event:workspace-activity`)
- A separate session-runtime snapshot stream exposes each live session's process status, PID, activity, and active binding for per-session indicators
- The sidebar shows per-workspace dots (pulsing while working; success/error until the workspace is next viewed) next to the held-prompt badges
- OS notifications (toggle in Settings > Behavior, on by default) fire when a turn finishes, fails, or waits for approval outside the focused view; clicking one focuses the window and switches to that workspace through the renderer's guarded switch

### Diagnostics

- Sidebar > Diagnostics: Pi binary resolution (path, source, node binary, PATH), `pi --version`, git version (or not found), per-workspace path/trust/process status, provider key classification from the engine's models file (never evaluates secrets), permission mode and rule counts, storage paths, and recent warnings/errors from the app log
- App log: `app-log.jsonl` in the GUI data dir (ring-buffered in memory, size-capped rotation), so packaged-build errors survive for the Diagnostics view
- Export logs: one JSON file with the report, `app-log.jsonl` and `app-log.jsonl.1`, secrets redacted (also in the copied report)
- Renderer errors (root boundary, window errors, rejections) go to the app log under `renderer`, rate limited; a crashed main window reloads once, then asks Reload/Quit

### File and project

- File tree with git status badges (M/A/D/R/U). A folder is listed when it is opened (`files.listDir`), never the whole tree up front; refreshes re-list only the root and open folders, one load at a time
- The disk watcher runs only while a files or diff panel is on screen. Windows and macOS use one native recursive `fs.watch` (no scan, no handle per entry); Linux uses one `fs.watch` per folder, none per file, down to 5 folder levels
- File search by name and content
- Git branch indicator and branch menu in the status bar
- Git diff viewer (working and staged)

### Code editor

- CodeMirror 6 editor for opening and editing project files
- Theme-aware syntax highlighting through a custom `HighlightStyle` (in `code-editor-highlight.ts`) whose token colors are CSS variables. The theme resolver (`shared/theme/resolve.ts`) emits each theme's `--cm-*` palette from the theme file's `syntax` block (or `syntax-defaults.ts`), so the editor restyles on a theme switch without editor logic.
- Git change markers in the gutter (`code-editor-git.ts`)
- 15+ languages: JS/TS/JSX/TSX, JSON, Markdown, HTML, CSS/SCSS/Less, Python, Rust, Go, Java, PHP, XML/SVG, SQL, YAML, C/C++/C#
- Save/Revert/Close controls with dirty-state tracking and 2s "saved" feedback
- Debounced onChange (150ms) and race-safe file switching
- Saves are validated in the main process with `path.relative()` to enforce workspace boundaries

### Terminal

- Real PTY through `node-pty` in the main process, `@xterm/xterm` in the renderer
- Full ANSI/VT100 support, including 256-color and true-color
- Runs the user's shell directly, independent of the Pi process
- One PTY per workspace (`workspace-terminals.ts`); hiding the panel keeps the shell running
- The panel resizes by dragging its top edge (`shared/terminal-height.ts` sets the bounds) and can be maximized
- PTY managed by `terminal-service.ts`; IPC channels relay input/output/resize
- "Open in editor" with a terminal editor (nvim, vim, hx) starts it directly in the workspace's second PTY slot (`shared/terminal-slot.ts`), shown in an Editor tab; nothing is typed into the shell, and the tab closes when the editor exits

### Home / activity dashboard

- **Open to Home Screen on Launch** (Settings > Behavior, on by default): when on, the app starts on the full Home launcher (stats, changed files, recent workspaces/sessions, Open Folder / New Session / New Task). When off, it starts in Chat; an empty session shows a **center prompt** with a **project picker** under the composer (sidebar and status bar stay)
- Suggested prompt chips on an empty chat **fill the composer** (ready for Enter); they do not send a turn
- Recent sidebar groups sessions by project folder (platform-aware path equality)
- A compact live **subagent strip** sits on the composer while subagents run
- Range-selectable (7d to 1y) stats: sessions, messages, tokens, active days, current/longest streak, peak hour, favorite model, per-model input/output token usage
- Persisted per-day aggregate store (`activity-stats.ts`) survives session deletion (captured before the file is removed); it stores only aggregate numbers, never prompt or response text
- A baseline scan runs on launch (non-blocking), so stats are accurate even if Home is never opened that run
- Resuming the last session or switching workspace loads the full chat history

### Packages and skills

- Browse installed packages: Pi from `settings.json` `packages[]`; OMP from `omp plugin list --json`
- Package catalog from pi.dev, fetched once and filtered locally per keystroke; concurrent paged crawl with a shared in-flight promise, prefetched at launch so the tab opens at once
- Install/remove/update packages through `pi install`/`pi remove`/`pi update`; under OMP the remove and update verbs map to `omp plugin uninstall`/`omp plugin upgrade` (`run-pi-cli.ts`). Package actions run the active session's engine CLI
- Skills list with source (project/global/package/cli); see Engines for the per-engine roots
- Extension commands display

### System status popover

Click the status icon in the sidebar header to see:
- Agent status, PID, model, provider, thinking level, session
- Context usage with a progress bar
- Message count, tokens, and cost, with a compact button
- Under OMP, Usage Limits: everything `omp usage --json` reports, grouped by provider like `omp usage`: OMP's notes, each signed-in account's limit windows (used %, reset countdown) or "No limits reported", saved resets, accounts without usage data, disabled logins that need a new sign-in, and cross-account capacity when a provider has several accounts. Main runs the CLI (`ipc/omp-usage-handlers.ts`) one run at a time: opening the popover reads OMP's cache, and Refresh runs `omp usage invalidate` first. It answers null under Pi, which hides the section
- Workspace info
- Extensions, skills, MCP servers, prompt templates, and skill commands

### Settings

- Agent Configuration: engine (auto-detect / Pi / OMP) and executable path; Smol, Slow and Advisor models (and thinking level) for every new OMP session (`ompModelRoles`), saved at once. Next to an unset role it shows what OMP's own `config.yml` assigns; the desktop never writes that file. A project's choice in the Subagents panel wins; both reach OMP as one `--config` overlay under `<GUI data dir>/agent-roles/launch/`
- Theme: Dark, Light, System, Nord, Gruvbox, Breeze Dark, Breeze Light, Breeze Claudius (Breeze Dark base with a deep chat surface, contributed by @sumit-m). It applies immediately. **The default is `system`**, which maps light mode to `light` and dark mode to `dark`; Breeze Claudius is opt-in only
- UI font (a font list; empty uses the bundled defaults) and independent UI / Terminal / Code Editor font size sliders
- Chat width: Normal (readable middle column) or Full width (messages and composer fill the chat area)
- Show thinking blocks, auto-scroll
- Run on startup, Minimize to tray on close (Windows/Linux), Resume last session, desktop notifications
- Keyboard shortcuts (see Keyboard shortcuts above)
- Custom theme editor: create, edit, import/export, install from URL, browse the community gallery (theme files live in the GUI data dir `themes/`)
- Voice dictation: where speech becomes text (`voiceTranscriber`, `local` by default, or `server`). Local: speech model, precision, and device; models download into `<GUI data dir>/speech-models/`. Server: `voiceServer` (`baseUrl`, `model`, `language`, `prompt`; empty language and prompt are not sent). The main process makes the call, since the renderer CSP allows no network: each segment the dictation hook cuts goes as 16 kHz mono 16-bit WAV in a multipart `POST {baseUrl}/audio/transcriptions`, one at a time, with `VOICE_SERVER_TIMEOUT_MS`, and the answer is `{ text }`. An optional API key goes in `<GUI data dir>/voice-server-api-key` and is sent as a Bearer token; it is read again on each request, so another program may write it (and `settings.json`) while the app runs
- TypeSafe Jev: API key and Jev skill install
- Every field live-previews before Save through a unified settings draft (`store.ts` `settingsDraft`); the draft survives view switches; Save persists it, and Reset restores `DEFAULT_SETTINGS`
- Permission rules: user-defined allow/deny rules (a glob per Pi tool) on top of the permission modes. Deny beats allow, and allow beats the mode default; deny applies in every mode. Global rules live in `<GUI data dir>/permission-rules.json`. A workspace `.pi-desktop/permission-rules.json` depends on workspace trust: when the workspace is trusted, it replaces the global rules; when it is untrusted (the default), only its deny rules apply, on top of the global rules, and its allow rules are ignored (a repo can tighten, never grant). Opening a workspace whose rules file has allow rules shows a trust prompt; the editor's Global tab notes the override, and the This workspace tab has a Trust/Revoke control. Settings > Behavior edits BOTH scopes through Global | This workspace tabs: create, edit, and remove workspace rules (in-app danger confirmation), Copy from global (seeds an unsaved draft from the current global list), and per-scope JSON import/export. Hand edits to either file on disk are supported: switching scope tabs re-reads that file when the scope has no unsaved draft. Engine: `resources/permission-rules.ts`, shared by the Pi extension (jiti relative import, mtime-cached live re-read) and the main process. The permissions extension always loads alongside Pi when it is present on disk, whatever the mode and whether or not rules exist, so a rules file created mid-session is enforced at once.
  - Trust posture: a workspace's `.pi-desktop/permission-rules.json` is repo content, so its allow rules take effect only after the user explicitly trusts the workspace (saved in `trusted-workspaces.json`; shown as a trust prompt on open and a control in Settings). Until then, the repo can only add deny rules; it cannot suppress ask-mode prompts. Rule globs match raw tool input strings only (no path canonicalization, no command parsing), so rules guard against accidents and are not a security sandbox.
- Custom models and providers editor: edits the active engine's models file, `~/.pi/agent/models.json` (Pi) or `~/.omp/agent/models.yml` (OMP; a not-yet-migrated `models.json` is kept until OMP migrates it). Main reports the resolved file, so the editor labels always match. Save writes the file the editor read, and the editor reloads when the engine in use changes while it has no unsaved edits; changes apply on engine restart
- All settings are saved to `<GUI data dir>/settings.json`; defaults come from the single shared `src/shared/default-settings.ts` (used to seed the file AND for the renderer's initial/Reset values)
- Language (`language`, default `system`; resolved by `src/shared/i18n/resolve.ts` against `app.getPreferredSystemLanguages()`; applies on Save; `PI_DESKTOP_PSEUDO_LANGUAGE=1` offers the `en-XA` test language)

### Context menu

Right-click for:
- Copy, Cut, Paste, Select All, Copy All Visible Text
- Messages: Copy Message, Copy Selection, Add Message (or Selection) to Notes
- Code blocks: Copy Code Block, Search Selection
- Links: Open Link, Copy Link
- File names in chat text: Open in Editor, Open with System App, Show in Folder, Copy Path (relative to the project root, shown only for a file inside the project), Copy Absolute Path. An absolute path outside the project gets Copy Absolute Path only and does not open in the preview
- Session rows: Open Session, Workflow Runs, Pin/Unpin, Archive/Unarchive, Rename…, Delete…
- Session tabs: Rename… (active tab only), Close session tab
- Terminal: Copy, Paste, Select All, Clear

## IPC architecture

All communication between the renderer and main goes through a typed preload bridge:

```
Renderer → preload (contextBridge) → IPC → main handlers → Pi RPC / File system
```

- `IPC_CHANNELS` in `src/shared/ipc-contracts.ts` lists every channel; all handlers validate their payloads
- Pi events go from main to the renderer through `webContents.send`
- Extension UI protocol supported (select, confirm, input, editor dialogs)
- Extension statuses (`setStatus`) are kept per session runtime in main (`WorkspaceManager`, `shared/extension-status.ts`) and ride the runtime snapshot as `extensionStatuses`, so a session shows its own, including those set while it ran in the background. A stop, failure or fresh start of the process drops them. The status bar shows the active session's, ordered by key like Pi's footer, as plain text; pi-subagents' keys go to the composer's subagent strip instead (`utils/extension-status-line.ts`)

## Data storage

The GUI data dir is `<appData>/pi-desktop` (on Linux, `~/.config/pi-desktop`). `PI_DESKTOP_USER_DATA_DIR` overrides it. Without the override, startup migrates files still in the legacy `~/.pi-desktop-gui` directory (`migrateLegacyGuiData` in `app-data-paths.ts`).

One Pi Desktop runs per data dir. A launch without `PI_DESKTOP_USER_DATA_DIR`, or with it set to the canonical dir, shares one single-instance lock, so a second launch focuses the first window. A launch with a data dir of its own takes that dir's lock: launches on different data dirs run side by side (for example one per account, started by a launcher), and two launches on the same data dir still fold into one. Electron keys the lock on `userData` when it is requested, so `index.ts` applies a data dir of its own before the lock and the canonical dir after it (`usesOwnInstanceLock` in `app-data-paths.ts`). The rule reads only how the app was launched, never a stored setting, so a running copy and a new launch always agree on the lock. Only a launch on the canonical dir owns "Run on startup": the login item cannot carry `PI_DESKTOP_USER_DATA_DIR` on every platform, so a launch with a data dir of its own leaves the entry alone and Settings shows the toggle off and disabled (`runOnStartupAvailable` in `startup-launch.ts`).

Instances on different data dirs can read one session store, and two agents on one session file split the conversation. So while a runtime runs an agent on a session file, `WorkspaceManager` holds a claim on it in `<canonical data dir>/session-claims/` (`session-claims.ts`): before a start that resumes a known file, and when the engine reports a new file (new session, `--continue`, fork, switch). Another instance does not start an agent on a claimed file; its start ends with the error "This session is open in another Pi Desktop window" and no process. The one exception is "Resume last session", which names no file the user chose: when the latest session is claimed (two windows resuming on launch), the window starts a new session instead. Both resume paths follow this rule: the renderer's resume target claims the latest session as it picks it (`reserveSessionForResume`, given back after 30 s when no start takes it over), so of two windows launched together the first gets it and the other gets no file and starts a new session; a `--continue` start in `WorkspaceManager` that resolves to a claimed file restarts as a new session. A claim is released when the runtime's process has exited (and no other runtime here maps the file), and holds only while its owner's pid is alive and the owner refreshes it (every 20 s, stale after 60 s), so a crash never locks a session for good. Inside one instance the session-to-runtime index already enforces the same rule.

| Path | Purpose |
|------|---------|
| `<GUI data dir>/workspaces.json` | Workspace list and active workspace |
| `<GUI data dir>/settings.json` | App settings |
| `<GUI data dir>/session-tags.json` | Session tags |
| `<GUI data dir>/trusted-workspaces.json` | Workspaces the user has trusted (enables their allow rules + interactive HTML preview) |
| `<GUI data dir>/activity-stats.json` | Persisted per-day activity stats (aggregates only, survives session deletion) |
| `<GUI data dir>/app-log.jsonl` | Main-process app log (warnings/errors for the Diagnostics view) |
| `<GUI data dir>/notes.json` | Reusable prompts/notes |
| `<GUI data dir>/archived-sessions.json` | Archived sessions |
| `<GUI data dir>/pinned-sessions.json` | Pinned sessions |
| `<GUI data dir>/unread-sessions.json` | Sessions with unseen finished turns |
| `<GUI data dir>/chat-imports.json` | Chats imported from Claude Code and Codex, per engine (duplicate check) |
| `<GUI data dir>/session-auto-tags.json` | Machine-derived session tags |
| `<GUI data dir>/permission-rules.json` | Global permission rules |
| `<canonical data dir>/session-claims/` | One claim file per session an instance runs an agent on (shared by every instance, whatever its data dir) |
| `<GUI data dir>/agent-roles/` | Per-project OMP role overrides (`<hash>.yml`) and the merged overlay passed to OMP (`launch/<hash>.yml`) |
| `<GUI data dir>/repo-sets.json` | Saved repo sets for linked tasks |
| `<GUI data dir>/repo-maps/` | One repo map per running linked task, read by the agent extensions |
| `<GUI data dir>/themes/` | User theme files |
| `<GUI data dir>/typesafe-api-key` | TypeSafe API key (owner-only file) |
| `<GUI data dir>/speech-models/` | Downloaded voice dictation models |
| `<GUI data dir>/voice-server-api-key` | API key of the voice transcription server (owner-only file) |
| `<workspace>/.pi-desktop/permission-rules.json` | Workspace permission rules |
| `~/.pi/agent/sessions/` | Pi session files (organized by cwd) |
| `~/.omp/agent/sessions/` | OMP session files (same layout; OMP writes here regardless of flags) |
| `~/.omp/profiles/<name>/` | The same OMP tree for the named profile in `OMP_PROFILE` (`agent/sessions/`, `agent/models.yml`, `agent/mcp.json`, `agent/skills/`, `plugins/`) |
| `~/.pi/agent/settings.json` | Pi global settings (installed `packages[]`) |
| `.pi/settings.json` | Pi project settings |
| `~/.pi/agent/models.json` | Pi custom models/providers |
| `~/.pi/.env` | Environment variables for agent processes and the terminal |
| `~/.omp/agent/models.yml` | OMP custom models/providers (OMP has no settings.json; its settings live in `config.yml`, which the GUI does not read) |
| `~/.omp/plugins/` | OMP plugin store (listed through `omp plugin list --json`) |
| `~/.omp/agent/mcp.json` | OMP MCP servers (read for the status popover) |
| `~/.agents/skills/` | Shared skills root; the TypeSafe Jev skill installs here |
| `~/.pi/workflows/` | Workflow runs and projects (Mission Control, workflow views) |
| `pi-desktop.boot-theme` (renderer `localStorage`) | Last-applied theme colors, painted before the first frame to avoid a flash of the default theme |
| `pi-desktop.boot-language` (renderer `localStorage`) | Last-resolved interface language, shown before Settings loads for the same reason |
| `pi-desktop.project-tab-order` (renderer `localStorage`) | Project tab order the user set by dragging tabs |
| `pi-desktop.hidden-project-tabs` (renderer `localStorage`) | Projects whose tab was closed with Keep in sidebar |
| `pi-desktop.model-recency` (renderer `localStorage`) | Last time each model was picked, for model picker order |

Optional window hints for a host that starts several instances (`window-hints.ts`): `PI_DESKTOP_WINDOW_TITLE` appends a label to the window title and the tray tooltip. Hints must behave the same on every platform and session, so there is no per-instance taskbar identity (Windows-only) and no frameless or host-positioned window (Wayland cannot position windows, and Linux has no skip-taskbar).

## Distribution

Pi Desktop ships as pre-built binaries only, never through npm. Agents must not run `npm publish`. The `bin/pi-desktop.js` entry and `install.sh` are launch/install helpers, not an npm package surface.

| Platform | Format | Notes |
|----------|--------|-------|
| Linux | AppImage | Primary supported target |
| Windows | Installer (`-setup.exe`) + portable `.exe` | Community-tested |
| macOS | `.dmg` + `.zip` (arm64) | Built with `package:mac`; not signed or notarized |

`electron-builder` builds the artifacts, named `Pi-Desktop-{version}-{os}-{arch}.{ext}` (the Windows installer adds `-setup`).

GitHub Actions (`.github/workflows/build.yml`) builds each OS on its own runner. A manual workflow run builds all three and uploads the installers as artifacts, with no release. Pushing a `v*` tag builds all three and publishes a GitHub prerelease. Local cross-builds from Linux require Wine (Windows portable only); a local macOS build requires a Mac.

## Development

```bash
npm install --ignore-scripts=false  # Install dependencies (runs the postinstall native rebuild)
npm run dev           # Build and launch (reliable)
npm run dev:hot       # Dev mode with hot reload (may have race condition)
npm run build         # Build only
npm run preview       # Launch built app
npm run typecheck     # TypeScript project check
npm run lint          # ESLint, semantic colors, i18n checks
npm run package       # Create installer
```

## Pi integration

The agent runs in RPC mode as a subprocess; one `PiRpcManager` is kept for each live session runtime. The binary is `pi` or `omp`, depending on the session's engine (see Engines above):

```
pi --mode rpc [--no-session] [--provider <name>] [--model <id>] [--thinking <level>] [--fork <session-file> | --session <session-file> | --continue] [--tools <list>] [-e <pi-desktop-permissions.ts>] [-e <pi-desktop-next-steps.ts>] [-e <pi-desktop-repo-set.ts>]
```

- `buildPiArgs` in `pi-rpc-manager.ts` builds the argv. `--thinking` carries the default thinking level for a new session only. `--continue` resumes the latest session when Resume Last Session is on
- `--tools` is added in Plan / Read-only mode with the engine's read-only tools. `-e` loads the bundled permissions extension whenever it exists on disk (`ipc/pi-start-options.ts`)
- The extension reads its settings from `PI_DESKTOP_*` environment variables (mode, agent label, language, rules path, workspace trust)
- While Suggest Next Steps is on, `-e` also loads `pi-desktop-next-steps.ts`, and Plan / Read-only mode adds `suggest_next_steps` to `--tools`. The agent may end a turn with up to three steps; the chat hides the call and shows the steps as buttons that fill the composer. With its `tools.xdev` setting on, OMP sends the call as a `write` to `xd://suggest_next_steps`: the chat reads that form too, and the permission and linked-task checks treat it as no file write (`resources/next-steps.ts`)
- A linked task's runtime also loads `pi-desktop-repo-set.ts` and gets `PI_DESKTOP_REPO_MAP_PATH`, its repo map under `<GUI data dir>/repo-maps/` (`WorkspaceManager.startSessionRuntime`)
- No `--session-dir` is added; each engine uses its own default store. A caller-supplied `--session-dir` in extra args still wins

Communication is JSONL over stdin/stdout:
- Commands go to stdin (one JSON object per line)
- Events stream from stdout (one JSON object per line)
- Requests and responses are correlated by the `id` field
- Extension UI protocol for interactive dialogs

## Versioning

Versions follow semantic versioning with prerelease tags. The current version is in `package.json`.
- `0.x.y-alpha`: alpha (current). Expect breakage in any release.
- `0.x.y-beta`: beta. Feature-complete for the release scope; bugs expected.
- `0.x.y`: stable release on the 0.x track.
- `0.x.0`: feature additions.
- `x.0.0`: stable major release.

## Final delivery checklist

Before delivering a change:

1. Read the relevant existing code first
2. Reuse existing patterns and utilities
3. Implement the full solution (no placeholders or partial work)
4. Add or update tests (`npx tsx --test`)
5. Remove dead code
6. Ensure consistency (naming, API shape, structure)
7. Run `npm run typecheck`, `npm run lint`, and `npm run build`
8. Update `MEMORY.md` when the work introduces decisions or known issues worth recording (it is a long-lived log, not a per-change requirement)
