# Working in pi-agent-hub

A [pi](https://github.com/earendil-works/pi) extension: `/hub` opens a floating
panel that lists the background agents [pi-subagents](https://github.com/nicobailon/pi-subagents)
runs, tails the selected child's **pi session file**, renders it through pi's
own message components, and talks back — steer, resume, interrupt, stop.

`DESIGN.md` is the source of truth for everything environmental: the run
topology, the RPC protocol, session-scoped ownership, revival runs, why session
files (not transcript artifacts) are the record. Those facts were established
by probing the installed extension live, not by reading its docs — re-verify
against the installed version before assuming they still hold, and update
DESIGN.md when they move.

## Commands

```
npm run typecheck        # tsc --noEmit — the only build gate; keep it clean
npm run test:session-view # the chat reader and its history paging, standalone
npm run fuzz:session-view # the same, driven by random key sequences (~1 min)
```

`test:session-view` builds synthetic sessions under a temp `TMPDIR`, which also
moves `asyncRunsRoot()` — the hub scans for runs there, so the suite never
reads a real session. `fuzz:session-view` drives the same component through
random key sequences against a concurrently-written file, asserting the pane's
invariants after every action and reporting which states it reached; it is not
part of the default gate because it takes about a minute. Seeds are explicit,
so a violation replays exactly. Everything else is verified by standalone
execution:

```
node --input-type=module -e "
const pi = await import('./node_modules/@earendil-works/pi-coding-agent/dist/index.js');
pi.initTheme('dark');                       // components throw without a theme
const { SessionTail } = await import('./src/session-view.ts');
..."
```

Every module must stay runnable this way — **no constructor parameter
properties** (`constructor(private x: T)`); `--experimental-strip-types`
refuses the syntax and every harness in this repo's history drives modules
standalone. For UI checks, drive a real pi in tmux (`pi install <repo> -l` in
a scratch dir, `/hub`, `tmux capture-pane`); the smoke pattern is in the git
history.

## Hard invariants (each earned by a shipped bug)

1. **Never crash the host.** This code runs inside the user's live pi session.
   A throw out of `render`/`handleInput`/timer callbacks — or an unhandled
   subprocess `'error'` event — reaches pi's `uncaughtException` handler,
   which calls `process.exit(1)` and destroys the user's session. Foreign
   components render behind a catch; every `spawn` gets an `'error'` listener.
2. **Width discipline is load-bearing.** pi throws on any rendered row wider
   than the terminal. Every composed row goes through `truncateToWidth`;
   slicing is code-point-aware (a lone surrogate renders one column wider than
   `visibleWidth` reports).
3. **Sanitize every foreign string at its render site.** Agent names, models,
   tool names, cwd, bridge reply text — all come from another extension's
   `status.json`, often from model-chosen names. A control byte there clears
   the user's screen. `sanitizeLine` (output-tail.ts) is the one treatment.
   **The conversation is foreign too**: a child's own prose, thinking, tool
   names and tool arguments reached the terminal untreated until it was
   measured, so `ESC[2J` in a message a child wrote wiped the reader's screen.
   Message bodies get the same treatment per LINE (`sanitizeMessageText`) —
   applied whole it strips the newlines that are the markdown. Tool *results*
   are left alone: pi's own component already neutralises them, verified
   collapsed, expanded, and for a tool with no registered renderer.
4. **Writes are confined to four surfaces**: RPC envelopes on pi's event bus,
   a run's own `control/` inbox (fallback only, atomic tmp+rename, upstream's
   20-entry queue bound honoured), user-invoked subprocesses, and the hub's
   own settings file (`~/.pi/agent/pi-agent-hub.json`, atomic tmp+rename).
   Session files and status.json are never written. v0 was fully read-only;
   keep the boundary explicit in any new write.
5. **Cost tracks the viewport, not the session.** Sessions reach 7MB+; render
   only the window (`buildChatWindow` walks newest-first and stops), cache per
   record, never cache a record whose tool calls lack results (it would freeze
   as permanently pending). Rebuilding everything blocked pi's event loop for
   1.2s per child message once. **History is a scroll-time transient**: pages
   load one per keypress, never from `render`, and are handed back the moment
   the reader reaches the tail. Holding them makes the pane a cache, a cache
   needs eviction, and eviction of the newest records is a live conversation
   that silently stops — measured on an attempt that did exactly that. What
   invalidates a cached record must be that record's own inputs; a global "the
   results changed" counter re-renders every resident record on every tool
   call, which is the cost the cache exists to avoid. **A reader's place is a
   record, never a line count**: a distance from the newest line is measured
   against a bottom the child moves, so every append walked a stopped reader
   one row further down their own conversation — `g` put the first record at
   the top and three appends left it at the fifteenth. The builder resolves
   that place in the coordinates it draws in and reports back the row it
   actually drew; resolving it anywhere else drifts by the pane's own
   furniture, every frame.
6. **Honest labels.** The action row must say what actually happened —
   delivered vs queued vs parked vs view-only — and a notice about run A must
   never display under run B. When state can't be known, say unknown; never
   interpolate a recorded "running" the heartbeat contradicts (stale runs).
   **A row is a step, so it wears the step's status** — the run-level state
   describes the wrapper and disagrees with its child whenever an intercom
   detach ends the record early or one step of five fails. Judging liveness by
   the run painted a working child `✗ failed`, refused to interrupt it, and
   offered to *revive* it while it was still running. **Silence is not death
   when the child declared why it is silent**: a child parked on a supervisor
   reply stops emitting activity *because* it is blocked, so a heartbeat test
   condemns it precisely when it is most certainly alive. Measure a declared
   wait against its own clock (the ask's `expiresAt`), and when that runs out
   with the beat still frozen, say unknown — the freeze was caused by the park
   and is evidence of nothing.
7. **Files someone else writes are hostile at every boundary**: partial lines
   (keep remainders as *bytes*, copied — a `subarray` view pins the whole
   read), in-place rewrites that keep inode AND size growth (the 64-byte
   content anchor catches those), short reads, vanished files.
8. **Money follows pi's accounting rule, not a plausible one.** Usage lives in
   three record shapes (`getUsageCostBreakdown` in pi's `core/usage-totals`):
   assistant and toolResult messages under `message.usage`, compaction and
   branch-summary records at the top level. Reading only `message.usage`
   silently dropped up to 4.7% of real sessions' spend — and a ground-truth
   check written from the same wrong rule agreed with the bug by construction.
   Verify against pi's own function, never against a hand-rolled sum.
9. **A converged meter is not a finished one.** A running child's file grows
   again after every `done`; anything cached per file needs a scheduled
   re-look (the rotating candidate in `advanceUsage`), or every row but the
   selected one freezes at first read and presents that number as settled.

## Layout

| file | job |
|---|---|
| `src/index.ts` | extension entry: registers `/hub`, mounts the overlay |
| `src/hub.ts` | the panel: list, chat pane, composer, modes, actions, notices |
| `src/session-view.ts` | SessionTail (incremental JSONL reader, backward pager) + windowed rendering through pi's components; resolves the reader's anchor |
| `src/runs.ts` | run discovery: filtered scan of the artifact root, one row per step |
| `src/rpc.ts` | client for pi-subagents' `subagents:rpc:v1:*` bridge |
| `src/control-files.ts` | capability/ack readers + fallback inbox writers |
| `src/output-tail.ts` | bounded sanitized tail of a run's output log; exports `sanitizeLine` |
| `src/supervisor-channel.ts` | read-only probe of the intercom channel: is this child parked on a supervisor reply |
| `src/settings.ts` | the hub's own settings file (panel size): defensive read, atomic write |

## Conventions

- Tabs; comments state constraints and consequences ("why this must hold"),
  never narrate the next line. Commit messages explain the defect's failure
  mode, not the diff.
- **Cognitive workspace (IV/DC):** See `docs/DC-0001-agentic-workspace.md` for
  organizing initiatives (`docs/IV-XXXX-*.md`) and doctrines (`docs/DC-XXXX-*.md`).
- **Adversarial review rounds:** Substantial changes go through a 3-pass
  adversarial review gauntlet using stock `pi-subagents` reviewer with escalating model tiers
  (`deepseek-v4-flash` max → `gemini-3.7-flash` high → `gpt-5.6-sol` high), with live
  back-and-forth discussion through the supervisor channel before being called done.
- Testing against real artifacts (`$TMPDIR/pi-subagents-uid-*/`,
  `~/.pi/agent/sessions/`) is read-only, always. Anything that mutates gets a
  synthetic fixture. Live children for end-to-end checks are spawned in a
  scratch project and cost real tokens — keep tasks trivial.
- pi swallows Tab before overlays see it; overlay keybindings avoid it.
- `handleEditingInput` (hub.ts) is the changeset's proven regression magnet:
  four review rounds each found their new defect inside this one function.
  It now carries a sequence carry, a bound, and a budgeted discard state with
  explicit invariants — if you touch it, extend the state machine; do not add
  a fifth conditional.
