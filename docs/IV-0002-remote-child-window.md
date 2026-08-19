# IV-0002 — Native Remote Child Window in Agent Hub

**Status:** experimental / in review  
**Review status:** design: Pass 1 accepted with nits (`opencode-go/deepseek-v4-flash:max`, run `b386c917`); Pass 2 & 3 pending  
**Root:** this document  
**Scope:** side-by-side native Pi conversation and embedded prompt editor within `pi-agent-hub`

## Intent

Give the `pi-agent-hub` user a focused, native Pi conversation and prompt editor experience for the selected child session in the right pane, while maintaining the live agent roster and hierarchy tree on the left pane. The child remains an independent Pi process and retains sole ownership of its session file, editor, event loop, and writes.

This initiative follows the workspace doctrine in [DC-0001](DC-0001-agentic-workspace.md) and builds upon the conversation identity and lineage graph established in [IV-0001](IV-0001-agent-hub-hierarchy.md). The detailed design sketch is [remote-child-window.md](remote-child-window.md).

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

## Dual-Mode Focus & Keybinding System

To ensure fluid interaction without modal collision, the overlay operates in two distinct focus states:

### 1. Roster Mode (Navigation & Fleet Management)
- **Selection:** `j`/`k` or `↑`/`↓` move the selected agent row in the left pane.
- **View Modes:** `t` toggles flat roster vs hierarchy tree; `f` cycles scope (`session` → `project` → `machine`); `z` cycles panel size presets (50, 60, 80, 100).
- **Transcript Scrolling:**
  - `J` / `K`: Line-by-line scrolling of the conversation transcript.
  - `u` / `d`: Half-page scrolling of the conversation transcript (`u` for scroll up, `d` for scroll down).
  - `g` / `G`: Jump to top / tail of the conversation.
- **Tool Expansion:** `x` toggles expansion of tool results and diffs.
- **Lifecycle Actions:** `i` interrupts the active run; `D` stops the run with confirmation.
- **Search:** `/` opens the roster filter input (`n`/`N` for match navigation).
- **Focus Transition:** `Enter` or `s` switches focus to **Editor Mode**.
- **Dismiss:** `q` or `Esc` closes the hub.

### 2. Editor Mode (Prompting & Steering)
- **Sequence Reassembly & Pre-Filtering:** Keystrokes pass through the hub's existing `handleEditingInput` carry buffer (`EDIT_CARRY_MAX`) and discard budget (`EDIT_DISCARD_MAX`) to ensure split escape sequences (e.g. `\x1b` then `[A`) are reassembled into complete tokens before reaching the Editor.
- **Focus Flag Management:** The hub sets `editor.focused = true` on mode entry (enabling hardware `CURSOR_MARKER` emission) and `editor.focused = false` on mode exit.
- **Editing Capabilities:** Full native cursor navigation (arrows, home/end, word-jumping), multiline wrapping, backspace, forward delete, and undo. Autocomplete is disabled without a provider; `getSelectListTheme()` satisfies theme requirements.
- **Prompt Submission & Interception Model:**
  - `Enter` is intercepted directly by the hub; `Editor.onSubmit` is intentionally not wired because the native component clears and trims buffers unconditionally before callbacks.
  - If text is empty or whitespace-only, `Enter` exits Editor Mode and returns to Roster Mode.
  - If text length exceeds `COMPOSER_MAX_CHARS` (8,000 characters), submission is refused with a notice and the draft is preserved.
  - The hub evaluates the synchronous `trySend(targetRow, editor.getText())` gate.
  - Only upon acceptance (`trySend` returns `true`), the hub calls `editor.addToHistory(text)`, clears the buffer via `editor.setText("")`, and displays the conversation-bound delivery notice.
  - If `trySend` returns `false` (action busy, view-only, or multi-lane workflow shell), the draft buffer and cursor remain completely intact and a descriptive refusal notice is displayed.
- **Focus Exit:**
  - `Esc` or `Ctrl+C`: Intercepted pre-forwarding to return focus to **Roster Mode** while preserving any unsubmitted draft text.
  - Prompt history is navigated natively inside the editor with `↑`/`↓` after text is added via `addToHistory`.

## Exact Vertical Budget & Layout Arithmetic

To maintain strict invariant 2 (exact frame heights with zero line wrapping or overflow):

1. **Total Frame Height:** `height`
2. **Fixed Frame Chrome (3 rows):**
   - Header row: 1 row
   - Action / Notice footer row: 1 row (renders conversation-bound delivery notices, action explain lines, or search input)
   - Keybinding hints footer row: 1 row
3. **Pane Body Height:** `bodyHeight = height - 3`
4. **Left Pane (Roster / Tree):** Emits exactly `bodyHeight` lines.
5. **Right Pane (Conversation & Editor):**
   - Header & reason lines: `headerLines = 1 + (reason.length > 0 ? 1 : 0)`
   - Scoped TUI Wrapper: The hub supplies a scoped TUI wrapper to the Editor (implementing `terminal.rows` and `terminal.columns` without TS parameter properties).
   - Editor Block Height:
     - Single-line draft: 3 rows (1 content line + 2 borders).
     - Multiline draft: up to 7 rows (5 content lines + 2 borders).
   - Live Output Rail Height: `liveRailLines.length` (when active tool is in-flight).
   - Scroll Indicator: `chatScroll > 0 ? 1 : 0`
   - Chat Viewport Height: `viewHeight = Math.max(1, bodyHeight - headerLines - editorBlockHeight - liveRailLines.length - scrollIndicator)`
   - Right pane lines are padded to exactly `bodyHeight` lines.
6. **Row Composition:** Every line is composed as `truncateToWidth(leftLine, listWidth) + " │ " + truncateToWidth(rightLine, chatWidth)` ensuring strictly `height` rows emitted.

## Invariants & Safety Rules

1. **Host Safety:** Foreign components render behind error boundaries; no uncaught exceptions can escape to destroy the host Pi process.
2. **Width Discipline:** Strict column width budgeting (`listWidth` + `│` + `chatWidth` = `termWidth`); all lines pass through `truncateToWidth`.
3. **Read-Only Boundary:** The hub never writes to `session.jsonl` or `status.json`.
4. **Honest Delivery Feedback:** Action notices report verified delivery (accepted by RPC, written to inbox, parked, view-only, or failed) and remain bound to `conversationKey(row)`.

## Implementation Locations

| File | Planned Additions |
|---|---|
| `src/hub.ts` | Embedded `Editor` instance with scoped TUI wrapper, dual-mode focus state machine, pre-filtered sequence reassembly, vertical layout arithmetic, updated keybinding hints |
| `src/session-view.ts` | Chat window rendering matching dynamic `viewHeight` budgets |
| `src/rpc.ts` | Continued support for versioned steer/resume/interrupt/stop |
| `src/control-files.ts` | Continued fallback inbox support |
| `docs/remote-child-window.md` | Detailed architectural and component sketch |

## Evidence and Verification Plan

1. **Standalone Module Runner:** Verify that `AgentHubComponent` with embedded `Editor` initializes, renders, handles dual focus transitions, and compiles cleanly with `npm run typecheck`.
2. **Interactive TUI Smoke Test:** Verify split rendering, roster navigation (`j`/`k`, `t`, `f`), transcript scrolling (`J`/`K`, `u`/`d`), editor focus/unfocus (`Enter`, `Esc`), and prompt submission.
3. **Multi-Agent Fixture Suite:** Run test suite (`scripts/test-hierarchy.ts` + extended editor tests) verifying workflow shell child routing, token accounting, and notice binding.
4. **Adversarial Review Gauntlet:** 3-pass escalating adversarial review (`deepseek-v4-flash:max` → `gemini-3.7-flash:high` → `gpt-5.6-sol:high`) with live supervisor dialogue.
