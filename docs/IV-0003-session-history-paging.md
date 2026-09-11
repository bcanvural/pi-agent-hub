# IV-0003 — Session History Paging

**Status:** implemented; gauntlet complete  
**Review status:** design: reviewed against PR #1 (see Evidence); implementation: five adversarial gauntlets. Twenty defects found and fixed; two findings refuted with evidence; one limitation accepted and documented (see Gauntlet).  
**Root:** this document  
**Scope:** the chat pane's reach into a child's session file before the retained tail

## Intent

Let a reader scroll further back than the newest 4 MiB / 400 records of a
child's session without turning the pane into something that holds a session
in memory, evicts records under a reader, or grows a second scroll model.

This initiative exists because PR #1 (`feat: page backward through complete
child sessions`, by @xuedaqiang) showed the capability is wanted and showed,
by its failure modes, which shape it must not take. It consumes
[DC-0001](DC-0001-agentic-workspace.md) and leaves the roster work in
[IV-0001](IV-0001-agent-hub-hierarchy.md) untouched.

## User outcome

A reader can:

- scroll up past the retained boundary and see older conversation arrive one
  page at a time, in the same bottom-relative pane they were already using;
- press `g` repeatedly to walk back a page at a time;
- see honestly where the loaded history ends: "more above, scroll up" versus
  "not loading more here — `y` copies the path, read it in pi";
- return to the live tail with `G` (or by scrolling down to it) and get back
  exactly today's bounded, following pane — nothing kept, nothing frozen;
- keep searching a live child while it speaks; matches are not wiped by the
  child's own appends.

## Context and important facts

- The pane renders a window, not the session (`buildChatWindow` walks
  newest-first and stops). Per-frame cost is therefore O(records between the
  viewport and the tail), walked from a per-record render cache. Raising the
  number of resident records raises the worst case of that walk and of a cold
  search jump (`bottomOffsetOfRecord`), which main measured at ~1.3 ms/record
  on a real session. Every cap below is chosen against that number.
- `SessionTail` attaches to the newest 4 MiB (`MAX_TAIL_BYTES`) and keeps the
  newest 400 message records (`MAX_RECORDS`). Records trimmed by the 400 cap
  can sit *inside* the 4 MiB that was read; paging must be able to reach them,
  so the tail must know the byte offset of its earliest retained record — not
  just the byte where its initial read began.
- A backward page ends at a known line start, so its last byte is a newline.
  Its first line is usually partial (it began before the page). Re-reading
  that line whole with the next page is correct and needs no carry buffer: a
  line that is not complete within one page is at least a page long, and a
  page-sized JSONL line is oversized by definition and skipped.
- The session file is written by another process (AGENTS.md invariant 7). A
  same-path rewrite is detected by inode/birthtime identity, size shrink, and
  the 64-byte anchor before the forward offset. A same-size in-place rewrite
  of bytes inside already-loaded history is *not* detected until the tail
  anchor moves; that is the same class of gap main already accepts for the
  4 MiB window and is a non-goal here.
- `y` already copies the session path. Deep reading of a huge session belongs
  in pi (`pi --resume` / the file itself), and the pane should say so at the
  point where it stops paging.

## Working decisions

### History is a scroll-time transient, released at the tail

Pages accumulate while the reader is scrolled up and are dropped the moment
the reader returns to the live tail — by `G`, by scrolling until the
bottom-relative offset is 0, by a search jump that lands there, or by the
width change that already yanks the pane to the tail on a resize.

`releaseHistory()` only marks the attachment stale (`started = false`) and
forgets the page bookkeeping; the reattaching read belongs to whoever wants it
promptly. Input handlers call `poll()` straight after, because `G` means "show
me the tail now". The resize path does not, so a drag never pays a read per
column — the 500 ms timer catches it. This is what keeps `render` free of I/O.

Consequences that follow from this single rule: nothing is ever evicted under
a reader, so there is no frozen tail and no false bottom; following a live
child costs what it costs today; memory is bounded and does not outlive the
scroll; no epochs are needed to reconcile hub state with the tail.

### The forward cursor parks while pages are held

Records are contiguous, so a bounded resident set can only drop from one of
two ends, and while history is loaded both ends are wrong: the front is the
history the reader is looking at, the back is the live conversation. The third
option is not to consume at all. While `historyPages > 0`, `poll()` still
stats, still checks identity and the anchor, and still resets through a
rewrite — it just does not advance the offset. No byte is skipped, so the
release reattaches to a file it never misread.

This is only sound because holding pages implies not following: reaching the
tail is exactly what releases them. Every path that sets `follow` releases
first, which is why the search jump and the resize path release too.

The cost is that the `↓ N newer lines` count stops growing while the reader
reads. The pane says `tail paused` next to it rather than letting one number
mean two different things depending on hidden state.

### One scroll model: bottom-relative

**Superseded in part by [IV-0004](IV-0004-content-anchored-scroll.md).** The
one-builder half stands; the position half does not. A distance from the
bottom is moved by every append, so a reader who pressed `g` on a fully
resident session watched the first record slide out the top (measured there).
Position becomes a record plus a line within it. The newest-first walk stands;
the rest of this paragraph was written before the work and is wrong about it.
The resolve lives *inside* `buildChatWindow`, because a position computed
outside it is off by the marker row and the trailing blanks the window pops;
the builder gained the anchor inputs, the anchor and scroll outputs, and a new
stopping rule; and the render clamp below is gone from the pane, which is what
the builder now owns.

`chatScroll` stays "lines up from the newest". There is no top-anchored mode
and no second window builder. Loading a page makes the walk go further; the
existing render clamp (`maxScroll = atOldest ? linesKnown - viewHeight :
chatScroll`) converts "as far as possible" into the exact offset, as today.

### One page per user action, in the input handler

- Scrolling up (`K`, `u`, `PgUp`) when the last built window was `atOldest`
  and the tail still has bytes before its head loads **one** page
  synchronously (≤ 1 MiB read + parse, ~5–15 ms) and invalidates the memo.
  Key auto-repeat pages smoothly; render stays a function of state and never
  performs I/O or schedules itself.
- `g` goes to the start of the conversation in one press: it loads until the
  head reaches byte zero or the ceiling stops it, then jumps. Every motion is
  bounded and the tail refuses once it is done, so it terminates. What it costs
  is the walk afterwards — 1.6 s on a real 50 MiB session, 2 ms warm — and that
  is the one key whose whole meaning is "all the way". Scrolling still moves
  one motion at a time, so the pause cannot happen anywhere else. Never a
  render loop.

### Caps, and what the marker says when they bind

- `HISTORY_PAGE_BYTES = 1 MiB` — one read
- `MAX_HISTORY_RECORDS = 1600` — how far back a reader may go
- `HISTORY_STEP_BYTES = 8 MiB` — the most one motion reads looking for records
- `MAX_HISTORY_BYTES = 64 MiB` — the most one attachment ever reads backwards

**Reach is counted in records, never in reads.** The ceiling is the walk:
reaching the oldest loaded record renders everything between it and the tail,
measured across the largest real sessions on this machine at 0.32, 0.67 and
1.41 ms per record. Bytes bound the I/O of one keypress and of one attachment;
they do not decide how far back a reader may go.

Counting reads was the first design and it quietly punished the sessions this
exists for. A page landing inside a record larger than itself yields nothing and
still spent budget: on a real 50 MiB session six of eight reads returned no
records, so the reader got 69 records of history instead of the 1600 allowed.
With reach counted in records the same session gives 922 — its whole
conversation — in 14 keypresses, worst keypress 435 ms, worst single read 9 ms.

A motion reads until it has records to show rather than stopping after one read,
because crossing a large record takes several and a reader should not be handed
a keypress that did nothing.

The top marker is assembled from what is actually true, in one row: that the
conversation continues above (`earlier conversation omitted`), that a record
inside what IS shown could not be parsed (`N records too large to show`), and
which of `scroll up for more` / `y copies the path to read it in pi` the
reader can act on. It passes through `truncateToWidth` with every other row.

### A cached render is invalidated by its own inputs

Paging older records in can change which result a tool call id resolves to.
The cache entry therefore remembers the result objects that record's calls
actually drew, and a lookup compares them; a record with no calls costs one
length check. A global "the results changed" counter in the key would be
simpler to write and would evict every resident record every time any child
emitted any tool result — measured at 2.7 ms → 17.9 ms per frame for a
scrolled-back reader on the attempt that did it that way.

### `SessionTail` shape

New state: `headOffset` (byte offset where the earliest retained record's
line begins — before the first record after a mid-file attach, the byte after
the seam newline), `recordOffsets: number[]` parallel to `records`,
`historyPages`, `historyRecords`, `skippingOversized`, `oversizedSkipped`.
`truncatedHead` becomes a getter: `headOffset > 0`, so the marker that claims
history exists and the pager that goes and gets it read one number. No
parallel byte sizes, no resident-byte accounting, no result-map generations,
no epochs, no test hooks.

`loadOlderPage(): boolean` — true when records or `headOffset` changed:

1. Preconditions: started, file exists, `headOffset > 0`, not capped. Stat;
   on identity mismatch, size below the forward offset, or a failed tail
   anchor → `started = false; poll()` (history dropped with the reset) and
   return true.
2. `end = headOffset`, `start = max(0, end − PAGE)`; read `[start, end)`. A
   short read leaves state untouched and returns false (retry on the next
   request).
3. If `skippingOversized`: no newline in the page → `headOffset = start`,
   return true; else the oversized line began after the page's last newline →
   `headOffset = start + lastNewline + 1`, clear the flag, return true (the
   complete lines before it are read by the next page).
4. Otherwise `firstNewline = page.indexOf('\n')`. With `start > 0`: if there
   is no newline, or the only newline is the page's last byte, the page lies
   inside one line ≥ 1 MiB → set `skippingOversized`, `headOffset = start`,
   return true. Else parse complete lines in `[firstNewline + 1, end)` and
   set `headOffset = start + firstNewline + 1` (the partial first line is
   re-read whole next page). With `start === 0`: parse `[0, end)`;
   `headOffset = 0`.
5. Prepend the parsed message records and their offsets; `historyPages++`.
   If the record cap would be exceeded, keep only the newest records of this
   page that fit (history stays contiguous), set `headOffset` to the first
   kept record's offset, and mark capped.

`get historyCapped(): boolean` — `truncatedHead && (historyPages ≥
MAX_HISTORY_PAGES || records.length ≥ MAX_RESIDENT_RECORDS)`.

`releaseHistory(): boolean` — false when `historyPages === 0`; else
`started = false; poll(); return true`.

Forward `poll()` changes only in three places: the 400 trim also splices
`recordOffsets` and sets `headOffset = recordOffsets[0]`; the trim is skipped
while `historyPages > 0`; `acceptLine` records each line's start offset. The
skipped seam line after a mid-file attach sets `headOffset` to its end.

### Two standalone improvements lifted from PR #1

Landed as their own commits ahead of this work, credited to #1:

- cap a single forward read at `MAX_TAIL_BYTES` (`Buffer.alloc(Math.min(
  MAX_TAIL_BYTES, size − offset))`) — a delayed timer can find a huge delta
  and main allocates all of it at once;
- index tool-result owners in one forward pass during search instead of a
  reverse scan per hit.

## Invariants

1. Never crash the host: every `fs` call in `loadOlderPage`/`releaseHistory`
   is behind a catch; allocations are bounded by `HISTORY_PAGE_BYTES`.
2. Width discipline: both marker variants pass through `truncateToWidth`.
3. Cost tracks the viewport: idle and follow-mode cost are unchanged from
   main; the scrolled-up walk is bounded by `MAX_RESIDENT_RECORDS`; the cache
   key stays `{width, expanded, cwd}` and pending records stay uncached.
4. Honest labels: a truncated head always carries a marker; the marker
   distinguishes "scroll for more" from "capped"; no state shows a false start
   or false bottom; the live tail is never frozen.
5. Nothing is evicted under a reader. History changes only by user request
   (load) or on return to the tail (release) or on a detected rewrite (reset).
6. Search matches survive appends; only trimmed or released records are
   pruned, lazily, as today.
7. History with a hole in it does not read as history without one: a line no
   page could parse — longer than a page, or running past the head into bytes
   no page covers — is counted and named where the omission is named. The
   second case is the one that could otherwise reach byte zero and report the
   conversation complete while a record was dropped by both directions.
8. Reads only. No new write surface (AGENTS.md invariant 4).

## Implementation locations and consumers

- `src/session-view.ts` — `SessionTail` (`headOffset`, `recordOffsets`,
  `historyPages`, `skippingOversized`, `loadOlderPage`, `historyCapped`,
  `releaseHistory`, `truncatedHead` getter); `buildChatWindow` marker text.
- `src/hub.ts` — `scrollChat` (load on up at the boundary; release when the
  offset reaches 0), `g` handler (load when already at the oldest), `G`
  handler (release), width-change reset (release), nothing else.
- `scripts/test-session-view.ts` — standalone harness (below); `package.json`
  `test:session-view`; `tsconfig.json` includes `scripts`. The harness points
  `TMPDIR` at its own sandbox before constructing a hub, which moves
  `asyncRunsRoot()` with it — so hub-level scenarios run against synthetic runs
  without a dependency-injection seam existing in production for tests to use.
- `README.md` — key table (`g`: oldest loaded, again loads a page), one
  paragraph on paging and the caps; `AGENTS.md` — Commands (`npm run
  test:session-view`), Layout (`session-view.ts` pages history), invariant 5
  gains the "history is a scroll-time transient" sentence; `DESIGN.md` — one
  sentence in the chat-pane bullet.
- Consumers: `hub.ts` is the only consumer of `SessionTail`; `usage.ts` reads
  the session file with its own cursor and is unaffected.

### Known limitation: a conversation that draws no rows

When every resident record renders zero rows — a run of tool results whose
calls are not resident is the only way to get there — the pane has nothing to
scroll. The offset is therefore always zero, which is the same thing the pane
uses to mean "at the tail", so the clamp releases the pages the reader just
loaded and the next poll reattaches the bounded window. Paging reaches the
start, and half a second later the marker says there is history above again.

This is accepted rather than fixed. The two readings of a zero offset cannot be
told apart without a second notion of position, and the shape where they
diverge is the one where the pane has nothing to show either way: what is above
renders no rows, so holding it changes nothing a reader can see. Each frame is
honest about the records resident when it was drawn; only the sequence is odd.
The alternative — not releasing here — is the frozen transcript in
[the evidence table](#measured-against-the-implementation), which is a lie
rather than an oddity.

Reproduction: a session of 450 `toolResult` records with no resident calls;
`g` six times reaches 450 records with `truncatedHead` false; one 500 ms poll
later it is 400 records with `truncatedHead` true again.

## Non-goals

- A top-anchored scroll mode or a second window builder. (The builder half
  stands. The position half is revisited in
  [IV-0004](IV-0004-content-anchored-scroll.md): the non-goal was PR #1's
  second builder, not holding a reader's place by record.)
- Reaching byte zero from one keypress; paging driven from `render`.
- Keeping history resident after the reader returns to the tail; any
  residency budget beyond the caps above; eviction of newest records.
- ctime/mtime-based rewrite detection (metadata-only changes — chmod, xattr,
  `touch`, hard links — would reset the pane and drop the reader's place
  against a rewrite pi's writer does not produce).
- Head-seam anchors; per-record result generations; record epochs; test-only
  members on production types.
- Detecting a same-size in-place rewrite of bytes inside loaded history
  before the tail anchor moves.

## Evidence and reproduction

### Why this shape and not PR #1's

PR #1 (`16ff408`) was reviewed by driving `AgentHubComponent` through
`handleInput`/`render` with synthetic JSONL fixtures in `os.tmpdir()`, with
`npm run typecheck` and its own 21-scenario harness passing. Each finding is
the failure mode of a design element this IV excludes:

| Design element in #1 | Observed | Excluded here by |
|---|---|---|
| 64 MiB / 8192-record residency, newest-first eviction | after `g` then `G` on 7900 records, the child writes past 8192: pane frozen at record 8191 while the file reaches 8219, row says running, no indicator | release at the tail; no eviction |
| `recordsEpoch` bump on every front trim, hub wipes search on epoch | live child at 450 records: `/MESSAGE-4` → 50 matches → one append → 0 matches; `n` dead | no trim while history loaded; lazy pruning kept |
| global `resultGeneration` in the render-cache key | scrolled-back render 2.7 ms warm → 17.9 ms after one tool result; 404 ms at 5000 records | cache key unchanged |
| `bottomOffsetOfRecord` over 8192 resident records | search jump 60 ms on the 400-record attach → 1177 ms after `g` (light records) | `MAX_RESIDENT_RECORDS = 2000` |
| top-anchored builder without markers; index-anchored position | paused `g` shows record 128 at row 0 with no marker and `K` loads nothing; eviction leaves a false bottom at 8191 of 11999; a live trim snaps a reader from record 15 to 10 | one bottom-relative builder with markers |
| retention | 57 MiB / 7000 records: +60 MB heap after `g`, unchanged after `G` | release at the tail |

Reproduction: check out `16ff408` in a worktree, symlink `node_modules`, and
run the scenarios above as a standalone script against `AgentHubComponent`
with a stub `tui` (`{ terminal: { rows: 40 }, requestRender() {} }`), a stub
theme, a synthetic `status.json` under a temp `runsRoot`, and `handleInput("f")`
to enter project scope. Timer-driven polls need a ~650 ms wait
(`TAIL_POLL_MS = 500`).

### Harness (`npm run test:session-view`)

Eleven scenarios, synthetic fixtures only, each cleaned up in `finally`:

1. A 6 MiB session pages back to byte zero; ids are contiguous across every
   seam, with nothing dropped and nothing handed back twice.
2. Records dropped by the 400-record cap — which sit *inside* the bytes the
   attach already read — are reachable exactly once.
3. Forward hostility: a malformed line, and a UTF-8 code point split across
   two appends landing exactly once.
4. A line longer than a whole page is stepped over, counted, and named; the
   records on either side of it survive.
5. Paging stops at the record ceiling, reports `historyCapped`, does no
   further reads, and the marker hands off to pi.
6. Returning to the tail releases history by `G` and by scrolling down; both
   drop `tail paused` and land on the newest record.
7. A live child cannot move a reader who is in history, nor wipe their search;
   `n` still jumps, and `G` catches up with everything written meanwhile.
8. A same-path replacement under loaded history reattaches instead of
   splicing, and pages the new file on its own bytes.
9. `g` lands on the oldest loaded record, then takes one page per press to the
   true start, where it stops claiming there is more above.
10. Following survives a visit to history through thousands of later appends —
    the regression this design exists to prevent.
11. A paged-in result replaces the cached render drawn from a later one.

### Measured against the implementation

Synthetic fixtures, Node 26, this machine. The PR #1 column is the same probe
against `16ff408`.

| | this branch | PR #1 |
|---|---|---|
| live-child search across one append | 10 matches → 10, `n` works | 50 → 0, `n` dead |
| scrolled-back frame after one tool result | 2.0 → 3.8 ms | 2.7 → 17.9 ms |
| cold search jump at full paging depth | 2 ms (2000 resident, 0 ms warm) | 1177 ms (8192 resident) |
| paused at the oldest loaded record | marker present, `K` loads the next page | no marker, `K` loaded nothing |
| heap after paging a 3 MiB session | +6 MB, returned on `G` (2000 → 400 records) | +60 MB, still held after `G` |

## Gauntlet

Three passes, each in its own worktree, read-only, driving the hub headlessly
against synthetic fixtures. What each round cost is recorded because the
pattern is the point: every round found something in an area the round before
it had declared sound.

**Round 1 (`deepseek-v4-flash`, max).** Render's clamp set `follow = true`
without releasing, so a live child's transcript could freeze with the row
still saying running — the PR #1 failure this initiative was written to
prevent, reached through a door nobody had counted as a door. I had found the
same state independently from a pathological fixture; the reviewer's was a
session a real child writes (one enormous tool result pushes the attach window
inside a single record), which is why its fixture became the regression test.
Also: the skipped-line count claimed "records" for lines it never parsed.

Its third finding — that the forward owner index resolves a different owner
than the reverse scan it replaced — is **wrong**, and the rebuttal went
unanswered. The lookup happens as the loop reaches the result, when the map
holds the last owner at an index at or before it; records after the result are
not yet visited. A duplicate-id fixture built for the question passes.

**Round 2 (`gemini-3.7-flash`, high).** Render releases without reading, on
purpose, so a later `G` found nothing to release, skipped its poll, and drew a
frame from before the child's last words. Reported as a permanent freeze; it
is not — the timer heals it in half a second — but a reader who presses `G`
and sees no change does not know that. Its second round found the same seam at
two more doors: `g` and search acted on records a generation behind, so the
pane snapped forward with no keypress behind it. Both are one resync in
`handleInput`, which is where a key added later cannot forget it.

**Round 3 (`gpt-5.6-sol`, high).** The forward counterpart of a bound this
change had only put on the backward side: a writer that never emits a newline
grows the reader's buffer without limit (six megabyte appends, all six held).
And `fs.closeSync` in a `finally` replaces the return value, so a close that
fails — EIO on a network filesystem — escapes into pi's uncaught handler.

Round 3's third finding — message content reaching the terminal unfiltered, so
`ESC[2J` in a model-written message clears the reader's screen — was referred
out at the time and has since been **fixed here**, on request, with the scope
deliberately opened for it. Measured per path before and after: prose,
thinking, tool names and tool arguments all leaked, collapsed and expanded.
Tool results did not — pi's own component neutralises those, checked in both
modes and for a tool with no registered renderer — so they are left untreated
rather than escaped twice and made to differ from the main window. The
treatment runs per line, because `sanitizeLine` strips the newlines that are
the markdown. Scenario 25; `AGENTS.md` invariant 3 now names the conversation
among the foreign strings.

### Round 4 — differentiated angles, plus a fuzz

The first three rounds asked three models the same question and each found
things the last had declared sound. The fourth split the ground instead — one
reviewer on the state machine, one on the file layer, one auditing every claim
the pane makes — and added the technique none of them use: a randomized
keypress fuzz that checks invariants after every action
(`npm run fuzz:session-view`).

It found six more, which is the answer to whether three rounds were enough.

- **The search cursor was not re-based when its own set was pruned** — a defect
  introduced by round 1's own fix. `n` from the third of four matches landed
  back on the third, silently, whenever a live child's trim had dropped a match
  from the front. The set is held by object because indices drift; the cursor
  is an index, and it has to follow.
- **`attachTail` did not reset the reader's position.** `select` reset before
  attaching; the scan noticing a session file appear under an unchanged
  selection did not, which parked a reader partway up a conversation they had
  never scrolled, with new records landing below the fold for good.
- **A search jump that reached the tail stranded its own matches.** Landing at
  offset zero releases the pages, which reattaches, which replaces every record
  object — so the pane offered "match 5/5 · n older" over a visible match and
  answered `n` with "no longer retained".
- **Two pending skips were spent on two lines.** A mid-file attach owes one
  skip to the seam; if that same line is longer than the window, the forward
  reader gives up on it separately, and the seam skip then landed on the first
  whole record after it.
- **A record starting exactly on the attach boundary was discarded.** The
  window is a count of bytes, not of records.
- **Search notices were unkeyed**, so one displayed under the next run the
  reader selected — the thing invariant 6 forbids by name — and "no match" was
  answered flatly for conversations the pane had only partly read.

Refuted or already known, with reasons: a stale frame after a resize is the
documented transient (render does no I/O on purpose; the next keypress
resyncs), reported as a blocker without the half second being measured;
"match N/M" going stale after a trim is a point-in-time notice with a
six-second life, not a live counter; the zero-row and bookkeeping-prefix
reports are the limitation recorded above.

The fuzz's own lessons are worth as much as its findings: its first two runs
reported bugs in its assertions rather than in the code — a writer model that
abandoned half-written lines, and a claim about the search cursor that ignored
lazy pruning. Assertions need the scrutiny their subject gets.

### Round 5 — the sanitisation, reviewed

The unsanitized-conversation defect was fixed here rather than deferred, so a
round went at the fix. It read pi's component sources rather than probing the
pane, which is why it found what four rounds of probing had not: the treatment
covered the message body and nothing else.

- **`errorMessage` reached the terminal untreated.**
  `AssistantMessageComponent` reads three fields and prints that one raw
  whenever a turn ended in an error or an abort. pi writes it from whatever the
  provider said.
- **"pi neutralises tool results" was false as stated.** It holds for their
  text. An image block's `mimeType` is interpolated raw into `[Image: …]`
  whenever the terminal cannot draw images — tmux, screen, VS Code, which is
  where this pane runs — and bash's renderer does the same with
  `details.fullOutputPath`. Both measured clearing the screen, through pi's own
  `read` and `bash` renderers, with capabilities forced the way tmux reports
  them. What `sanitizeBinaryOutput` keeps, a terminal still acts on: DEL, the
  C1 range, and the Unicode separators.
- **An own `__proto__` key in tool arguments was silently dropped** by the
  copy — a loss rather than a leak, and mine.
- **The copy claimed a change for every call with arguments**, so a clean tool
  call paid a deep copy on every cache miss, and a tool result was copied
  before the role guard discarded its render.

The lesson is about the claim, not the code. "pi handles it" was measured on
one path, generalised to a block, and written into a commit message as though
it had been measured on all of them. The reviewer checked the source; that is
the difference between the four rounds that missed it and the one that did not.

## Revision notes

- Created from the review of PR #1.
- Implemented. Three decisions moved during implementation, all in the
  direction of less state: `releaseHistory()` marks the attachment stale
  instead of reattaching, so it is free enough to call from the resize path
  and `render` stays I/O-free; the forward cursor parks while pages are held,
  which retired the "no front trim while history is loaded" rule and with it
  the question of what bounds appends arriving behind a reader; and the group
  cache validates against the result objects a record actually drew, which
  made paging safe without the generation counter this document had ruled out
  but not replaced. Records too large to page are counted and named — the
  first draft skipped them silently.
- Five gauntlets run; see above. Twenty defects fixed, the harness grew from
  11 scenarios to 27, and a randomized keypress fuzz covers the sequences
  nobody enumerated. Every fix carries the fixture that found it.
- The unsanitized-message-content defect round 3 surfaced is fixed here rather
  than deferred; the scope was opened for it deliberately.
