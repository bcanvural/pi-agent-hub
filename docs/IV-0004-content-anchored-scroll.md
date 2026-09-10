# IV-0004 — Content-Anchored Scroll

**Status:** proposed; awaiting implementation  
**Review status:** design: drafted from a headless reproduction (see Evidence); implementation: not started; gauntlet: not run  
**Root:** this document  
**Scope:** where the chat pane's viewport sits while the reader is not following, and what moves it

## Intent

A reader who has left the live tail put the viewport somewhere on purpose.
The child appending to its session must not move it. Only the reader moves
it — by scrolling, by a search jump, or by `G`, which hands the viewport back
to the file.

This initiative changes one decision of [IV-0003](IV-0003-session-history-paging.md)
("one scroll model: bottom-relative") and keeps everything else that
initiative established: one window builder, history as a scroll-time
transient, the forward cursor parked while pages are held, release at the
tail. IV-0003's non-goal was PR #1's *second builder with a top-anchored
position*; what this document specifies is one builder whose position is
resolved from a record rather than from a distance to the bottom.

## The defect

`chatScroll` is "lines up from the newest" (`src/hub.ts`, the field's own
comment). `g` sets it to `MAX_SAFE_INTEGER` and the render clamp turns that
into `linesKnown − viewHeight`, a concrete number, once. The number does not
change afterwards; the bottom it is measured from does. Every record the child
appends moves the bottom down by that record's lines and takes the viewport
with it, so the first record slides out the top of the pane and the reader,
who pressed the key whose whole meaning is "the start", is looking at the
middle.

It is not specific to `g`. Any scrolled-back position is a distance from the
bottom, so any scrolled-back reader is moved by every append. `g` is where it
is obvious because the first record is a landmark.

It happens only when the pane is *not* holding history pages. While pages are
held the forward cursor parks (IV-0003), nothing appends, and nothing drifts.
So the defect lives in sessions small enough to be fully resident — under
4 MiB and 400 records — which is every young child, which is exactly the one a
reader is watching.

### Measured

Synthetic session of 60 one-line records, hub driven headlessly, pane height
default, width 120, child appends five records per round with the 500 ms poll
allowed to run between rounds:

| action | rows visible | `chatScroll` | `follow` |
|---|---|---|---|
| `g` | MESSAGE-0 … MESSAGE-6 | 158 | false |
| child appends 5 | MESSAGE-5 … MESSAGE-11 | 158 | false |
| child appends 5 | MESSAGE-10 … MESSAGE-16 | 158 | false |
| child appends 5 | MESSAGE-15 … MESSAGE-21 | 158 | false |
| `G`, then `u` `u` | MESSAGE-60 … MESSAGE-67 | 22 | false |
| child appends 5 | MESSAGE-65 … MESSAGE-72 | 22 | false |

The offset is constant and the content moves under it — one record per record
appended, in both cases. The `↓ 158 newer lines` footer stays at 158 while the
true count of newer lines grows, so today's label is also wrong, in the
opposite direction from the one IV-0003 accepted for parked pages.

Reproduction is in [Evidence](#evidence-and-reproduction).

## User outcome

- After `g`, the first record stays at the top of the pane for as long as the
  reader wants it there, however much the child writes.
- After any scroll-up, the text the reader is looking at stays where it is.
  The `↓ N newer lines` footer counts up as the child writes, which is the one
  thing that *should* move.
- `G`, or scrolling down until there is nothing newer, returns to following —
  exactly today's bounded, live tail.
- Scrolling down partway does not resume following; it moves the anchor down.
  Following resumes only at the bottom.
- Search jumps land on their match and stay there.
- `x` (expand/collapse tools) keeps the same record at the top of the pane;
  today it keeps a line count, which is a different place once the groups
  change height.

## Context and important facts

- `buildChatWindow(tail, width, { scroll, viewHeight, … })` walks records
  newest-first, accumulating rendered lines from the per-record cache, and
  stops once it has `viewHeight + scroll` lines. It returns the window,
  `linesKnown`, `atOldest`, and `groups: ChatGroupSpan[]` — which record owns
  which window rows, clipped to the window.
- `bottomOffsetOfRecord(tail, index, width, options)` is the same walk stopped
  at a record: lines from the tail up to and including that record's group.
  Search jumps already convert a *record* into a bottom offset with it, at
  keypress time, and accept the cold cost (407 ms worst case measured on a
  real 50 MiB session, 0 ms warm). Resolving an anchor is this exact
  computation.
- Records are held by object. IV-0003's round 4 established that search
  matches must be held by object because indices drift under appends and
  trims. An anchor is a position held by object for the same reason.
- A resident record can stop being resident in exactly three ways: the
  400-record forward trim drops it from the front (only while no pages are
  held); `releaseHistory` reattaches and replaces every object (only on the
  way back to the tail); a detected rewrite resets the attachment and
  replaces every object. `SessionTail.poll()` returns whether anything
  changed, not which of these happened.
- A record's rendered height can change while it is resident: a tool call
  whose result lands re-renders taller (which is why such records are never
  cached), and `x` changes every group with tools.
- The render clamp (`maxScroll = atOldest ? linesKnown − viewHeight :
  chatScroll`) is what converts "as far up as possible" into a number, and
  it is also a way to reach offset zero without a keypress, which is why it
  releases pages (IV-0003 round 1). Whatever replaces the offset must keep
  that release.
- `handleInput` resyncs a stale attachment (`needsReattach → poll()`) before
  acting on any key, so keys always see the current record set (IV-0003
  round 2).
- The width-change path returns to the tail and releases, because a wrapped
  line count does not survive rewrap and a resize drag must not pay a walk per
  column. This stays; see Non-goals.

## Working decisions

### Position is an anchor, not a distance

The pane's position while not following is `{ record: object, line: number }`:
the record whose group holds the viewport's top row, and that row's index
within the group counted from the group's top. `follow` is true exactly when
there is no anchor.

`chatScroll` stops being state. It becomes a per-frame quantity derived from
the anchor:

```
below  = bottomOffsetOfRecord(anchor.record)          // tail … through the group
scroll = below − min(anchor.line, groupHeight − 1) − viewHeight
scroll = clamp(scroll, 0, atOldest ? linesKnown − viewHeight : ∞)
```

The `min` is the height change: a group that shrank under the anchor keeps
the anchor inside it; a group that grew keeps the same top row. When the child
appends, `below` grows by exactly the lines appended and `scroll` grows with
it — the viewport does not move. That is the whole fix; everything below is
keeping the edges honest.

### One builder; the builder reports the anchor

`buildChatWindow` gains one output: the anchor of the window it just built —
the record and in-group line at its top row. It already knows both; `groups`
is derived from the same walk. After every frame the hub stores that reported
anchor back, so a clamp, a shrunk group, or a `min` that bit all re-anchor to
what is actually at the top. The anchor therefore never describes a row the
pane did not draw.

No second builder, no top-anchored walk. The builder still takes `scroll` and
still walks newest-first; the anchor is what the hub resolves *into* a scroll
before calling it, and what it reads back afterwards.

### Motions are deltas against the last frame

`K`/`J`/`u`/`d`/`PgUp`/`PgDn` compute `scroll' = memo.scroll + delta` from the
last rendered frame's derived scroll, exactly as today, and then re-anchor by
building. The frame that draws a motion is the one that writes the anchor.
Between a keypress and its frame, nothing is appended — `requestRender` is
immediate and the poll timer is not — and if a poll ever does land between
them the delta was against a frame the reader was looking at, which is the
only frame a delta can honestly be against.

`g` resolves to `scroll = ∞` (clamped by the builder to the oldest record,
line 0, as today), after loading history to the start as today.

`G`, and any motion whose derived scroll reaches 0, clears the anchor and
calls `returnToTail()` — release and poll — unchanged.

A search jump computes its offset as today and re-anchors from the frame.

### Reaching zero without a keypress still releases

The render clamp can pull the derived scroll to zero when the resident
records draw no rows (IV-0003's known limitation). Zero means following, so
that path must clear the anchor and release pages, as it does now. The fuzz
invariant "following must never hold pages" is the check.

### When the anchor's record is gone

The anchor names an object. If a frame finds it not resident:

- **Attachment reset** (rewrite detected, or a reattach the hub did not ask
  for): the conversation is a different one and an anchor into the old one
  points at nothing. Clear the anchor; follow. This is IV-0003 scenario 19's
  rule, applied to a record instead of an offset.
- **Front trim** (the 400 cap dropped it while the reader read it): anchor to
  the oldest resident record, line 0. The reader sees the pane jump to the
  new oldest record, under the existing `earlier conversation omitted · scroll
  up for more` marker, which is now true of the thing they were reading. This
  is honest and it is a jump; it is also rare — the reader must be anchored
  in the oldest few of 400+ records of a child writing fast enough to trim
  past them — and the alternative (parking the forward cursor whenever the
  reader is anchored) would freeze the `newer lines` count in the common case
  to avoid a jump in the rare one. Accepted. If it bites in practice, the
  parking rule already exists and is one condition away.

The two cases are told apart by a `SessionTail.attachments` counter — one
integer, incremented each time the tail (re)starts an attachment. The hub
records it with the anchor. Not per-record epochs (IV-0003 non-goal); one
number for the whole attachment, which the hub already implicitly relies on
when it resets position in `select` and `attachTail`.

### `x` keeps the record

Toggling tool expansion invalidates the memo and keeps the anchor. The
record at the top of the pane stays there; its line is clamped to the group's
new height. Today the offset is kept and the record changes, which is the
same defect at a smaller scale.

### The footer counts what it says

`↓ N newer lines` prints the derived scroll, which now grows with appends.
When pages are held the cursor is parked and `tail paused` says so, as today.
The two states the footer can be in are: counting up (live, anchored) and
paused (history held). Neither is a fixed number wearing a live label.

## Invariants

1. Never crash the host (AGENTS.md 1): an anchor that resolves to nothing —
   record gone, group empty, tail replaced — falls back by the rules above
   and never throws or indexes past the record set.
2. Width discipline unchanged: the builder's rows are the same rows.
3. **Following is having no anchor.** `follow === (anchor === undefined)`
   after every frame and every key. This replaces the fuzz's `follow ===
   (chatScroll === 0)`; the derived scroll is 0 whenever there is no anchor,
   so the old check follows from the new one.
4. **Following never holds pages** (unchanged).
5. **Appends do not move an anchored reader.** For a fixed anchor, a frame
   after an append shows the same top row as the frame before it, unless the
   anchored record itself changed height, in which case the anchored record's
   top row is still within the viewport. This is the fuzz's new invariant
   and the one this initiative exists for.
6. **The anchor names a resident record** after every frame, or is undefined.
7. Cost tracks the viewport (AGENTS.md 5): resolving an anchor walks from
   the tail to the anchor, which is the walk the builder does anyway for that
   scroll; no frame walks further than it did before. Render still does no
   I/O.
8. Honest labels: the footer's number is the number of lines below the
   viewport now; the marker's claims are unchanged.
9. Reads only (AGENTS.md 4).

## Implementation locations and consumers

- `src/hub.ts` — `chatScroll`/`follow` fields become `anchor` (+ the
  attachment counter it was taken under); `scrollChat`, the `g`/`G`/`x`
  handlers, `jumpToMatch`, the render clamp block, the width-change reset,
  `select`/`attachTail` position resets, `atLoadedTop`, the footer. Every
  site that reads or writes `chatScroll`/`follow` today —
  `grep -n "chatScroll\|this.follow" src/hub.ts` — is a site.
- `src/session-view.ts` — `ChatWindow` gains `anchor`; `SessionTail` gains
  `attachments`. `buildChatWindow` and `bottomOffsetOfRecord` are otherwise
  unchanged; consider letting the builder take an anchor directly so the
  resolve and the build are one walk, if measurement shows two walks cost
  something (expected not to: the second is warm).
- `scripts/fuzz-session-view.ts` — invariant 3 rewritten; invariant 5 added
  (compare the top row's record and line across a writer append); the state
  peek reads `anchor` instead of `chatScroll`.
- `scripts/test-session-view.ts` — scenarios below.
- `README.md` — nothing in the key table changes; one sentence that a
  scrolled-back pane holds its place while the child writes and `G` resumes
  following.
- `AGENTS.md` — no new invariant; if one sentence is added anywhere it is to
  invariant 5's paragraph: position is held by record, not by line count.
- `IV-0003` — its "one scroll model: bottom-relative" decision and the
  "top-anchored scroll mode" non-goal are marked superseded by this document
  (done alongside this draft).
- Consumers: `hub.ts` is the only consumer of the builder and the tail.

## Non-goals

- A second window builder or a top-down walk. One builder, newest-first.
- Changing what a resize does. It still returns to the tail; a rewrap changes
  every group's height and resolving an anchor per column of a drag is the
  cost IV-0003 declined. Holding the record across a resize is a plausible
  later refinement; it is not this.
- Parking the forward cursor whenever the reader is anchored. The pages case
  parks because a bounded resident set has no end to drop from; the anchored
  case has one, and the count ticking up is the point.
- Keeping an anchor across a `select` to a different run, or across a
  session file appearing under the selection (scenario 19).
- Per-record epochs, result generations, or any invalidation beyond a
  record's own inputs.
- Any new write surface.

## Evidence and reproduction

### The drift, headless

Node 26, this machine, `@earendil-works/pi-coding-agent` as installed. The
probe is a standalone script in the shape `AGENTS.md` prescribes: set `TMPDIR`
first, `initTheme("dark")`, synthetic `status.json` under `asyncRunsRoot()`,
`handleInput("f")` for project scope, `render(120)`.

```ts
// scripts/_probe-drift.ts (not committed; recreate from this)
import * as fs from "node:fs"; import * as os from "node:os"; import * as path from "node:path";
process.env.TMPDIR = fs.mkdtempSync(path.join(os.tmpdir(), "iv4-"));
const { initTheme } = await import("@earendil-works/pi-coding-agent");
const { AgentHubComponent } = await import("../src/hub.ts");
const { asyncRunsRoot } = await import("../src/runs.ts");
initTheme("dark");
const message = (id: number) => JSON.stringify({ type: "message", message: { role: "user", content: `MESSAGE-${id}` } });
const root = fs.mkdtempSync(path.join(process.env.TMPDIR!, "run-"));
const file = path.join(root, "session.jsonl");
fs.writeFileSync(file, [JSON.stringify({ type: "session-info", id: "s" }), ...Array.from({ length: 60 }, (_, i) => message(i))].join("\n") + "\n");
const runDir = path.join(asyncRunsRoot(), "drift"); fs.mkdirSync(runDir, { recursive: true });
fs.writeFileSync(path.join(runDir, "status.json"), JSON.stringify({ runId: "drift-run", state: "running", cwd: root, startedAt: Date.now(), steps: [{ agent: "drift", status: "running", sessionFile: file }] }));
const hub = new AgentHubComponent({ terminal: { rows: 40 }, requestRender() {} } as never, { fg: (_c: string, t: string) => t, bold: (t: string) => t } as never, { on: () => () => {}, emit() {} } as never, () => {}, root);
const ids = (f: string[]) => [...f.join("\n").matchAll(/MESSAGE-(\d+)/g)].map(m => Number(m[1]));
hub.handleInput("f"); hub.render(120); hub.handleInput("g");
console.log("after g", ids(hub.render(120))[0]);
for (let round = 0; round < 3; round++) {
	fs.appendFileSync(file, Array.from({ length: 5 }, (_, i) => message(60 + round * 5 + i)).join("\n") + "\n");
	await new Promise(r => setTimeout(r, 650));
	console.log("+5 appended, top row is now", ids(hub.render(120))[0]);
}
hub.dispose();
```

```
node --experimental-strip-types scripts/_probe-drift.ts
```

Before this initiative the top row reads 0, 5, 10, 15. After it, 0, 0, 0, 0.

### Harness scenarios to add (`npm run test:session-view`)

Each is the fixture for one decision above; each must fail on `main` before
the change and pass after.

1. **`g` holds the start.** 60-record session, running; `g`; append 5 three
   times with a poll between each; the frame's first `MESSAGE-` is 0 every
   time, `follow` is false, and the footer's count grows by the appended
   lines each round.
2. **A plain scroll-up holds its place.** `u` `u` from the tail; append;
   the first visible id is unchanged; the footer grew.
3. **Scrolling down partway does not resume following.** From an anchor,
   `d` until one motion short of the tail; append; still anchored, still not
   following; one more `d` reaches the tail, follows, and shows the newest
   record.
4. **A search jump stays on its match** across an append.
5. **`x` keeps the record at the top** on a session whose tool groups change
   height when expanded.
6. **The anchored record grows.** Anchor on an assistant record with a
   pending tool call; append its result; the anchor's record is still the top
   row and the frame is one that includes the result's lines below it.
7. **Front trim moves the anchor to the oldest resident.** 400-record
   session, `g` (fully resident, no pages), append 50; the top row is the
   new oldest resident record under the omission marker, and the pane is not
   following.
8. **A rewrite under an anchor returns to the tail.** Anchored; replace the
   file (new inode); after the poll the pane follows and shows the new
   file's newest record.
9. **The zero-row clamp still releases** (IV-0003 scenario 12 re-run against
   the anchor: `follow` true, no pages held).
10. **The fuzz** runs clean for its default duration with invariant 5 added,
    and reports `scrolledUp` and `appendedWhileAnchored` coverage both
    non-zero.

### Measurements to record on landing

- Per-frame cost for an anchored reader during appends, before and after,
  at 400 resident records (expected: unchanged — the resolve is the walk the
  build was already doing).
- `g` on the real 50 MiB session (IV-0003 measured 1.6 s cold, 2 ms warm);
  must not regress.
- Cold search jump at full paging depth (IV-0003: 2 ms at 2000 resident).

## Review plan

The change touches `scrollChat`, the render clamp, `jumpToMatch`, and the
`g`/`G` handlers — four of the places IV-0003's five gauntlets found defects
in — so it goes through the same gauntlet: three passes, escalating models,
differentiated angles on the third (state machine; builder; every claim the
footer and marker make), with the fuzz extended first so the reviewers have
its coverage report to argue with.

Questions to put to the reviewers explicitly, because the design answers
them and the answers are the kind that turn out to be wrong:

- Is there a path that sets `follow` without clearing the anchor, or clears
  the anchor without releasing pages?
- Can the anchor name a record whose group renders zero rows, and what does
  the top row of the frame show then?
- Does a group that shrinks to fewer lines than `anchor.line` leave the
  viewport above the group, and is the re-anchor from the frame enough?
- Is the attachment counter enough to tell a trim from a reset in every
  path that replaces record objects, including `releaseHistory` followed by
  the poll the hub did not request?

## Revision notes

- Created from a UX report ("after `g`, the view keeps shifting down as the
  subagent logs") and a headless reproduction that showed the same drift for
  every scrolled-back position, not only `g`.
