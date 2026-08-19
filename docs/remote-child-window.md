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
│ s steers the running child · i interrupt · D stop · o cwd · y copy path             │
├─────────────────────────────────────────────────────────────────────────────────────┤
│ j/k select · Enter edit · u/d scroll · i interrupt · D stop · / search · q close    │
└─────────────────────────────────────────────────────────────────────────────────────┘
```

## Dual-Mode Focus & Keybinding System

### 1. Roster Mode (Fleet & Lineage Navigation)
- `j` / `k` or `↑` / `↓`: Move cursor across agent rows in the left pane.
- `t`: Toggle between flat list and hierarchy tree view.
- `f`: Cycle discovery scope (`session` → `project` → `machine`).
- `z`: Cycle hub panel size presets (`50`, `60`, `80`, `100`).
- `J` / `K`: Single line transcript scroll up / down.
- `u` / `d`: Half-page transcript scroll up / down (`u` for up, `d` for down).
- `g` / `G`: Scroll to top / tail of the conversation.
- `x`: Toggle tool call result / diff expansion.
- `i`: Interrupt the active child process.
- `D`: Stop the active child process with confirmation.
- `/`: Open roster search filter (`n`/`N` for matches).
- `Enter` or `s`: Switch focus to **Editor Mode**.
- `q` or `Esc`: Close `/hub` overlay.

### 2. Editor Mode (Native Prompting & Steering)
- **Pre-Filtering:** Input flows through `handleEditingInput`'s carry buffer and discard budget to reassemble escape sequences before forwarding.
- **Focus Management:** Hub sets `editor.focused = true` on entry and `false` on exit.
- **Editing:** Native cursor navigation, multiline wrapping, backspace, delete, undo. Autocomplete is disabled; `getSelectListTheme()` satisfies theme options.
- **Submission Interception:**
  - `Enter` is handled by the hub directly (no `onSubmit` wiring).
  - Empty or whitespace text on `Enter` exits Editor Mode.
  - Length capped at `COMPOSER_MAX_CHARS` (8,000 chars); overflows are refused with draft preserved.
  - Hub calls `trySend(targetRow, editor.getText())`.
  - On acceptance (`true`), calls `editor.addToHistory(text)` and `editor.setText("")`.
  - On refusal (`false`), draft is preserved intact.
- **Focus Exit:**
  - `Esc` or `Ctrl+C`: Unfocus back to **Roster Mode** (preserving unsubmitted draft).
  - Native prompt history browsing with `↑`/`↓`.

## Vertical Layout & Budgeting Arithmetic

1. **Total Height:** `height`
2. **Fixed Rows (3 rows):** Header (1), Action/Notice (1), Keybinding Footer (1).
3. **Pane Body Height:** `bodyHeight = height - 3`.
4. **Left Pane:** Emits exactly `bodyHeight` lines.
5. **Right Pane:**
   - Header & Reason: `headerLines = 1 + (reason ? 1 : 0)`
   - Scoped TUI Wrapper: Provides budgeted `terminal.rows` and `terminal.columns` to `Editor`.
   - Editor Block: 3 rows (single-line draft: 1 content + 2 borders) up to 7 rows (multiline: 5 content + 2 borders).
   - Live Output Rail: `liveRailLines.length` (when following live tool execution).
   - Scroll Indicator: `chatScroll > 0 ? 1 : 0`
   - Chat Viewport: `viewHeight = Math.max(1, bodyHeight - headerLines - editorBlockHeight - liveRailLines.length - scrollIndicator)`.
   - Right pane padded to `bodyHeight` lines.
6. **Composed Rows:** Joined with `│`, strictly matching `height` rows.

## Safety & Invariants

1. **Host Safety:** Foreign component execution and JSON parsing run in protected blocks; no uncaught exceptions.
2. **Width & Height Budgets:** Every row in both columns is bounded by column width and truncated.
3. **Read-Only Boundary:** The hub never mutates `session.jsonl` or `status.json`.
4. **Honest Delivery:** Notices are bound to `conversationKey(row)` and state whether the message was delivered, queued, parked, view-only, or failed.
