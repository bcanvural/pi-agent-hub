# IV-0002 — Native Remote Child Window in Agent Hub

**Status:** experimental / approved design  
**Review status:** design: 3 rounds accepted (Pass 1 `deepseek-v4-flash:max`, Pass 2 `gemini-3.7-flash:high`, Pass 3 `gpt-5.6-sol:high`; all approved); Pass 4 `claude-fable-5:max` amendments applied (degradation ladder, TUI-wrapper `requestRender`, lock target `writeSteerRequestFile`, paste-terminator framing, fidelity ceiling)  
**Root:** this document  
**Scope:** side-by-side native Pi conversation and embedded prompt editor within `pi-agent-hub`

## Intent

Give the `pi-agent-hub` user a focused, native Pi conversation and prompt editor experience for the selected child session in the right pane, while maintaining the live agent roster and hierarchy tree on the left pane. The child remains an independent Pi process and retains sole ownership of its session file, editor, event loop, and writes.

This initiative follows the workspace doctrine in [DC-0001](DC-0001-agentic-workspace.md) and builds upon the conversation identity and lineage graph established in [IV-0001](IV-0001-agent-hub-hierarchy.md). (The former standalone sketch `remote-child-window.md` has been absorbed into this document.)

## Desired user outcome

Inside the `/hub` overlay, the user observes a unified two-pane workspace:

- **Left Pane (Fleet Overview & Hierarchy):**
  - Roster / Tree view of all runs with live status glyphs, elapsed durations, tokens/spend, and lineage connectors.
  - Interactive navigation (`j`/`k`, `t` tree toggle, `f` scope filter, `/` search).
- **Right Pane (Native Pi Conversation & Embedded Prompt Input):**
  - Conversation body rendered through Pi's native components (`AssistantMessageComponent`, `ToolExecutionComponent`, `UserMessageComponent`, `BashExecutionComponent`), preserving Markdown styling, code blocks, diffs, and thinking blocks.
  - Windowed viewport with fast incremental updates from `SessionTail`.
  - In-flight live output tailing when following an active run.
  - **Embedded Native Prompt Editor:** A native-styled input box (`@earendil-works/pi-tui/Editor`) directly below the conversation, complete with border styling, cursor marker, multiline support, target indicator (`Steer → <agent>`, `Resume → <agent>`, `[▹ child]`, `Parked`), and honest delivery feedback.
  - Seamless dual-mode focus: browse agents on the left, type prompts on the right.

## Experimental & Ownership Boundaries

The child process retains exclusive ownership of:

- the real `session.jsonl` transcript and write locks;
- model turns, tool executions, and subagent forks;
- child editor, extension runtime, and local event loop;
- lifecycle transitions and exit codes.

The hub is strictly a remote viewer and controller. It reads session, status, and output artifacts, renders a projection with Pi's own components, and sends control requests across the established RPC bridge or fallback inboxes. It **never writes** to the child's `session.jsonl` or `status.json` and **never takes over** the child's terminal.

## Architecture & Layout

```text
┌───────────────────────────────────── Agent Hub ─────────────────────────────────────┐
│ 2 live · 1 waiting · $0.12 total                                   t tree · f scope │
├──────────────────────────────┬──────────────────────────────────────────────────────┤
│ ▸ ◉ code-reviewer      45s   │ code-reviewer · live · gpt-5.6-sol · $0.04 · 3e8264da│
│   #1 · thinking · 3 tools    ├──────────────────────────────────────────────────────┤
│   ◉ test-writer        12s   │ User: Please review src/hub.ts                       │
│   #0 · running · 1 req       │                                                      │
│   ◯ planner            2m    │ Assistant: I inspected the file and found 2 issues.  │
│   #0 · complete · $0.02      │ ┌─ Read src/hub.ts ────────────────────────────────┐ │
│                              │ └─ 1,420 lines read ───────────────────────────────┘ │
│                              │                                                      │
│                              │ [Live Output Rail: running npm run typecheck...]     │
│                              ├──────────────────────────────────────────────────────┤
│                              │ Steer → code-reviewer (Enter sends, Esc to roster)   │
│                              │ ──────────────────────────────────────────────────── │
│                              │ Can you check if the error boundary handles ENOENT?█ │
│                              │ ──────────────────────────────────────────────────── │
├──────────────────────────────┴──────────────────────────────────────────────────────┤
│ s steers the running child · i interrupt · D stop · o cwd · y copy path             │
├─────────────────────────────────────────────────────────────────────────────────────┤
│ j/k select · Enter edit · u/d scroll · i interrupt · D stop · / search · q close    │
└─────────────────────────────────────────────────────────────────────────────────────┘
```

## State Machine & Mode Transition Matrix

The overlay operates in four distinct, mutually exclusive modes:

| Mode | Visual Focus & Target | Input Routing | Mode Exit / Transitions |
|---|---|---|---|
| **`nav` (Roster Mode)** | Left Pane Roster / Hierarchy Tree cursor (`▸`) | Roster navigation keys (`j`/`k`, `t`, `f`, `z`, `x`, `i`, `D`, `o`, `y`, `r`, `n`/`N`); chat scrolling (`J`/`K`, `u`/`d`, `g`/`G`) | `Enter` or `s` enters `compose`; `/` enters `search`; `D` enters `confirmStop`; `q`/`Esc` closes overlay (`this.done()`). |
| **`confirmStop` (Stop Confirmation)** | Bottom hint bar: `D confirm stop · any other key cancels` | `D` confirms the stop action; any other key cancels | Returns to `nav` either way. |
| **`search` (Filter Mode)** | Bottom Notice Bar: `find › [query]▌` | Direct single-line filter input (`searchInput`) | `\r`/`\n` executes filter and returns to `nav`; `\x1b`/`\x03` cancels search and returns to `nav`. |
| **`compose` (Editor Mode)** | Right Pane Embedded `Editor` (`editor.focused = true`, dynamic `borderAccent`) | Raw reassembled sequences to `editor.handleInput(data)` (arrows, multiline Shift+Enter, kill-ring, paste) | `\x1b`/`\x03` unfocuses (`editor.focused = false`) to `nav` (draft kept); `\r`/`\n` validates and submits prompt. |

### `nav` Keybinding Legend

- `j`/`k` (or `↑`/`↓`) move the roster cursor; `t` toggles flat list ↔ hierarchy tree; `f` cycles discovery scope (`session` → `project` → `machine`); `z` cycles panel size presets (50/60/80/100).
- `J`/`K` scroll the transcript one line; `u`/`d` half-page; `g`/`G` jump to oldest / newest.
- `x` toggles tool result / diff expansion; `o` opens the child's cwd; `y` copies the session path; `r` rescans.
- `i` interrupts the active child; `D` stops it (via `confirmStop`); `/` opens roster search, `n`/`N` walk matches.
- `Enter` or `s` enters `compose`; `q`/`Esc` closes the overlay.

## Input Pipeline, Safety & Pre-Filtering

1. **Bare Escape & Interrupt Interception:**
   - In Editor Mode, bare `\x1b` or `\x03` (Ctrl+C) is intercepted immediately before forwarding to unfocus the Editor and return to Roster Mode, preserving any drafted text.
2. **Submission Interception & Bounded Paste Expansion:**
   - Plain `\r` or `\n` without modifiers is intercepted by the Hub directly (`Editor.onSubmit` is intentionally not wired).
   - Bracketed paste payloads are strictly capped at `MAX_PASTE_BYTES = 64 * 1024` (64KB) in `handleEditingInput` pre-filtering; oversized pastes are truncated with a notice before reaching Editor storage. **Truncation must still forward the paste terminator (`\x1b[201~`)**: a swallowed terminator leaves the Editor's `isInPaste` flag set and every subsequent keystroke is eaten as paste content. Paste framing across split read chunks is a new state in the `handleEditingInput` state machine — extended per that function's recorded invariants, not added as another conditional.
   - The Hub reads `editor.getExpandedText()` to expand paste markers (`[paste #1 +24 lines]`) into the actual full prompt content.
   - If the expanded text is empty or whitespace-only, the Hub unfocuses to Roster Mode.
   - If the text exceeds `COMPOSER_MAX_CHARS` (8,000 chars), submission is refused with a notice and the draft is preserved.
   - The Hub calls the synchronous `trySend(targetRow, text)` gate.
   - **On Acceptance (`trySend === true`):** The Hub updates the conversation's bounded history (capped to 50 entries / 64KB), replaces the `Editor` instance with a fresh one rehydrated with bounded history (cleanly purging undo and paste buffers), deletes the conversation draft entry, unfocuses to Roster Mode, and displays the delivery notice.
   - **On Refusal (`trySend === false`):** The Editor buffer, cursor, and draft remain completely untouched and a descriptive notice is displayed.
3. **Split Escape Reassembly:**
   - Data flows through the Hub's `handleEditingInput` carry buffer (`EDIT_CARRY_MAX`) and discard budget (`EDIT_DISCARD_MAX`) to reassemble split read chunks.
   - Once reassembled, the raw key/sequence tokens (including arrow keys `\x1b[A`, Home/End, word motions `Alt+F`/`Alt+B`, kill-ring `Ctrl+K`/`Ctrl+Y`, undo `Ctrl+Z`, Shift+Enter `\x1b\r`, and bracketed paste `\x1b[200~...`) are forwarded directly to `editor.handleInput(token)`. `composerText()` is strictly bypassed in Editor Mode.
   - **Bypassing `composerText()` is safe** because `Editor.handlePaste` filters non-printables itself (only `\n` and codepoints ≥ 32 survive) and collapses large pastes to markers — no foreign control byte reaches Editor storage.
   - **Keys pi consumes above overlays never arrive and are outside the contract**: Tab (autocomplete stays disabled) and `Ctrl+U`/`Ctrl+D` (owned by pi's editor layer, see the nav-scroll comment in `hub.ts`). Shift+Enter as `\x1b\r` is terminal-dependent. The smoke test enumerates which editing keys actually reach the embedded editor.

## Conversation-Scoped Editor Instances & Draft Lifecycle

To guarantee complete isolation against cross-conversation steering and prevent unbounded memory growth:
1. **Unified Identity (`effectiveConversationKey`):**
   - On tree-mode workflow shells where `resolveTargetRow(row)` routes to an operational child (`meta.operationalRow`), `effectiveConversationKey(row)` returns `conversationKey(operationalRow)`. Otherwise it returns `conversationKey(row)`.
   - This key is used consistently across editor instances, drafts, notices, and history.
2. **Active Conversation Key Tracking:**
   - The Hub tracks `activeConversationKey: string | undefined`. Before `refreshRuns()` scans artifacts or re-maps keys to merge survivors, any in-progress editor text is saved. When rows merge, `activeConversationKey` translates through `hiddenToSurvivor`.
3. **Per-Conversation Editor Instances & Bounded LRU:**
   - The Hub caches `Editor` instances via `editors = new Map<string, Editor>()` and prompt history arrays via `histories = new Map<string, string[]>()` keyed by `effectiveConversationKey(row)`.
   - Each conversation's history is capped to 50 newest entries (max 64KB cumulative text).
   - The `editors` map is bounded by an LRU cap (max 50 instances). On `refreshRuns()`, instances whose conversations are no longer present in the scanned roster (and have no unsubmitted text) are pruned to allow full garbage collection.

## Truthful Target Indicator Vocabulary

In accordance with Invariant 6 (Honest labels), the Target Indicator header line above the Editor reflects verified liveness and routing:

- **`Parked: Answer in conversation`** when liveness is `parked`.
- **`Send → <agent> (state unknown · <quietLabel>)`** when liveness is `unknown`.
- **`Steer → <agent>`** (accent color) when confirmed `live`.
- **`Resume → <agent>`** (accent color) when completed, stopped, or stalled.
- **`View-only (launched by other session)`** when unowned.
- **`[▹ <operational-agent>]`** when the cursor is positioned on a workflow shell.

## Strict Fallback Inbox Lock Serialization

To eliminate the count-then-write TOCTOU between concurrent hub sessions in the fallback steer path (`src/control-files.ts`):
- **`writeSteerRequestFile` is the racy writer** — it counts `steer-requests/` and then writes into it. `writeControlRequest` (interrupt/stop) atomically overwrites a single fixed file and needs no lock.
- `writeSteerRequestFile` acquires an atomic lockfile (`control/.lock` created via `fs.openSync(lockPath, 'wx')` with stale-lock expiry recovery), counts the queue while holding it, and only if length < 20 tmp-writes and renames into the queue before releasing.
- The lock serializes hub writers only; upstream's consumer never takes it and never needs to — it only deletes.
- Residual, accepted: stale-lock takeover (two writers both judging a lock expired) can race once; the consequence is bounded to the cap briefly admitting one extra entry.

## Exact Vertical Budget & Layout Arithmetic

1. **Total Frame Height:** `height` (computed from size preset 50/60/80/100 and terminal rows).
2. **Fixed Frame Chrome (3 rows):** Header (1), Action/Notice footer (1), Keybinding hints footer (1).
3. **Pane Body Height:** `bodyHeight = height - 3 - hintsRow - statsRow - stripGap * 2`.
4. **Left Pane (Roster / Tree):** Emits exactly `bodyHeight` lines.
5. **Right Pane (Conversation & Editor):**
   - Header & Reason lines: `headerLines = 1 + (reason.length > 0 ? 1 : 0)`.
   - Target Indicator line: `indicatorRow` (1 row — `Steer → <agent>...` — or 0 when merged into the editor border by the ladder below).
   - Scoped TUI Wrapper: The Hub wraps the Editor with `{ terminal: { rows: 17, columns: chatWidth }, requestRender: () => hostTui.requestRender() }`. **`requestRender` is load-bearing**: `Editor` calls `this.tui.requestRender()` (7 sites in the pinned pi-tui, today all behind autocomplete/setter guards) and a missing method becomes a TypeError inside `handleInput` — an Invariant-1 host kill — the moment a pi-tui upgrade adds a call in an editing path. `rows: 17` is derived from pi-tui's pinned viewport formula (`Math.max(5, Math.floor(rows * 0.3)) === 5` content rows) and must be re-verified on any pi-tui upgrade; `columns` is inert (render width comes from `Editor.render(width)`).
   - Editor Block Height:
     - Single-line draft: 3 rows (1 content line + 2 borders).
     - Multiline draft: up to 7 rows (5 content lines + 2 borders).
   - Live Output Rail Height: `liveRailLines.length` (up to 6 lines when active tool is in-flight).
   - Scroll Indicator: `chatScroll > 0 ? 1 : 0`.
   - Chat Viewport Height: `viewHeight = Math.max(viewFloor, bodyHeight - headerLines - indicatorRow - editorBlockHeight - liveRailLines.length - scrollIndicator)`, where `viewFloor` is 2 when `bodyHeight >= 8`, 1 when `bodyHeight >= 6`, else 0.
   - Right pane lines are padded to exactly `bodyHeight` lines.
6. **Small Terminal Degradation Ladder (`bodyHeight < 12`):**
   - Live output rail is shed first or capped to 2 lines when `bodyHeight < 12`.
   - Target indicator merges into the editor top border label when `bodyHeight < 10` (`indicatorRow = 0`).
   - Error reason line (`why: ...`) is shed when `bodyHeight < 8`.
   - Chat viewport floor degrades 2 → 1 → 0 (`viewFloor` above); **the viewport yields before the editor does**.
   - **The editor block is never sliced to a cap.** Its height is what the draft demands (3–7 rows): pi-tui's scroll viewport has a hard floor of 5 content lines (`Math.max(5, …)`), so no shorter multiline editor can be requested from the component, and slicing rendered lines can cut the cursor row and its `CURSOR_MARKER`. When `headerLines + editorBlockHeight` alone exceeds `bodyHeight` (a 3+-visual-line draft on a very short pane), the editor's rendered lines are clipped **from the top** — keeping the bottom border and the append-position cursor line; a clipped-away marker leaves the hardware cursor unplaced for that frame, nothing worse.
   - Compose entry is refused — and a resize mid-compose falls back to `nav` with the draft preserved — when `bodyHeight < headerLines + 3` (even a single-line editor cannot fit); the notice names the remedy (`z` grows the panel).
   - Reachable proof case: the 50% preset on a 24-row terminal yields `bodyHeight = 5`, which fits header (1) + viewport (1) + single-line editor (3) exactly, and clips taller drafts from the top.
7. **Row Composition & Hardware Cursor (`CURSOR_MARKER`):**
   - Every row is composed as `truncateToWidth(leftLine, listWidth) + " │ " + truncateToWidth(rightLine, chatWidth)`.
   - `CURSOR_MARKER` (`\x1b_pi:c\x07`) emitted by `Editor.render()` is treated as zero-width by `visibleWidth` / `truncateToWidth` (both preserve escape sequences when slicing) and lands at column `listWidth + 3 + editorCol`; the host TUI extracts the marker from the final composited frame and places the terminal cursor and IME candidate window there. Opening the overlay unfocuses pi's main editor, so the embedded editor's marker is the only one in the frame. `Editor.render()` lines are never passed through `sanitizeLine` — safe because the Editor filters pasted non-printables at storage (see Input Pipeline), and required because `sanitizeLine` would strip the marker.

## Invariants & Safety Rules

1. **Host Safety:** Foreign components render behind error boundaries; all fire-and-forget async actions (`trySend`, `interruptRun`, `stopRun`, `refreshRpc`) wrap invocations in `try/catch` with notice feedback; no uncaught exceptions or unhandled rejections can escape to destroy the host Pi process.
2. **Width Discipline:** Strict column width budgeting (`listWidth` + `│` + `chatWidth` = `termWidth`); all lines pass through `truncateToWidth`.
3. **Read-Only Boundary:** The hub never writes to `session.jsonl` or `status.json`.
4. **Honest Delivery Feedback:** Action notices report verified delivery (accepted by RPC, written to inbox, parked, view-only, or failed) and remain bound to `effectiveConversationKey(row)`.

## Fidelity Ceiling — Native Frame, Not Native Cadence

This initiative makes the *surfaces* native — pi's own message components for the transcript, pi-tui's own `Editor` for input, hardware cursor and IME placement included. It cannot make the *cadence* native, and does not claim to:

- The session JSONL is the only complete record, and it carries **completed records only**. Assistant prose lands as one whole message when the turn finishes; a tool call appears with its assistant message, its result when the tool ends. There are no token deltas in the file to tail.
- The 500ms tail poll (`TAIL_POLL_MS`) makes arrival prompt — under a second after the record is written — but the reader sees turn-sized text pops separated by generation-length silences, not the token-by-token stream a native pi session renders.
- The in-flight signals that do exist — `status.json`'s `currentTool` and the live output rail — narrate *that* the child is working, not *what it is writing*.

True streaming would need one of: an upstream per-delta broadcast on the RPC bridge (a pi-subagents feature, gated on a `ready`-manifest capability like every other affordance), or the omp-fork session-focus machinery DESIGN.md already rules out. Until one exists, this window is a high-fidelity replay with a native editor — the right tool for supervising a fleet, not a substitute for sitting in the child's own session.

**The deltas already reach the parent process today** (verified against installed pi-subagents 0.46.0 + pi 0.84.1): children run `pi --mode json -p` (`runs/foreground/execution.ts:313`), and pi's JSON stdout protocol forwards **every** session event — including `message_update` carrying `text_delta` / `thinking_delta` / `toolcall_delta` — with cumulative snapshots stripped and backpressure handled (`modes/print-mode.js`, `modes/json-event.ts`). The parent parses each line (`execution.ts:834-844`) and then discards the deltas: only `message_end` / `tool_result_end` / `tool_execution_start|end` reach the filtered `_transcript.jsonl` (`shared/child-transcript.ts`). A raw verbatim tee to `<artifactsDir>/<runId>_<agent>_<index>.jsonl` exists (`execution.ts:473`) but is gated on an `artifactsDir` real async runs on this machine never get. The upstream ask is therefore small — rebroadcast already-parsed events, don't build a pipeline. Filed as [nicobailon/pi-subagents#1285](https://github.com/nicobailon/pi-subagents/issues/1285) (local record: [upstream-child-event-stream-ticket.md](upstream-child-event-stream-ticket.md); pi-core behavior re-verified on 0.84.2). Scope honesty: a broadcast reaches only runs whose owning extension shares this session's event bus — foreign-session runs stay record-cadence (already labelled view-only), and detached runners would need a file-relay follow-up.

## Implementation Locations

| File | Planned Additions |
|---|---|
| `src/hub.ts` | Scoped TUI wrapper (`rows: 17` + `requestRender` delegation), 4-mode state machine (`nav`/`search`/`compose`/`confirmStop`), per-conversation `Editor` LRU cache, `activeConversationKey` tracking, pre-filtered sequence reassembly with paste framing, 64KB paste capping (terminator always forwarded), dynamic `borderColor` focus styling, vertical degradation ladder with compose-refusal rung |
| `src/session-view.ts` | Chat window rendering matching dynamic `viewHeight` budgets |
| `src/rpc.ts` | Top-level `try/catch` error containment converting listener errors to `{ ok: false, error: ... }` |
| `src/control-files.ts` | Atomic lockfile serialization of `writeSteerRequestFile`'s count-then-write (20-entry fallback inbox queue) |
| `docs/upstream-child-event-stream-ticket.md` | Upstream feature request (filed as nicobailon/pi-subagents#1285): child-event broadcast for native streaming cadence |

## Evidence and Verification Plan

1. **Standalone Module Runner:** Verify that `AgentHubComponent` with embedded `Editor` initializes, renders, handles dual focus transitions, and compiles cleanly with `npm run typecheck`.
2. **Interactive TUI Smoke Test:** Verify split rendering, roster navigation (`j`/`k`, `t`, `f`), transcript scrolling (`J`/`K`, `u`/`d`), editor focus/unfocus (`Enter`, `Esc`), prompt submission, hardware-cursor placement, and small-terminal ladder behaviour (50% preset on 24 rows). Enumerate which editing keys survive pi's above-overlay interception (Tab and `Ctrl+U`/`Ctrl+D` are known-swallowed; Shift+Enter is terminal-dependent) and record the roster in this document.
3. **Multi-Agent Fixture Suite:** Run test suite (`scripts/test-hierarchy.ts` + extended editor tests) verifying workflow shell child routing, token accounting, and notice binding.
4. **Adversarial Review Gauntlet:** 3-pass escalating adversarial review (`deepseek-v4-flash:max` → `gemini-3.7-flash:high` → `gpt-5.6-sol:high`) with live supervisor dialogue.
