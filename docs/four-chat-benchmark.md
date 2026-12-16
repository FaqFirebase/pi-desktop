# Four-chat renderer benchmark

With the project's locked dependencies and Electron binary installed, run `npm run bench:four-chat` from the repository root. To capture just the JSON, use `npm run --silent bench:four-chat > result.json`. No provider, model, network or workspace is needed: the probe loads a local production-mode renderer bundle in an isolated Electron profile with no preload and HTTP(S) blocked.

Workload v1 mounts the main chat, three real split panes and the session tab row at 1600×900 CSS pixels. Each pane has 12 fixed turns (user, tool call, tool result, Markdown answer with fenced code). Before every action each of the four mock runtimes delivers one text delta through the normal renderer event path. This locks the amount of work per action rather than varying token counts with machine speed.

The harness rotates through all four panes. It clicks the session tab for a split pane or focuses the main composer directly (the already-active main tab does not change focus), then inserts one character via Chromium's editing command. It verifies focus, text insertion, and rendering of the final delta in every pane. Timings run from immediately before the action to a zero-delay task posted by the next animation frame: a renderer responsiveness proxy, **not** hardware key-to-display latency. Eight warm-up rounds are discarded; each metric reports count, nearest-rank p50/p95 and maximum in milliseconds over 48 rounds (12 per pane).

For comparisons use the same machine, power mode, display refresh rate and Electron version; keep other workloads idle. Repeat at least three times per revision and compare run medians, keeping the JSON with the revision. Do not compare different workload versions or treat one run as a pass/fail threshold.
