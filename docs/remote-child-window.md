# Remote Child-Session Window Design Sketch

**Status:** child design sketch for [IV-0002](IV-0002-remote-child-window.md); active approved design specification.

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

## State Machine & Keybinding System

### 1. `nav` Mode (Fleet & Lineage Navigation)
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
- `/`: Open roster search filter (`n`/`N` for match navigation).
- `Enter` or `s`: Switch focus to `compose` Mode.
- `q` or `Esc`: Close `/hub` overlay.

### 2. `compose` Mode (Native Prompting & Steering)
- **Pre-Filtering:** Input flows through `handleEditingInput`'s carry buffer and discard budget to reassemble escape sequences before forwarding. Bypasses `composerText()`.
- **Paste Capping:** Bracketed paste payloads are capped at `MAX_PASTE_BYTES = 64 * 1024` (64KB).
- **Focus Management:** Hub sets `editor.focused = true` on entry and `false` on exit, enabling dynamic `borderAccent` and hardware `CURSOR_MARKER` placement.
- **Editing:** Native cursor navigation, multiline wrapping (Shift+Enter), backspace, delete, undo, kill-ring (`Ctrl+K`/`Ctrl+Y`), word motions. Autocomplete is disabled; `getSelectListTheme()` satisfies theme options.
- **Submission Interception:**
  - `Enter` is handled by the hub directly (no `onSubmit` wiring).
  - Empty or whitespace text on `Enter` exits Editor Mode.
  - Text is extracted via `editor.getExpandedText()` to expand bracketed paste markers (`[paste #1 +24 lines]`).
  - Length capped at `COMPOSER_MAX_CHARS` (8,000 chars); overflows are refused with draft preserved.
  - Hub calls `trySend(targetRow, text)`.
  - On acceptance (`true`), appends to conversation's bounded history (50 entries / 64KB max), replaces `Editor` with a fresh rehydrated instance (purging undo/paste buffers), deletes conversation draft, and unfocuses to `nav`.
  - On refusal (`false`), draft is preserved intact.
- **Focus Exit:**
  - `Esc` or `Ctrl+C`: Unfocus back to `nav` Mode (preserving unsubmitted draft in per-conversation draft map).
  - Native prompt history browsing with `↑`/`↓`.

### 3. `search` Mode (Roster Filtering)
- Single-line search input in bottom notice bar.
- `\r`/`\n` executes filter; `\x1b`/`\x03` cancels search and restores roster.

## Conversation Isolation & Memory Lifecycle

1. **`effectiveConversationKey(row)`:** On tree workflow shells, resolves to operational child `meta.operationalRow` when present.
2. **`activeConversationKey`:** Tracked continuously so background `refreshRuns()` scans never wipe active draft text.
3. **Per-Conversation Editor Instances & LRU:** Caches `Editor` instances (`editors = new Map<string, Editor>()`) capped at 50 entries, pruned during `refreshRuns()` for vanished rows.
4. **Bounded Prompt History:** Up to 50 newest prompts per conversation (max 64KB cumulative text).
5. **Atomic Fallback Serialization:** Atomic `control/.lock` file created via `fs.openSync('wx')` with stale recovery serializes readdir count, tmp write, and rename.

## Layout & Budgeting Arithmetic

1. **Total Height:** `height`.
2. **Body Height:** `bodyHeight = height - 3 - hintsRow - statsRow - stripGap * 2`.
3. **Right Pane Partitioning:**
   - Header & Reason: `headerLines = 1 + (reason ? 1 : 0)`.
   - Target Indicator: 1 row (`Steer →`, `Resume →`, `Send → (unknown)`, `Parked`, `View-only`).
   - Scoped TUI Wrapper: `terminal.rows = 17`, bounding editor to 3–7 rows.
   - Editor Block: 3 rows (single-line draft) up to 7 rows (multiline draft).
   - Live Output Rail: `liveRailLines.length` (up to 6 lines).
   - Scroll Indicator: `chatScroll > 0 ? 1 : 0`.
   - Chat Viewport: `viewHeight = Math.max(1, bodyHeight - headerLines - 1 - editorBlockHeight - liveRailLines.length - scrollIndicator)`.
4. **Degradation Ladder (`bodyHeight < 12`):**
   - Live rail shed first when `bodyHeight < 12`.
   - Reason line shed when `bodyHeight < 8`.
   - Target indicator merges into editor top border when `bodyHeight < 10`.
   - Editor block capped at `Math.min(7, Math.max(3, Math.floor(bodyHeight * 0.4)))`.
   - Chat viewport floor `viewHeight >= 2`.
5. **Row Composition & Hardware Cursor:**
   - Composed with `truncateToWidth(left, listWidth) + " │ " + truncateToWidth(right, chatWidth)`.
   - `CURSOR_MARKER` is preserved un-sanitized, landing at `listWidth + 3 + editorCol`.
