# Remote Child-Session Window Design Sketch

**Status:** child design sketch for [IV-0002](IV-0002-remote-child-window.md); active design specification.

## Summary

This design transforms the right-hand conversation pane of `pi-agent-hub` into an interactive, native Pi conversation and prompt editor workspace, while preserving the left-hand fleet roster and hierarchy tree view.

The child agent remains an independent, isolated Pi process. The hub acts as a high-fidelity remote viewer and controller: it tails the session JSONL, renders message components using Pi's official components, displays in-flight tool progress, and provides an embedded native prompt editor (`@earendil-works/pi-tui/Editor`) for steering and resuming the child.

## Two-Pane Layout Architecture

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

## Dual-Mode Focus & Keybinding System

### 1. Roster Mode (Fleet & Lineage Navigation)
- `j` / `k` or `↑` / `↓`: Move cursor across agent rows in the left pane.
- `t`: Toggle between flat list and hierarchy tree view.
- `f`: Cycle discovery scope (`session` → `project` → `machine`).
- `z`: Cycle hub panel size (`normal` → `wide` → `max` → `compact`).
- `J` / `K`: Single line transcript scroll up / down.
- `U` / `D`: Half-page transcript scroll up / down.
- `g` / `G`: Scroll to top / tail of the conversation.
- `x`: Toggle tool call result / diff expansion.
- `i`: Interrupt the active child process.
- `D`: Stop the active child process.
- `/`: Open roster search filter.
- `Enter` or `s` or typing text: Switch focus to **Editor Mode**.
- `q` or `Esc`: Close `/hub` overlay.

### 2. Editor Mode (Native Prompting & Steering)
- Keystrokes are directed into the `@earendil-works/pi-tui/Editor` component.
- Supports native multiline input, horizontal and vertical cursor navigation, word movement, backspace/delete, undo.
- `Enter`: Submit prompt:
  - If agent is live -> dispatches `steer` via RPC or fallback inbox.
  - If agent is completed/stalled -> dispatches `resume` via RPC or fallback inbox.
  - Clears editor input and displays conversation-bound delivery notice.
- `Esc` or `Ctrl+C`: Unfocus back to **Roster Mode** (preserving draft text).
- `↑` on the top line of an empty editor: Unfocus back to **Roster Mode**.

## Component Breakdown

### 1. Embedded Prompt Editor
- Embedded directly at the bottom of the right-hand column.
- Rendered with `editor.render(chatWidth - 2)`.
- Height dynamically budgeted (typically 3 to 5 lines).
- Prompt header border displays live operational target and steerability state:
  - `Steer → <agent>` (accent color) when active and steerable.
  - `Resume → <agent>` (accent color) when completed or resumable.
  - `[▹ <operational-agent>]` when cursor is on a workflow shell.
  - `Parked: Answer in conversation` when child is waiting on supervisor reply.
  - `View-only (launched by other session)` when control is unavailable.

### 2. Chat Transcript Body
- Driven by `SessionTail` in `src/session-view.ts`.
- Bounded windowing walks backwards from newest records up to available vertical height.
- Formatted with Pi's standard component renderers:
  - `AssistantMessageComponent`
  - `ToolExecutionComponent`
  - `UserMessageComponent`
  - `BashExecutionComponent`

### 3. Live Output Rail
- Tailed from `output-<step>.log` during active tool executions.
- Embedded between the transcript body and the prompt editor.
- Displays the latest sanitized lines of stdout/stderr before the tool completes.

## Safety & Invariants

1. **Host Safety:** Foreign component execution and JSON parsing run in protected blocks; no uncaught exceptions.
2. **Width & Height Budgets:** Every row in both columns is bounded by column width and truncated.
3. **Read-Only Boundary:** The hub never mutates `session.jsonl` or `status.json`.
4. **Honest Delivery:** Notices are bound to `conversationKey(row)` and state whether the message was delivered, queued, parked, view-only, or failed.
