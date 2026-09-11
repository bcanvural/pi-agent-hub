# IV-0004 — Content-Anchored Scroll

**Status:** implemented; gauntlet complete  
**Review status:** design: drafted from a headless reproduction (see Evidence); implementation: complete — 17 new scenarios, 3 new fuzz invariants, before/after measured, smoke-tested through a real pi; reviewed four times before the gauntlet, then three gauntlet rounds and a fallback challenge: a cold read of the diff (four defects), then three adversarial rounds by a second model with probes and a live exchange (five defects; four more plus two of this document's justifications shown false; then one defect in the fixes themselves). The prescribed `pi-subagents` gauntlet is running; round 1 is recorded in the Revision notes. All findings reproduced, fixed, and pinned  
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
the record whose group holds the viewport's top row, and that row's offset
from the group's first row. `follow` is true exactly when there is no anchor.

`chatScroll` stops being state.

### The resolve lives in the builder — changed during implementation

This document first specified the resolve in the pane, from
`bottomOffsetOfRecord`:

```
below  = bottomOffsetOfRecord(anchor.record)          // tail … through the group
scroll = below − min(anchor.line, groupHeight − 1) − viewHeight
```

**That is off by the pane's own furniture, every frame.**
`bottomOffsetOfRecord` sums raw group lines; the window the builder draws has
had an omission marker put above it and trailing blank rows taken off the
bottom, both conditional on `atOldest`, which is not known until the walk
finishes. So the scroll computed out there is not the scroll that produces the
window, the builder then reports a different anchor, storing it back resolves
to a different scroll again, and the pane creeps by the difference on every
frame. The drift would have been smaller than the one being fixed and harder
to see.

`buildChatWindow` therefore takes the anchor and resolves it in the
coordinates it draws in, after the marker and the pop:

```
maxTop      = max(0, all.length − viewHeight)
span        = the anchor record's span in `all`
top         = span.start + clamp(anchor.line, −1, max(0, height − 1))
windowStart = min(max(0, top), maxTop)
scroll      = all.length − min(all.length, windowStart + viewHeight)
```

Two properties follow, and both are why it belongs here:

- **Append invariance is exact.** An append adds lines at the end of `all` and
  cannot change `span.start` of the anchor's group, because the walk starts at
  the anchor and everything appended is below it. `windowStart` is unchanged,
  so the top row is the same row of the same record. Not "within a line or
  two" — identical.
- **Resolve∘report is a fixed point.** Resolving the reported anchor
  reproduces the same `windowStart`, so a frame with no keypress and no append
  draws the same frame. Where the builder had to correct the ask — a position
  run past the bottom, a group that shrank, an anchor the trim ate — the
  correction is what gets stored, and it settles in one frame.

The walk changes shape to match: it reaches the anchor's record, then keeps
going until the window can be filled (`linesKnown >= viewHeight`) and the rows
a motion asked for above the place exist. Stopping on the record alone was the
first version, and the adversarial round showed what it drew when the groups
below the anchor shrank or the pane grew: **twelve rows of twenty-two, the rest
blank, claiming to follow** — after `x` collapsed the tool groups under a
reader three rows up, or after the terminal grew from 30 to 60 rows. The next
frame corrected it, but in real pi the next frame comes with the next
`requestRender`, up to ~5 s away. `atOldest` is `index <= 0`, exactly
equivalent to the old `index < 0` post-decrement for every input. An anchor
whose record is not resident finds nothing to stop on, walks everything, and
lands at `top = 0` — which is the trim fallback the design already wanted.
Scenario 42. The over-walk is bounded: at most one group per stopping
predicate plus `anchor.line` rows (the rows-above count starts at the group's
first row, not the anchor row); the reviewer's sweep of 13,923 builds found a
worst over-walk of 11 rows, one multi-line group, and no under-filled window
short of `atOldest`.

### The marker row is a place: `line = −1`

A reader at the top of a paged session has the omission marker on their top
row, and `atOldest` puts that marker at `all[0]`, above the oldest group. An
anchor of "oldest record, line 0" therefore resolves one row *below* it and
the marker falls off the screen — the pane would stop admitting there is more
above (IV-0003 invariant 4) the moment `g` finished.

So `line` is the top row's offset from the group's first row, and `−1` names
the row above it. It is the marker when there is one and clamps away
harmlessly when there is not, which is also what makes it safe to keep across
a page that reaches byte zero and retires the marker.

### One builder; the builder reports the anchor

`buildChatWindow` gains two outputs: `anchor`, the place its top row landed
on, and `scroll`, the lines below its last row. After every frame the pane
stores the reported anchor back. The anchor therefore never describes a row
the pane did not draw.

No second builder, no top-anchored walk. The builder still walks newest-first
and still accepts a `scroll`, which is what a motion is.

### Motions are measured from the place, not from the last frame

A motion is a quantity — half a pane, a pane, all the way — and only a frame
knows which record that lands on. So a motion sets `scrollRequest`, the pane's
one transient, and the frame it asks for turns it into an anchor. The request
has two shapes:

- **relative** — `{ from: anchor, lines }`: `lines` rows up from the row the
  reader holds (negative: down). Every motion while anchored.
- **absolute** — `{ lines }`: lines up from the newest. `g` ("all the way"),
  a search landing, and any motion while following, whose base is the tail.

`lastScroll` remains: the scroll the last frame resolved, which the indicator
prints and the tail-landing check below reads.

The first implementation measured every motion as `lastScroll + delta` — a
delta against the frame the reader was looking at, the document said. **It was
a delta against a number the child may have moved.** pi debounces a frame by
up to 16 ms after `requestRender`; a poll that consumes records inside that
window invalidates the memo and moves the bottom, and a key arriving before the
frame is measured against the old bottom. Measured: `K` after such a poll moved
the top row from MESSAGE-45 to MESSAGE-50 — "up one" was down five records. A
held key at ~30 ms auto-repeat under a streaming child hits that window on a
large fraction of ticks. Measured from the place, the motion cannot be moved by
what arrived below it: the builder resolves `from` against the records at
frame time and moves `lines` rows from there, in its own coordinates, walking
older records until those rows exist. Scenario 41.

Two presses before one frame accumulate on the pending request, which is what
a held key does.

**Landing on the tail.** An absolute request that accumulates to zero is at
the tail and lands there on the keypress — release and poll, `G`'s rule. A
relative one moving down can be known to reach the tail at the keypress only
while `lastScroll`, the last frame's count of what was below it, is still
true. The first version took "still true" to mean "the memo is still valid",
and justified the fallback with "a stale frame while anchored means a poll
just consumed, which means no pages were held". **Both halves were wrong**,
and the second review showed how: the memo is also cleared by a *keypress*,
so a held `d` — two presses inside one debounce — sent its second press to
the builder, whose tail branch releases without reading, and the parked
child's newest line waited for the next poll. What actually makes the count
stale is a consuming poll or a change of every group's height, and that is
what `frameStale` records: set by `invalidate()` (the timer's poll, `x`),
cleared when a frame is built, untouched by a motion. `reachesTail(lines)` is
`!frameStale && lastScroll + lines <= 0`; when it holds, the press lands now.
Scenario 43. **It is valid only for a request measured from the frame's own
place.** There are two kinds of relative request — a motion, from
`chatAnchor`, and a search landing, from its match — and `lastScroll` knows
nothing about the second. The third review found the code did not tell them
apart: `d` inside the debounce after `/…⏎` compared the previous place's count
and landed on the tail with the jump gone, and `x` re-based the landing to the
place the search had left. Both apply only when the pending `from` *is* the
anchor (reference identity; every motion is created from it). Scenario 47. What remains is the honest form of the exception: after `x` with
pages held, a `d` that reaches the tail goes through the builder and the
reattaching read is the next poll's, ≤ 500 ms.

**The anchor is kept while a request is in flight.** The first implementation
cleared it on the keypress, reasoning that the frame would set a new one. A
frame that cannot build — the file gone, nothing selected — then cleared the
request and left the pane with no place and `lastScroll` still counting the
one it had: `follow` true, `↓ 22 newer lines` under "no longer on disk".
Keeping the anchor makes a request a pending *change* to a place rather than a
gap between places; the frame that answers it replaces the anchor, and a frame
that cannot answer leaves the reader exactly where they were. Scenario 38.

`g` requests `Number.MAX_SAFE_INTEGER`, after loading history to the start as
today; the builder clamps it to the top and reports the marker row.

`G`, and any motion whose target reaches 0, clears both fields and calls
`returnToTail()` — release and poll — unchanged.

A search jump lands as a **relative request from the match itself** —
`{ from: { record: match, line: 0 }, lines: 0 }` — so the match's group starts
on the pane's top row (which is what the arithmetic did all along; this
document first said "foot"), and nothing the child appends before the frame
can move it. The first version landed it as an absolute count computed at the
keypress and accepted the ≤ 16 ms race as "the match sits that many rows above
the top; `n` again fixes it". The reviewer pushed back with a probe: two
records consumed inside the debounce put the match **off the screen** under a
notice that still said `match 1/1`, and with several matches `n` steps to a
different one. `bottomOffsetOfRecord` is still computed, for one thing only:
whether the landing is the tail (`offset − viewHeight <= 0`), which keeps
IV-0003's match-set rebuild on that path. Scenario 44. That decision is in
raw rows and the landing is in the builder's popped coordinates, so they can
disagree by the newest record's trailing blank rows when the match is the
oldest resident record: raw says anchored, the builder clamps to the tail and
releases without the rebuild. Raised with the reviewer, who showed it is not
new — the absolute request of `48d8c45` clamped in the same coordinates the
same way — and needs a resident set of ≥ 400 records rendering fewer rows than
a pane, IV-0003's zero-row shape; the harm is a stale match set that lazy
pruning reports on the next `n`. Recorded; not fixed.

**`render` clears the request, not the pane.** A frame that returns before it
composes the conversation — nothing selected, a workflow coordinator shell —
never looks at the request, and a request left set is a pane reporting that it
is not following with nowhere to be, which no later keypress clears. The fuzz
walked into exactly that through a scope toggle. One clear in `render` after
`renderChat` returns covers every such path, present and future; the pane
reads the value on its way past, which is what keeps the indicator row
reserved on the very frame a motion is answered.

### Reaching zero without a keypress still releases

The render clamp can pull the derived scroll to zero when the resident
records draw no rows (IV-0003's known limitation). Zero means following, so
that path must clear the anchor and release pages, as it does now. The fuzz
invariant "following must never hold pages" is the check.

### Known limitation: a reader standing on records that are being dropped

A session pinned at the 400-record cap trims from the front on *every* append.
A reader anchored at the very oldest record is therefore standing on records
that are being dropped, and each trim moves them to the oldest one left —
measured stepping 50 → 55 → 60 → 65 across four five-record appends.

This is not the drift. Nothing is measured against a moving bottom; the row
they were reading is *gone* rather than displaced, and the pane says so with
the omission marker. It is also confined: a reader anywhere but inside the
trimmed window holds, a session under the cap never trims at all, and `g` on a
session with history above it loads pages, which parks the forward cursor and
stops the trim outright (probe A below: the top row and the marker held across
appends with `tail paused` shown).

Accepted rather than fixed, because both fixes are worse. Parking the forward
cursor whenever a reader is anchored puts "tail paused" on the pane for a
state the reader did not create, and freezes the climbing count that is the
point of this initiative. Not trimming while a reader is anchored grows the
resident set without bound, which is the eviction problem IV-0003 measured at
+60 MB and a frozen transcript. The remaining option is what is built: land
them on the oldest record that exists, and keep saying there is more above.

Reproduction: scenario 35, `a trim under the reader lands them on the oldest
record left`.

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

### `x` keeps the record, and gives up the row inside it

Toggling tool expansion keeps the anchor's record and snaps its `line` to 0
(the marker row stays the marker row). Keeping the row was the first
implementation and it is wrong: a `read` group triples in height when
expanded (measured 180 → 544 rows over 30 calls), so row five of the
collapsed group and row five of the expanded one are different sentences. The
pane landed mid-output with the record that output belongs to scrolled off the
top — the anchor was held faithfully and the result was still disorienting.
Snapping puts the record the reader was reading at the top of the pane, whole,
which is what this document's user outcome asked for — unless less than a
viewport remains below it once collapsed, in which case the pane fills from
the tail and follows, with that record still on screen. Scenario 42 pins the
second case; scenario 33 the first, and only since the gauntlet's first round,
which showed 33 could not tell "at the top" from "somewhere on screen".

Today's behaviour is neither: the offset is kept and the record changes.

### A frame at the tail releases, unconditionally

The first implementation released pages in the builder's tail branch only when
the frame had arrived there from a position (`wasPositioned`). The adversarial
round found the sequence that arrives there from nowhere: the session file is
replaced under an anchored reader and, before the timer notices, they press
`g`. `loadOlderPage` detects the rewrite, reattaches (`attachments++`, pages
dropped), and **goes on paging the new file**, so the frame arrives holding
pages under an anchor from the old attachment. The attachment check gave the
place up — and cleared the request with it — so `wasPositioned` was false and
nothing released: following, cursor parked, the child's next line never shown.
The frozen transcript, through a door IV-0003 had not counted.

Two rules replace the condition. The tail branch releases always — "following
never holds pages" is the invariant, and a release with none held is a boolean
check. And the attachment check keeps an *absolute* request (`g` is about the
file, and is answered on the file that is there: its start) while a relative
one, measured from a place that no longer exists, is dropped together with the
pages it loaded on the way. Scenario 40.

The second review then showed the tail branch is not enough on its own: **a
frame that cannot build has no tail branch.** Pages loaded by `g`'s reattach,
the file renamed away inside the debounce, the frame drawn — "no longer on
disk", following, pages held — and, with the file renamed back under the same
inode, a parked poll that requests no repaint, so the state could sit for the
list timer's ~5 s. The same through a row whose `status.json` lost its
`sessionFile` for a scan. So `render` itself, at the one point every frame
passes, releases whenever the frame ends following: the builder's branch says
the reasoning, this is the guarantee. The reviewer also showed the release was
pinned by nothing — reverting it to the old condition passed 42 of 42 — which
scenario 45 now fixes.

### A memo is a frame of one attachment

The memo key gains `attachments`. A release or a rewrite replaces every record
and can land on the same record count with the same truncated head — a child
pinned at the 400-record cap does exactly that — and the key had no other way
to tell, so a frame drawn from the parked records was shown over the
reattached tail while the pane said it was following. Pre-existing on `main`
(the old key had the same blind spot), reachable only through the resize
path's release-without-read followed by a key whose resync reattaches, and
only when pages were held without adding records; but the counter this
initiative introduced makes it one comparison to close. Scenario 39 constructs
the shape and fails without the term.

### The footer counts what it says

`↓ N newer lines` prints the derived scroll, which now grows with appends. It
is printed only under a body that is the conversation: "22 newer lines" under
"its session file is no longer on disk" is a count of lines below a frame that
does not exist. The place is kept for when the file is back; the claim about
it is not made. Scenario 38.
When pages are held the cursor is parked and `tail paused` says so, as today.
The two states the footer can be in are: counting up (live, anchored) and
paused (history held). Neither is a fixed number wearing a live label.

## Invariants

1. Never crash the host (AGENTS.md 1): an anchor that resolves to nothing —
   record gone, group empty, tail replaced — falls back by the rules above
   and never throws or indexes past the record set.
2. Width discipline unchanged: the builder's rows are the same rows.
3. **Following is having no place.** `follow` is a getter over
   `chatAnchor === undefined && scrollRequest === undefined`, so it cannot
   disagree with itself — structurally, rather than by a check. What it can
   disagree with is the frame, and that is what the fuzz asserts instead:
   `follow === (lastScroll === 0)` after every frame. A pane that claims to
   follow while the frame has lines below it, or that holds a place the frame
   put on the tail, is the freeze IV-0003's rounds 1 and 2 were spent on.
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
8. Honest labels: the indicator's number is the frame's own count of lines
   below it, so it climbs while a stopped reader stays put, and it is not
   printed under a body that is not the conversation; the marker's claims are
   unchanged, including that it survives being re-resolved.
9. Reads only (AGENTS.md 4).
10. **A motion is answered by exactly one frame.** `scrollRequest` is set by a
    key and cleared by the next `render`, on every path through the pane
    including the ones that draw no conversation.
11. **A frame that ends following ends without pages**, however it got there,
    whether or not it built.
12. **An anchored frame is full** whenever the conversation from the place to
    the tail, plus what the walk can reach above it, has `viewHeight` rows.
13. **A motion cannot be moved by an append.** Its target is a row of a
    record, resolved at frame time, not a count against a bottom the child
    owns.

## Implementation locations and consumers

- `src/hub.ts` — `chatScroll` and the stored `follow` are gone. In their
  place: `chatAnchor`, `chatAnchorAttachment`, `scrollRequest`, `lastScroll`,
  a `follow` getter, and `resetChatPosition()` (the one place that gives a
  place up). `ChatMemo` carries the attachment its lines were drawn from. Rewired: `scrollChat`, the `g`/`G`/`x` handlers, `jumpToMatch`,
  the build block in `renderChat` (the old clamp is gone — the builder owns
  it), the width-change reset, `select`/`attachTail`, `atLoadedTop`,
  `chatOptions` (carries no position), the indicator row (only under a
  conversation), and one line in `render` that clears the request.
  `ScrollRequest` is `{ from?: ChatAnchor; lines }`; `landOnTail()` is the
  keypress-time tail landing and `reachesTail()` decides it off `frameStale`,
  which `invalidate()` sets (the timer's consuming poll and `x` both go
  through it now) and a built frame clears; `render` releases on every frame
  that ends following; the memo key also carries `skippedEntries`, the marker
  row's other input, which a poll that gives up on a forward line changes while
  appending nothing — so it returns false and clears no memo.
- `src/session-view.ts` — new `ChatAnchor`; `ChatRenderOptions` gains
  `anchor?` and `anchorOffset?`; `ChatWindow` gains `anchor` and `scroll`;
  `SessionTail` gains `attachments`. `buildChatWindow`'s walk reaches the
  anchor's record and continues until the window fills and the offset's rows
  exist; its window resolve covers both modes. `bottomOffsetOfRecord` is unchanged and
  still used by the search jump.
- `scripts/fuzz-session-view.ts` — the state peek reads `lastScroll` and
  `chatAnchor`; invariant 3 rewritten against the frame; invariants 5 and 6
  added; new `anchored` and `appendHeldAPlace` coverage. Also a `poll` action
  that models the timer's consuming half (`tail.poll()` + the pane's public
  `invalidate()`), because without it a child's appends only land at
  re-attachment and invariant 5 would never be reached — the header's note
  about what the fuzz does not cover is updated to say so.
- `scripts/test-session-view.ts` — scenarios 30-37 below; scenario 22's
  claims check reads `lastScroll` for the same claim it made before.
- `README.md` — one paragraph: the pane holds your place by record, the count
  is what moves, only you move the view.
- `AGENTS.md` — invariant 5 gains "a reader's place is a record, never a line
  count", with the measurement and the reason the resolve belongs in the
  builder; the Layout row for `session-view.ts` names the resolve.
- `DESIGN.md` — two sentences in the chat-pane bullet, linking here.
- `IV-0003` — its "one scroll model: bottom-relative" decision and the
  "top-anchored scroll mode" non-goal are marked superseded in part.
- Consumers: `hub.ts` is the only consumer of the builder and the tail.

## Non-goals

- A second window builder or a top-down walk. One builder, newest-first.
- Changing what a **width** change does. It still returns to the tail; a
  rewrap changes every group's height and resolving an anchor per column of a
  drag is the cost IV-0003 declined. Holding the record across a rewrap is a
  plausible later refinement; it is not this. A change of **rows** is not a
  rewrap and is not covered by that: the place is kept and the taller pane is
  filled from it, which scenario 42 pins. The first version of this bullet
  said "resize" without the distinction, which a gauntlet reviewer caught
  against the code (`renderChat` compares widths only).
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

### Harness scenarios (`npm run test:session-view`)

Twenty-one added, 29 → 50. Eight are the fixtures for the decisions above; two
(38, 39) for what the cold read of the first implementation found, failing at
`aeca7fc`; three (40–42, plus 38's last assertion) for what the first
adversarial round found, failing at `48d8c45` — each verified in a worktree at
that commit with this file copied in; four (43–46, plus 41 given teeth) for
what the second round found, each verified to fail with its own fix reverted
in a copy of the tree; one (47) for the third round's finding in those fixes,
shown failing before its fix was applied.

**Seven of the first eight fail at `6f6a143`, this branch's parent, and pass here.**
Verified by copying this file into a worktree at that commit, renaming
`lastScroll` back to `chatScroll` and turning the one anchor-identity
assertion into its `follow` equivalent, so what runs there tests behaviour
rather than field names. The eighth, scenario 37, passes at the parent too:
the old pane also draws the same frame twice when nothing changes, because a
stored offset is trivially its own fixed point. It is kept because it pins the
property the new resolve has to earn, and because the `line = −1` convention
it covers was added in response to a frame that lost the marker.

30. **`g` holds the start of the conversation while the child writes.**
    60 records; `g`; five appended three times with a poll between each. The
    top row is `MESSAGE-0` every time, the pane does not resume following, and
    the newer-lines count climbs on each round. `G` then lands on everything
    written meanwhile.
31. **A scrolled-back reader keeps their place, and only the tail follows.**
    Two `u` before one frame land where two presses land (the delta carry);
    an append leaves the top row alone and moves the count; one `d` short of
    the tail is still a place, not following; the bottom follows and has
    nothing left to count.
32. **A search jump stays on its match while the child writes** — same row of
    the same record after twenty appended records.
33. **Expanding tool output keeps the record the reader is on**, both ways —
    at the **top** of the pane, whole: the place is `line = 0` and the record
    it names is the frame's first. Three fixture lessons live in this one. The
    first version called a tool pi has **no** registered renderer for
    (`echo`), which draws identical rows collapsed and expanded, so it passed
    against the defect. The second measured the height change off
    `linesKnown`, which counts what a *walk* produced and therefore shrinks as
    groups grow; the fixture's height is now measured off the builder
    directly, at a scroll past the whole conversation. The third asserted only
    that the record was still *somewhere* on screen — the gauntlet's first
    round deleted the snap, leaving the reader four rows into expanded output
    with their record above the fold, and all 47 scenarios passed, because the
    record was still drawn further down.
34. **A result landing under the anchored record does not move it.** The
    sharpest one: the lines arrive *inside* the anchor's own group, below the
    anchor row, and that group is never cached because its call is pending.
    The row holds and the count grows.
35. **A trim under the reader lands them on the oldest record left**, under
    the marker, not following, repeatedly — the limitation above, pinned so it
    cannot become something else quietly.
36. **A rewrite under the reader returns them to the tail**, with no anchor
    into the conversation that is gone left behind.
37. **`g` holds the marker row, not the record under it.** A session too big
    to page whole; `g`; then three more frames, **each forced through a
    rebuild**, with no key and no append. The place is still `line = −1`, the
    marker is still drawn, and so is the row under it — the fixed-point
    property stated as a test. Without the forced rebuild this loop read the
    memo three times and asserted against a cached string: the gauntlet's
    first round deleted the `line = −1` convention, and all 47 scenarios and
    the fuzz passed.

38. **A motion while the file is gone leaves the reader where they were.**
    `u` `u`, the file removed, the poll noticing, then `u` again: not
    following, the anchor kept, the indicator counting the same place, and
    `follow === (lastScroll === 0)` holding.
39. **A reattach landing on the same shape does not wear the old frame.** A
    13 MiB line ahead of 400 short records, so one motion at the loaded top
    holds pages without adding a record (the line exceeds the attach window
    plus one motion's 8 MiB budget — a 1.3 MB line was crossed in one press
    and reached byte zero, which is a different shape); 400 more written
    behind the parked cursor; a resize; a key. The frame is of the
    reattached tail. Fails with the memo's `attachments` term removed.

40. **A rewrite detected while paging cannot leave the pane following with
    pages held.** 1300 padded records; `u` `u`; the file replaced by 1400
    different ones; `g`. The reattach happened inside `g`'s paging; the frame
    is not following-with-pages; `g` landed on the new file's start; the
    child's next line arrives after `G`.
41. **A poll between the frame and the key does not turn up into down.**
    Anchored; five records appended and consumed with no frame drawn; `K`.
    The top row moves up by at most one record, never down. At `48d8c45`:
    45 → 50. The second review showed the first two assertions were satisfied
    by a `K` that did nothing (an `anchorOffset` of zero passed); it now also
    asserts the place moved — one row up within the record, or into the one
    above — and the top row changed.
42. **A frame is never blank below a conversation that could fill it.**
    Expanded tool groups, three rows up, `x`: the pane is full and shows the
    tail including the reader's record. Then the terminal grows 40 → 60 rows
    under a place: full again.

43. **Two presses in one debounce that reach the tail land there with a
    read.** Pages held; `d` a frame at a time to within two presses of the
    tail; a record appended behind the parked cursor; `d` `d` with no frame
    between. Following, pages released, and the parked line already on
    screen. Fails with `reachesTail` put back on the memo rule.
44. **A search landing survives a poll inside the debounce.** Search for
    MESSAGE-42; five records appended and consumed before the frame; the
    match is on the top row. Fails with the landing put back to an absolute
    count.
45. **A frame that ends following ends without pages, even one that could
    not build.** `u` `u`; the file replaced by a larger one; `g` (reattaches
    and holds pages on the replacement); the file renamed away; the frame:
    "no longer on disk", following, **no pages**. Renamed back, the child's
    next line arrives. Fails with the `render` release removed.
46. **A page up lands exactly a page above, on a frame with the marker row
    in it.** Twenty records; a forward line the pane gives up on, so the
    marker has something to say without a truncated head; a search landing on
    MESSAGE-8; `PgUp`. The window's offset in the whole conversation — laid
    out by the builder itself at the pane's width — is exactly a page less
    than before. Pins the marker's shift of every span by one for a place
    that is not the first span, which scenario 37 does not reach; fails with
    non-first spans shifted by two, a mutation the reviewer showed passed
    everything else.

47. **A key inside the debounce after a search landing moves from the
    match.** From the tail, search then `d` with no frame between: not the
    tail, a few records below the match. Then `J`: the match's own group.
    From a place near the tail, search then `x`: the match still on screen.
    Before the fix the first landed on the tail with the jump discarded.
49. **A frame whose own release outdated it is not cached.** The zero-row
    shape past the reach ceiling: `g`, and the build reaches the tail and
    releases inside itself. The rows drawn describe the tail that had the
    pages, so they say `y copies the path`; the frame keeps no cache of
    itself, and the next one offers the page the tail now allows. Fails
    without the drop.
50. **A height change makes the last frame's count untrustworthy for a
    landing.** A place with the count current, then `x`, then a `d` that would
    reach the tail under the old heights. The place survives. Catches both of
    the fallback's surviving mutations — ignoring `frameStale`, and `x`
    clearing the memo without marking the count stale.
48. **An entry the pane gave up on reaches the marker without a keypress.**
    Four records, so the window reaches the oldest and a marker can be drawn
    at all; five 1 MiB appends with no newline, each poll returning false and
    clearing no memo; one render, which must admit the entry. Fails with the
    cache's `skippedEntries` term removed.

IV-0003 scenario 12 (`a conversation that draws no rows cannot park the tail`)
covers the zero-row clamp against the anchor unchanged, and passes — the
release now happens in the builder-reported branch instead of the old clamp.

### Fuzz (`npm run fuzz:session-view`)

Five invariants added: following is exactly having nothing below the frame; an
anchor names a resident record; an append does not move a reader who has
stopped; a motion is answered by exactly one frame; and **a re-resolved frame
is the same frame** — this document's fixed-point claim, executable. Plus the
`poll` action that makes the third reachable.

The last two came from the gauntlet's first round. The re-resolve forces a
rebuild on every anchored step and checks that the place, the scroll and every
line come back identical; an unchanged memo is a hit by definition and proves
nothing, which is precisely how scenario 37 passed with the marker convention
deleted. It catches that mutation 22 times in 20 seeds. Its one trap, hit
while implementing it: the append check's coverage counter reads "was this
frame rebuilt", so capturing the bookkeeping before the forced rebuild made
every anchored step look rebuilt and put the honest 62 back up to 843 — the
same false coverage two earlier rounds were spent removing. The bookkeeping is
recorded after the re-resolve.

Not shipped, on the round-1 reviewer's own advice: an independent
rebuild-and-compare check (needs the pane's chat width, its memo height and an
exactly equivalent options object, and caught nothing the re-resolve did not)
and `memo.scroll === lastScroll` (set in the same block; never fired in
60 × 500).

Measured on the final source, after every round:

| | default (60 × 250) | deep (200 × 500) |
|---|---|---|
| result | clean | clean |
| `anchored` | 4,119 | 28,986 |
| `appendHeldAPlace` | 62 | 460 |
| re-resolves checked | 4,119 | 28,986 |
| `historyLoaded` / `tailPaused` | 717 / 603 | 4,704 / 4,178 |
| `capped` / `omissionMarker` | 107 / 155 | 548 / 742 |

`appendHeldAPlace` is the honest answer to whether the append check has teeth
— **and it took three versions to become one.** The first compared `frame[2]`
of the whole panel: `render` returns the panel — border, stats strip, list and
chat side by side — and its third row is the stats strip, which an append
never changes; it passed 906 times. The second compared the window's own first
line, but only when the anchor was *unchanged*, so a builder that drifted and
reported the drifted place was never looked at — the adversarial reviewer
injected a one-row drift and 20 × 250 stayed clean — and it counted a memo
compared with itself as coverage, because a write the tail has not consumed
rebuilds nothing: 681 of its 834 "hits" were that. The third asserts the
**place itself** — record and line — after an append-only step whenever the
held record is still resident, then the row under it, and counts only frames
that were rebuilt. The same injected drift now fails 16–17 times in 20 seeds.
The third version also exempted frames whose `atOldest` flipped, reasoning
that the marker row and the trailing-blank pop are a legitimate one-row
shift; the reviewer measured the exemption over 30,000 steps — it fired ten
times and excused nothing, and dropping it stayed clean — so it is gone. An
exemption that never bites costs coverage and proves the reasoning behind it
was never tested. Sixty-two is small; the scenario suite carries this
invariant (30, 31, 34, 41), and a small honest number beats a large one that
cannot fail. IV-0003 recorded the same lesson about its fuzz's
first two runs; the argument for keeping the fuzz is unchanged: the assertions
need the scrutiny their subject gets.

The fuzz also gained a `rewrite in place, large` shape (4 MiB, rare), because
its rewrites were all under the attach window and no page could ever be held
after a reattach — the shape scenario 40 needed was unreachable.

The fuzz also found the one defect this implementation shipped and fixed: a
`scrollRequest` left set by a frame that returned before composing the
conversation (`follow=false lastScroll=0`, reached through a scope toggle that
left nothing selected). Invariant 10 and the clear in `render` are its fix.

### Measured, before and after

`before` is the worktree at `6f6a143`, this branch's parent, with the same
script. Node 26, this machine. The real session is 50.1 MiB — the same one
IV-0003 measured — read only, through a synthetic `status.json` pointing at
its path. The frame cost is a synthetic 400-record session with five records
appended and consumed before each timed frame, 40 rounds; three repeats of the
whole script are shown as a range because one run does not separate 2.4 from
2.5 ms.

| | before | after |
|---|---|---|
| frame while stopped, 400 resident, appends landing (median) | 2.44 – 2.52 ms | 2.19 – 2.75 ms |
| same, worst of 40 | 4.9 – 7.7 ms | 5.1 – 6.9 ms |
| `g` on the 50.1 MiB session, cold | 1598 ms | 1559 – 1595 ms |
| `g` warm, memo valid | 1.5 ms | 1.5 – 1.6 ms |
| `g` warm, frame rebuilt from a warm cache | — | 3.7 – 3.9 ms |
| search jump at that depth, cache warm from `g` | 15 – 17 ms | 15 – 18 ms |
| `G` back to the tail | 2 ms | 2 ms |

The "after" column was re-measured after the walk change (scenario 42's fix)
and again after the second round (relative requests, the search landing, the
`render` release): the frame while stopped is 2.24 – 2.56 ms, `g` cold
1549 – 1595 ms, warm 1.5 ms / 3.8 – 4.1 ms rebuilt, the jump 17 – 18 ms, `G`
2 ms — unchanged throughout. The first version of
this table called the jump "cold"; after `g` every record it walks is cached,
and the reviewer's 1.8 ms cold-jump figure is not in tension with these. The
"warm" row was one number; the reviewer measured 3.3 ms and this measured 1.5,
because one rebuilt the frame and one did not. Both are now stated.

Unchanged, which is the expected result and the reason the resolve was allowed
to move into the builder: the anchored walk visits at least the records the
scroll-based walk did — through the anchor, then until the window fills — from
the same per-record cache.

**400 resident is the worst case, not a middling one.** Holding a place makes
the walk proportional to the reader's distance from the tail, which grows as
the child writes — so the number that matters is the walk with appends
landing. Appends only land when no history pages are held (IV-0003 parks the
forward cursor otherwise), and a resident set above 400 records requires those
pages. So "appends landing" and "more than 400 resident" are mutually
exclusive, and the row above is the ceiling rather than a sample.

Reproduction: recreate the script from the shape in the drift probe above with
the three measurements (frame-during-append, `g` cold/warm, search jump),
`git worktree add <dir> 6f6a143`, symlink `node_modules`, and run it in both
trees against a session over 30 MiB from `~/.pi/agent/sessions/`.

### Through a real pi, in tmux

The harness drives the real component, but not pi's overlay, pi's terminal, or
the 500 ms timer on a real clock. `pi 0.85.1`, a 160×44 tmux pane, the
extension installed with `pi install <repo> -l` into a scratch project, and a
synthetic run under the real `async-subagent-runs` root — so no child was
spawned and no tokens were spent. Records appended from the shell between
captures.

| step | top row | indicator |
|---|---|---|
| `g` | MESSAGE-0 | ↓ 146 newer lines |
| +5 records | MESSAGE-0 | ↓ 161 |
| +5 records | MESSAGE-0 | ↓ 176 |
| +5 records | MESSAGE-0 | ↓ 191 |
| `G` | (newest) MESSAGE-74 | none |
| `u` `u` | MESSAGE-52 | — |
| +10 records | MESSAGE-52 | ↓ 64 |
| `G` | (newest) MESSAGE-84 | none |

Reproduction: create the run directory under
`$TMPDIR/pi-subagents-uid-<uid>/async-subagent-runs/<name>/status.json` with a
`cwd` that is the scratch project's **resolved** path (`pwd -P` — on macOS
`/tmp` is a symlink and the scope filter compares the recorded cwd, which cost
one confused capture), `f` to widen to project scope, `r` to rescan. Delete
the run directory afterwards: it is inside the root the user's own hub scans.

### Probes kept for their answers

Not committed; recreate from the drift probe's shape. Each answered a question
the design could not answer by reading.

- **A — `g` on a paged session (700 records, 4 KiB padding).** Top row 0,
  marker absent because it reached byte zero, count frozen at 2078 with
  `tail paused`, all of it unchanged across an append. This is the case where
  IV-0003's parked cursor already prevented the drift, and it is why the
  defect is a small-session one.
- **B — the count climbs (60 records).** 158 → 173 → 188 across two appends
  with the top row on 0, then `d` to the bottom resumes following on the
  newest record.
- **D — the trim (400 records).** Top row 0 → 50 with the marker appearing,
  still not following.
- **E — the rewrite (60 → 30 records).** `attachments` 1 → 2, the anchor given
  up, the new file's newest record drawn. Also the probe that showed the pane
  only notices at the frame: reading the fields before rendering shows the old
  place, which is what a `requestRender` the host has not answered yet means,
  and what scenario 36 had to be written around.
- **The ceiling (2600 records, 3 KiB padding).** `g` lands on the marker row
  with `line = −1` and holds it across three further frames. Without the
  `−1` convention the marker fell off the screen one frame after `g`.

## Review plan

The change touches `scrollChat`, the render clamp, `jumpToMatch`, and the
`g`/`G` handlers — four of the places IV-0003's five gauntlets found defects
in — so it goes through the same gauntlet: three passes, escalating models,
differentiated angles on the third (state machine; builder; every claim the
footer and marker make), with the fuzz extended first so the reviewers have
its coverage report to argue with.

### The four questions, answered against the implementation

Answered here so a reviewer starts by attacking an answer rather than
rediscovering the question. Each is the kind that turns out to be wrong, so
each says what it rests on.

**Is there a path that sets `follow` without clearing the place, or clears the
place without releasing pages?** `follow` is a getter over the two position
fields, so the first half cannot happen by construction. As for the second:
after the first round the answer below stood on the builder's tail branch, and
the second round found two frames with no tail branch — the file gone, or the
row's `sessionFile` gone, inside the debounce after a paging reattach — so the
guarantee moved to `render` (scenario 45); what follows is kept as the history
of the argument. Every path that
clears a place releases or has nothing to release: the width change, `G`,
`scrollChat` reaching zero and `jumpToMatch` landing on the tail all call
`releaseHistory` (via `returnToTail`); the builder-reported tail branch calls
it **unconditionally**; `select` and `attachTail` discard the whole
`SessionTail`. The first answer here said the attachment-change reset "cannot
need to, because an attachment change *is* a release" — `attachments` is
incremented in the block of `poll()` that sets `historyPages = 0`. **That was
wrong**, and the adversarial round showed why: `loadOlderPage` reattaches
inside its own loop and then keeps paging the *new* file, so pages can be held
under an attachment change. The reset now releases unless it keeps an absolute
request for the frame to answer, and the tail branch releases regardless.
Scenario 40. The fuzz's "following must never hold pages" had run clean across
200 × 500 steps because none of its rewrites exceeded the attach window.

**Can the anchor name a record whose group renders zero rows?** Not from the
pane, which only ever stores an anchor the builder reported, and the report
requires `span.start <= windowStart < span.end` — impossible for an empty
span. If one arrived anyway, the resolve clamps `line` into `[−1, 0]` and
lands on the first row below the empty group. So the answer is "no, and it is
handled": the guard is defensive rather than load-bearing, which is worth a
reviewer checking, because the zero-row shape is exactly IV-0003's known
limitation and it does occur.

**Does a group that shrinks below `anchor.line` leave the viewport above the
group?** No. `clamp(anchor.line, −1, max(0, height − 1))` keeps the row inside
the group, or on the marker above it, and the frame reports the clamped
position back so the next frame resolves without clamping. Scenario 33
exercises the shrink through `x`; scenario 34 exercises the grow, which is the
direction that moves lines *into* the anchor's own group.

**Is the attachment counter enough to tell a trim from a reset?** It
increments in exactly one place — the reset block in `poll()` — and that block
is the only code that clears `records`. `releaseHistory` reaches it through
`started = false; poll()`, and so does `loadOlderPage`'s identity-mismatch
path; the 400-record trim splices instead and correctly does not touch it. The
one gap by construction: a *new* `SessionTail` restarts the count at zero, so
a stale anchor could collide with a fresh tail's first attachment — except
`attachTail` gives the place up in the same breath, which is scenario 19's
rule and the reason it exists. Scenario 36 pins the rewrite half.

## Revision notes

- Created from a UX report ("after `g`, the view keeps shifting down as the
  subagent logs") and a headless reproduction that showed the same drift for
  every scrolled-back position, not only `g`.
- Implemented. Three decisions moved during implementation, and one defect was
  found by the harness rather than by reading:
  - **The resolve moved into the builder**, which this document had listed as
    an optimisation to consider and which turned out to be the only correct
    place: resolving outside it is off by the marker row and the popped
    trailing blanks, which is a smaller drift than the one being fixed and a
    harder one to see. Moving it in is what makes append invariance exact and
    the resolve a fixed point.
  - **`line = −1` names the marker row**, a convention this document did not
    have. Without it the row that admits there is more above fell off the
    screen one frame after `g` — IV-0003 invariant 4, broken by the fix to
    something else.
  - **`chatScroll` became two fields, not zero.** A motion is a quantity that
    only a frame can place, so `scrollRequest` carries it for exactly one
    frame and `lastScroll` carries what the last frame resolved, which is what
    a delta is measured against and what the indicator counts. `follow` is a
    getter over having neither.
  - The fuzz found a `scrollRequest` that outlived its frame when the pane
    returned early with nothing selected, which is invariant 10 and a one-line
    clear in `render`.
- One limitation recorded rather than fixed: a reader standing on the oldest
  record of a session pinned at the 400-record cap is standing on records the
  trim is dropping, and moves to the oldest one left. Both alternatives are
  the failures IV-0003 measured.
- Reviewed once, cold, by a second model reading the committed diff against
  this document. Four findings, all fixed, two with new fixtures:
  - **The fuzz's append invariant was vacuous** — it compared the panel's
    stats strip. Corrected to the window's own first line; the numbers in the
    Fuzz section are from the corrected check.
  - **A motion dropped the anchor before the frame answered it**, so a frame
    that could not answer left the pane following with a stale indicator.
    The anchor is now kept in flight. Scenario 38.
  - **The memo key could not see a reattach** that landed on the same count
    and truncated head. `attachments` joins the key. Scenario 39, whose
    fixture needed a 13 MiB line to hold a page without a record.
  - The search jump's tail landing cleared two of the three position fields;
    it uses `resetChatPosition` like every other path now. Harmless in
    practice because that frame always rebuilds, and not worth a fixture.
- Adversarial round, a second model reading the committed branch cold in its
  own worktree with orders to prove every finding by running code. Five
  findings, all reproduced here before being acted on, all fixed, three with
  new fixtures and one with the fuzz reworked:
  - **A rewrite detected inside `loadOlderPage` left the pane following with
    pages held** — the frozen transcript. Absolute requests survive the
    attachment reset; the tail branch releases unconditionally. Scenario 40.
  - **A poll in pi's render debounce turned "up one" into a jump down** by
    the records it had consumed. Motions are relative to the place; the
    builder walks for the rows they ask for. Scenario 41.
  - **The anchored walk under-filled the pane** after `x` collapsed the
    groups below the reader or the terminal grew: twelve rows of twenty-two,
    following. The walk fills the window. Scenario 42.
  - **The fuzz's append invariant could not see a drifting builder** and 82 %
    of its teeth count compared a memo with itself. It asserts the place now
    and counts rebuilt frames only; an injected drift fails 16 × in 20 seeds.
  - The indicator printed under "no longer on disk". Suppressed; the place is
    kept. Scenario 38.
  Also from that round: the search-landing wording ("foot" → top row), the
  false "an attachment change is a release", the "same records" claim, the
  warm-`g` and "cold jump" labels, and `AGENTS.md`'s "fifteenth". The
  reviewer's numbers (drift table, `g` cold, `G`, no cost regression)
  reproduced this document's.
- Adversarial round two: the same reviewer, against the fixed commit, with
  the four questions. Four findings and four answers, all acted on:
  - **A held `d` reached the tail through the builder** and released without
    reading (answering Q2: the memo is cleared by a keypress, not only by a
    poll or `x`; the justification "a stale frame means a poll just
    consumed" was false). `frameStale` replaces the memo rule. Scenario 43.
  - **The search landing's race put the match off the screen** at two
    appended records, under `match 1/1` — pushback on what this document had
    accepted. The landing is a place now. Scenario 44.
  - **Invariant 11 was pinned by nothing** — reverting the unconditional
    release passed 42 of 42 — and (answering Q1) two non-building frames can
    end following with pages held, one of them for ~5 s. `render` releases on
    every frame that ends following. Scenario 45.
  - **Scenario 41 passed against a motion that did nothing.** It asserts the
    place moved now.
  - Q3: the walk's over-walk is bounded, measured at 11 rows worst over 13,923
    builds. Q4: the fuzz's `atOldest` exemption fired ten times in 30,000
    steps and excused nothing; dropped. And a mutation the reviewer showed
    passed everything — the marker shifting non-first spans by two — now has
    scenario 46.
  - Two hypotheses left as noted: a `d` whose `from` record is trimmed inside
    the debounce lands at the top (the accepted trim jump, one frame early);
    the tail-landing check is one row off if the `reason` row appears
    between frames while the memo lives (cosmetic).
- **Gauntlet round 1** — the prescribed `pi-subagents` reviewer, at the
  cheapest tier (`opencode-go/deepseek-flash` at max thinking; `AGENTS.md`
  names `deepseek-v4-flash`, which the installed catalogue has moved past).
  No defect in the code. Two in the harness, both assertions that could not
  fail, found the way this brief asked for: by mutating a decision this
  document calls load-bearing and watching all 47 scenarios and the fuzz pass.
  - **Scenario 37 asserted against the memo.** Rendering three times reads the
    cache three times, so the resolve it exists to exercise never ran; the
    `line = −1` convention could be deleted outright. Each frame is forced
    through a rebuild now, and the place is asserted, not the marker's text.
  - **Scenario 33 could not tell "at the top" from "on screen".** With the `x`
    snap deleted the reader lands four rows into expanded output with their
    record above the fold — still drawn further down, so it passed.
  - Docs: IV-0003's superseded note (mine, written before the work) described
    the pane-side resolve that was tried and abandoned; the README did not
    name the trim limitation.
  - In discussion it argued the marker case belongs in the scenario suite
    rather than a new fuzz shape — on a capped session the marker anchor names
    the front record, which the trim always eats, so the append check's
    exemption applies every time and no writer shape can change it — and
    recommended the re-resolve invariant above, with the spec it had already
    debugged. Both accepted.
  - Its own checks that held: the builder's resolve over 75,360 generated
    builds, the state machine under its fuzz plus four added invariants at
    60 × 500, and a per-frame `groupLines` count showing no cost regression
    against the parent commit (following 8/8, two half-pages up 15/15, `g`
    400/400, `g` with appends 400/400).
- **Gauntlet round 2** — the same stock reviewer at the middle tier
  (`gemini-ws/vertex_ai/gemini-3.8-flash` at high thinking, for `AGENTS.md`'s
  `gemini-3.7-flash`). No defect in the code, and the sixth assertion that
  could not fail.
  - **Scenario 31 claimed two presses before one frame land where two presses
    land, and asserted only that the result was "inside the conversation".**
    Dropping the second press's motion left it passing. It now builds the
    reference in its own pane — two presses with a frame between each — and
    asserts the two are the same row. Three accumulation mutations fail it.
    Worth recording precisely: the reviewer reported the suite as blind to
    this, and it is not — scenario 43 catches the plain form through the tail
    landing. The finding survives because an *upward-only* version of the same
    mutation passes 47 scenarios and 30 × 250 fuzz steps, which is the version
    scenario 31 is the only possible home for. Put to the reviewer, it agreed:
    it had run its standalone probe and inferred the suite's result rather than
    running it. Its report listed the suite command without its output, which
    is what gave it away — the same shape as IV-0003's "pi handles it", a claim
    measured on one path and generalised to the rest.
  - Its closest near-miss, asked for directly: whether the trailing-blank pop
    could drop `all.length` below the viewport while the marker is present and
    make `line = −1` jitter by a row between frames. It probed the sweep and
    discarded it, which agrees with round 1's 75,360-build result and with
    the re-resolve invariant now in the fuzz.
  - Docs: the resize non-goal above, and a contradiction the previous commit
    had introduced between this document's header and its closing line.
- **Gauntlet round 3** — the stock reviewer at the top tier
  (`openai-ws/gpt-5.6-sol` at high thinking), briefed to spend its budget
  mutating every decision this document calls load-bearing and to report each
  mutation that survives both harnesses. No defect in the code; two unpinned
  claims, both in memo-key terms added here on an earlier reviewer's
  *hypothesis* rather than on a reproduction, which is the lesson.
  - **`skippedEntries` was load-bearing and pinned by nothing.** A poll that
    gives up on a forward line bumps the count and appends nothing, so it
    returns false and clears no memo, and the pane goes on claiming the
    conversation is whole — invariant 6, through the one door the key had left
    open. Scenario 48; it fails with the term removed. My first attempt to
    reproduce it failed because the fixture was too long to draw a marker at
    all, which is worth recording: the marker needs the window to reach the
    oldest record.
  - **`historyCapped` was pinned by nothing and is now gone.** It is
    `truncatedHead` — already in the key — and a history budget that only
    grows inside `loadOlderPage`, whose two callers clear the memo, and only
    zeroes where the attachment changes or the memo is written afterwards. The
    reviewer could not make it differ; nor could a fuzz invariant comparing the
    marker's next-move clause against the tail's state over 120 × 400 steps
    with the term removed. A key term nothing can make differ cannot be
    justified, so it goes rather than gaining a fixture it does not deserve.
  - Docs: this document claimed both terms could change through a non-appending
    poll. Only `skippedEntries` can.
- **Gauntlet round 3, fallback challenge.** Round 3's child had completed and
  was not resumable, so the prescribed exchange ran as a same-tier fallback —
  a fresh `gpt-5.6-sol` at high thinking, given two questions rather than a
  review. Recorded as a fallback, not as the original reviewer answering.
  - **It broke this document's argument for deleting the `historyCapped` cache
    key** — with a reproduction, which is the standard this initiative holds
    itself to. On the zero-row shape past the reach ceiling, the build reaches
    the tail and releases *inside itself*: the rows it drew describe a tail
    that had pages, so the marker offers the handoff, while the tail a moment
    later allows a page.
  - The fix is neither restoring the key nor keeping the ordering. The rows
    are drawn and **not cached**: a frame whose own release outdated it keeps
    no memory of itself, so the next frame redraws from what is true.
    Restoring the key would not have helped — the key is captured after the
    release, so it would have matched — and the reviewer's own sweep confirms
    it: adding `historyCapped` back passes both harnesses because it only adds
    invalidation. The correction used to depend on the indicator row changing
    the viewport height on that transition, which is luck rather than a rule.
    Scenario 49.
  - **The mutation sweep the round-3 brief asked for, done breadth-first**: 20
    decisions mutated, each run against both harnesses. Seventeen were caught.
    Three survived, and two were real: ignoring `frameStale` in the
    keypress-time tail landing, and `x` clearing the cache without marking the
    count stale. They are the same decision — whether the last frame's count of
    what is below it can still be trusted — and scenario 50 pins both. The
    third "survivor" was adding `historyCapped` back, which is the confirmation
    above rather than a finding.
  - Also shipped from this round: a fuzz invariant that the marker offers the
    move the tail actually allows, which is honest labels (AGENTS.md 6) stated
    executably.
- Adversarial round three: the same reviewer, against the round-two commit,
  asked only what it could break in the round-two changes. One finding, in
  those changes: the keypress-time tail landing and the `x` re-base assumed a
  pending relative request was measured from the frame's own anchor, and the
  new relative search landing is not — `d` in the debounce after a search
  discarded the jump onto the tail. Both now apply only when the pending
  `from` is the anchor. Scenario 47, shown failing first. The reviewer also
  confirmed the raw-versus-builder disagreement in the search landing's tail
  decision predates the relative landing (recorded above, not fixed), and
  found the `frameStale` sites and the `render` release otherwise sound.
- The gauntlet is complete: three rounds against the escalating tiers the
  installed catalogue provides (`AGENTS.md` names `deepseek-v4-flash`,
  `gemini-3.7-flash` and `gpt-5.6-sol`; the first two have moved on to
  `deepseek-flash` and `gemini-3.8-flash`), each with a discussion pass, the
  third as a fallback challenge because its child could not be resumed.
  **No gauntlet round found a defect in the code.** All four rounds found
  defects in the harness or in this document: four assertions that could not
  fail, two unpinned decisions, one cache key that was load-bearing and
  unpinned, one that was not load-bearing at all, one argument in this
  document that was wrong, and several sentences that described what was tried
  rather than what was built.
