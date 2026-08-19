# IV-0002 — Native Remote Child Window in Agent Hub

**Status:** experimental / in review  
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
  - In-flight live output tailing when a tool execution is actively running.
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
│ j/k select · Enter edit · U/D scroll · i interrupt · D stop · / search · q close    │
└─────────────────────────────────────────────────────────────────────────────────────┘
```

## Dual-Mode Focus & Navigation Model

To ensure fluid interaction without modal confusion, the overlay operates in two distinct focus states:

### 1. Roster Mode (Navigation & Fleet Management)
- **Selection:** `j`/`k` or `↑`/`↓` move the selected agent row in the left pane.
- **View Modes:** `t` toggles flat roster vs hierarchy tree; `f` cycles scope (`session` → `project` → `machine`); `z` cycles panel size.
- **Transcript Scrolling:**
  - `J` / `K`: Line-by-line scrolling of the conversation transcript.
  - `U` / `D`: Half-page / page scrolling of the conversation transcript (`U` for scroll up, `D` for scroll down).
  - `g` / `G`: Jump to top / tail of the conversation.
- **Tool Expansion:** `x` toggles expansion of tool results and diffs.
- **Lifecycle Actions:** `i` interrupts the active run; `D` stops the run.
- **Search:** `/` opens the roster filter input.
- **Focus Transition:** `Enter`, `s`, or typing printable characters switches focus to **Editor Mode**.
- **Dismiss:** `q` or `Esc` closes the hub.

### 2. Editor Mode (Prompting & Steering)
- **Keystroke Handling:** Keystrokes are directed to the native `Editor` instance.
- **Editing Capabilities:** Full cursor movement (arrows, home/end, word-jumping), multiline wrapping, backspace, forward delete, and undo.
- **Submission (`Enter`):**
  - Evaluates target: operational child if on a workflow shell, or the selected row directly.
  - Validates steerability: sends `steer` if live, `resume` if completed/stalled.
  - Dispatches action through `SubagentsRpc` or `writeControlRequest` fallback.
  - Clears the editor text on successful dispatch and displays a conversation-bound feedback notice.
- **Focus Exit:**
  - `Esc` or `Ctrl+C`: Returns focus to **Roster Mode** while preserving any unsubmitted draft text.
  - `↑` on the first visual line of an empty editor: Returns focus to **Roster Mode**.

## Component Specifications

### 1. Embedded Prompt Editor
- Built using `@earendil-works/pi-tui/Editor`.
- Rendered with exact width budgeting: `editor.render(chatWidth - 2)`.
- Enforces max height (e.g. 3–5 lines) so the conversation viewport retains the majority of the vertical budget.
- Header border annotates the target:
  - `Steer → <agent>` (accent color) when active and steerable.
  - `Resume → <agent>` (accent color) when completed or resumable.
  - `[▹ <operational-agent>]` when cursor is on a workflow shell.
  - `Parked: Answer in conversation` when child is waiting on supervisor reply.
  - `View-only (launched by other session)` when control is unavailable.

### 2. Conversation Body & Session View
- Continues using `SessionTail` in `src/session-view.ts` for incremental, bounded JSONL tailing.
- Renders entries with Pi's standard components:
  - `AssistantMessageComponent` (prose, thinking blocks, usage).
  - `ToolExecutionComponent` (tool calls, diffs, collapsible results).
  - `UserMessageComponent` (prompts and steering messages).
  - `BashExecutionComponent` (command executions and outputs).
- Bounded viewport with `buildChatWindow` walks newest entries first to prevent unbounded memory usage on 10MB+ session files.

### 3. Live Output Rail
- For active runs with an in-flight tool call, displays the latest sanitized lines from `output-<step>.log` directly above the prompt editor.
- Gives instant visual feedback before the model turn finishes and writes to the session file.

## Invariants & Safety Rules

1. **Host Safety:** Foreign components render behind error boundaries; no uncaught exceptions can escape to destroy the host Pi process.
2. **Width Discipline:** Strict column width budgeting (`listWidth` + `│` + `chatWidth` = `termWidth`); all lines pass through `truncateToWidth`.
3. **Read-Only Boundary:** The hub never writes to `session.jsonl` or `status.json`.
4. **Honest Delivery Feedback:** Action notices report verified delivery (accepted by RPC, written to inbox, parked, view-only, or failed) and remain bound to `conversationKey(row)`.

## Implementation Locations

| File | Planned Additions |
|---|---|
| `src/hub.ts` | Embedded `Editor` instance, dual-mode focus state machine, updated keybindings (`U`/`D` scroll, `Enter` focus), split layout integration |
| `src/session-view.ts` | Viewport calculation adjustments accounting for embedded editor height, tool expansion states |
| `src/rpc.ts` | Continued support for versioned steer/resume/interrupt/stop |
| `src/control-files.ts` | Continued fallback inbox support |
| `docs/remote-child-window.md` | Detailed architectural and component sketch |

## Evidence and Verification Plan

1. **Standalone Module Runner:** Verify that `AgentHubComponent` with embedded `Editor` initializes, renders, handles dual focus transitions, and compiles cleanly with `npm run typecheck`.
2. **Interactive TUI Smoke Test:** Verify split rendering, roster navigation (`j`/`k`, `t`, `f`), transcript scrolling (`J`/`K`, `U`/`D`), editor focus/unfocus (`Enter`, `Esc`), and prompt submission.
3. **Multi-Agent Fixture Suite:** Run test suite (`scripts/test-hierarchy.ts` + extended editor tests) verifying workflow shell child routing, token accounting, and notice binding.
4. **Adversarial Review Gauntlet:** 3-pass escalating adversarial review (`deepseek-v4-flash:max` → `gemini-3.7-flash:high` → `gpt-5.6-sol:high`) with live supervisor dialogue.
