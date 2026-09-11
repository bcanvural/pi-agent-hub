// Randomized invariant fuzz for the chat pane.
//
//   npm run fuzz:session-view            # 60 seeds x 250 steps, ~1 min
//   npm run fuzz:session-view -- 200 500 # deeper
//
// The suite in `test-session-view.ts` checks the sequences someone thought of.
// This checks the ones nobody did: it drives the real component through long
// random runs of real keys while a synthetic child writes to the session file,
// and asserts the pane's invariants after EVERY action. Seeds are explicit, so
// a violation replays exactly — pass the seed as the first argument.
//
// The 500 ms poll timer never fires, because the step loop never yields — so
// the loop models its consuming half as an action of its own (`poll`, the
// tail's read plus the memo invalidation the timer pairs with it). Without it
// a child's appends only land at re-attachment, and the invariant that appends
// do not move a reader who has stopped would never be reached at all. What is
// still NOT covered is the rest of the timer's body (live output, usage, acks)
// and the real interleaving of an asynchronous poll against a keypress; those
// belong to the scenario suite, which sleeps for them.
//
// Its first two runs found bugs in its own assertions rather than in the code —
// a writer model that abandoned half-written lines, and a claim about the
// search cursor that ignored lazy pruning. That is the honest argument for
// keeping it: the assertions need the same scrutiny as the thing they check,
// and the only way to learn which was wrong was to look.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "hub-fuzz-"));
process.env.TMPDIR = SANDBOX;

import { initTheme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { AgentHubComponent } from "../src/hub.ts";
import { asyncRunsRoot } from "../src/runs.ts";

initTheme("dark");

/** Read-only keys, weighted toward upward motion: an even walk almost never
 * pages deep enough to reach the ceilings this exists to exercise.
 *
 * Deliberately absent: `i` and `D` write to a run's control inbox, `o` and `y`
 * spawn subprocesses, and Enter in compose sends a steer. A fuzz that presses
 * them is testing the writing paths, which is a different program. */
const KEYS = [
	"g", "g", "g", "g", "u", "u", "u", "K", "K", "\x1b[5~",
	"d", "d", "J", "G", "\x1b[6~",
	"j", "k", "x", "t", "f", "z", "n", "N", "\x1b[A", "\x1b[B", "\x1b",
];
const WIDTHS = [60, 80, 100, 120, 140];

function seeded(seed: number): () => number {
	let state = (seed >>> 0) || 1;
	return () => (state = (state * 1664525 + 1013904223) >>> 0) / 2 ** 32;
}

const message = (id: number, padding = ""): string =>
	JSON.stringify({ type: "message", message: { role: "user", content: `MESSAGE-${id}` }, ...(padding ? { padding } : {}) });

const toolPair = (id: number): string => [
	JSON.stringify({ type: "message", message: { role: "assistant", content: [
		{ type: "text", text: `## Step ${id}\n\nrunning MESSAGE-${id}` },
		{ type: "toolCall", id: `call-${id}`, name: "bash", arguments: { command: `echo ${id}` } },
	] } }),
	JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: `call-${id}`, content: [{ type: "text", text: `out ${id}\nline two` }] } }),
].join("\n");

interface Violation { seed: number; step: number; action: string; invariant: string; detail: string }

const violations: Violation[] = [];
/** A fuzz that never reaches the interesting states proves nothing, so it
 * reports what it reached alongside what it found. */
const coverage = { historyLoaded: 0, capped: 0, truncatedHead: 0, tailPaused: 0, omissionMarker: 0, unreadableEntries: 0, scrolledUp: 0, searchMatched: 0, missingFile: 0, anchored: 0, appendHeldAPlace: 0 };

function run(seed: number, steps: number): void {
	const random = seeded(seed);
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "hub-fuzz-run-"));
	const file = path.join(root, "session.jsonl");
	let next = 0;
	const lines = [JSON.stringify({ type: "session-info", id: `fuzz-${seed}` })];

	// Four shapes, so the ceilings and the holes get exercised as well as the
	// ordinary case: mixed conversation, tiny-and-many (the record ceiling
	// binds), a line no page can complete, and records that draw no rows.
	switch (seed % 4) {
		case 0:
			for (; next < 500; next++) lines.push(random() < 0.3 ? toolPair(next) : message(next, random() < 0.2 ? "p".repeat(9000) : ""));
			break;
		case 1:
			for (; next < 9000; next++) lines.push(message(next));
			break;
		case 2:
			for (; next < 60; next++) lines.push(message(next, random() < 0.3 ? "p".repeat(9000) : ""));
			lines.push(JSON.stringify({ type: "message", message: { role: "user", content: `MESSAGE-${next++}` }, padding: "G".repeat(1_400_000) }));
			for (let index = 0; index < 420; index++, next++) lines.push(message(next));
			break;
		default:
			for (; next < 80; next++) lines.push(message(next));
			for (let index = 0; index < 420; index++) {
				lines.push(JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: `orphan-${index}`, content: [{ type: "text", text: `r${index}` }] } }));
			}
	}
	fs.writeFileSync(file, `${lines.join("\n")}\n`);

	const agent = `fuzz-${seed}`;
	const runDir = path.join(asyncRunsRoot(), agent);
	fs.mkdirSync(runDir, { recursive: true });
	fs.writeFileSync(path.join(runDir, "status.json"), JSON.stringify({
		runId: agent,
		state: "running",
		cwd: root,
		startedAt: Date.now(),
		steps: [{ agent, status: "running", sessionFile: file }],
	}));

	const hub = new AgentHubComponent(
		{ terminal: { rows: 40 }, requestRender: () => {} } as never,
		{ fg: (_color: string, text: string) => text, bold: (text: string) => text } as never,
		{ on: () => () => {}, emit: () => {} } as never,
		() => {},
		root,
	);
	const state = hub as unknown as {
		lastScroll: number;
		chatAnchor?: { record: object; line: number };
		follow: boolean;
		searchMatches: object[];
		searchCursor: number;
		scrollRequest?: { from?: object; lines: number };
		chatMemo?: { lines: string[]; anchor?: { record: object; line: number } };
		tail?: { historyLoaded: boolean; historyCapped: boolean; truncatedHead: boolean; skippedEntries: number; records: unknown[]; poll: () => boolean };
	};
	/** What the last frame put at the top of the pane, and the place it was
	 * holding when it did. An append must move neither. */
	let heldRow: string | undefined;
	let heldLines: string[] | undefined;
	let heldWidth = 0;
	let heldAnchor: { record: object; line: number } | undefined;
	const recent: string[] = [];
	const violation = (step: number, action: string, invariant: string, detail: string): void => {
		if (violations.length < 40) violations.push({ seed, step, action, invariant, detail: `${detail} | last actions: ${recent.join(" → ")}` });
	};

	// A writer that flushes half a line goes on to finish THAT line; it does
	// not abandon it and start another. Modelling it the other way glues two
	// records into one malformed line, which the reader is right to skip — and
	// the fuzz then blames the reader for it.
	let unfinished: string | undefined;
	const finishLine = (): void => {
		if (unfinished === undefined) return;
		fs.appendFileSync(file, `${unfinished}\n`);
		unfinished = undefined;
		next++;
	};

	try {
		// A synthetic run has no identity in this pi session; f widens to the
		// project scope, where the recorded cwd matches.
		hub.handleInput("f");
		let width = 120;

		for (let step = 0; step < steps; step++) {
			const roll = random();
			let action = "";
			try {
				if (roll >= 0.72 && roll < 0.97) finishLine();
				if (roll < 0.55) {
					const key = KEYS[Math.floor(random() * KEYS.length)]!;
					action = `key ${JSON.stringify(key)}`;
					hub.handleInput(key);
				} else if (roll < 0.62) {
					// The timer's consuming half, which is how a child's words
					// reach a pane nobody is pressing keys at. `invalidate` is
					// the pane's own public hook and is what the timer pairs
					// the read with.
					action = "poll";
					if (state.tail?.poll()) hub.invalidate();
				} else if (roll < 0.72) {
					// A cancelled search runs no jump, so it leaves the previous
					// match set exactly as it was — stale records included, which
					// is the lazy pruning working as designed. Only a submitted
					// one makes a promise about where the cursor is.
					const submit = random() < 0.8;
					action = submit ? "search submitted" : "search cancelled";
					hub.handleInput("/");
					hub.handleInput(`MESSAGE-${Math.floor(random() * Math.max(1, next))}`);
					hub.handleInput(submit ? "\r" : "\x1b");
				} else if (roll < 0.86) {
					const count = 1 + Math.floor(random() * 40);
					const batch: string[] = [];
					for (let index = 0; index < count; index++, next++) {
						batch.push(random() < 0.3 ? toolPair(next) : message(next, random() < 0.15 ? "p".repeat(9000) : ""));
					}
					fs.appendFileSync(file, `${batch.join("\n")}\n`);
					action = `child wrote ${count}`;
				} else if (roll < 0.88) {
					action = "half a line flushed";
					if (unfinished === undefined) {
						const whole = message(next);
						const cut = 10 + Math.floor(random() * (whole.length - 12));
						fs.appendFileSync(file, whole.slice(0, cut));
						unfinished = whole.slice(cut);
					}
				} else if (roll < 0.90) {
					action = "child wrote one enormous record";
					fs.appendFileSync(file, `${JSON.stringify({ type: "message", message: { role: "user", content: `MESSAGE-${next++}` }, padding: "H".repeat(1_300_000) })}\n`);
				} else if (roll < 0.94) {
					width = WIDTHS[Math.floor(random() * WIDTHS.length)]!;
					action = `resize ${width}`;
				} else if (roll < 0.965) {
					action = "rewrite in place";
					unfinished = undefined;
					const fresh = [JSON.stringify({ type: "session-info", id: "rewritten" })];
					const base = next + 10_000;
					for (let index = 0; index < 300; index++) fresh.push(message(base + index));
					next = base + 300;
					fs.writeFileSync(file, `${fresh.join("\n")}\n`);
				} else if (roll < 0.97) {
					// Past the attach window, so a `g` or a page load on the new
					// file holds pages — the shape in which a rewrite detected
					// inside `loadOlderPage` once left the pane following with
					// the cursor parked. Rare, because it writes 4 MiB.
					action = "rewrite in place, large";
					unfinished = undefined;
					const fresh = [JSON.stringify({ type: "session-info", id: "rewritten-large" })];
					const base = next + 10_000;
					for (let index = 0; index < 1100; index++) fresh.push(message(base + index, "r".repeat(4000)));
					next = base + 1100;
					fs.writeFileSync(file, `${fresh.join("\n")}\n`);
				} else {
					action = "vanish and recreate";
					unfinished = undefined;
					fs.rmSync(file, { force: true });
					fs.writeFileSync(file, `${[JSON.stringify({ type: "session-info" }), message(next++)].join("\n")}\n`);
				}
			} catch (error) {
				violation(step, "writer", "the fixture itself", (error as Error).message);
				continue;
			}

			recent.push(action);
			if (recent.length > 8) recent.shift();

			let frame: string[];
			try {
				frame = hub.render(width);
			} catch (error) {
				violation(step, action, "render must never throw (invariant 1)", `${(error as Error).name}: ${(error as Error).message}`);
				break;
			}

			const text = frame.join("\n");
			if (state.tail?.historyLoaded) coverage.historyLoaded++;
			if (state.tail?.historyCapped) coverage.capped++;
			if (state.tail?.truncatedHead) coverage.truncatedHead++;
			if ((state.tail?.skippedEntries ?? 0) > 0) coverage.unreadableEntries++;
			if (state.lastScroll > 0) coverage.scrolledUp++;
			if (state.chatAnchor !== undefined) coverage.anchored++;
			if (state.searchMatches.length > 0) coverage.searchMatched++;
			if (text.includes("tail paused")) coverage.tailPaused++;
			if (text.includes("earlier conversation omitted")) coverage.omissionMarker++;
			if (text.includes("no longer on disk")) coverage.missingFile++;

			// The pane's own definition of following. `follow` is derived from
			// having no place, so it cannot disagree with itself; what it CAN
			// disagree with is the frame, which is the pair that matters — a
			// pane that says it is following while the frame has lines below
			// it, or holds a place the frame put on the tail.
			if (state.follow !== (state.lastScroll === 0)) {
				violation(step, action, "following is exactly having nothing below the frame", `follow=${state.follow} lastScroll=${state.lastScroll}`);
			}
			// A place names a record, and a record the tail no longer holds is
			// not a place. Checked after the frame, which is where an anchor
			// the trim ate is resolved onto the oldest record left.
			if (state.chatAnchor !== undefined && state.tail && !state.tail.records.includes(state.chatAnchor.record as never)) {
				violation(step, action, "an anchor names a resident record", `line=${state.chatAnchor.line} records=${state.tail.records.length}`);
			}
			// IV-0004, the invariant this pane was rebuilt for: an append moves
			// the bottom, not the reader. Only where the place itself survived
			// — a trim that ate the anchored record legitimately moves them to
			// the oldest one left, and a resize legitimately returns them to
			// the tail.
			// Two versions of this check proved nothing. The first compared the
			// panel's third row, which is the stats strip. The second compared
			// the window's first line only when the anchor was unchanged — so a
			// builder that drifted AND reported the drifted place was never
			// looked at (an injected one-row drift passed 20 × 250 clean) — and
			// counted a memo compared with itself as coverage, because a write
			// the tail has not consumed rebuilds nothing.
			//
			// So: after an append-only step, if the record the reader held is
			// still resident, the PLACE must be the same — record and line — and
			// then the row under it. Coverage counts only frames that were
			// actually rebuilt. A third version exempted frames whose `atOldest`
			// flipped, reasoning that the marker row and the trailing-blank pop
			// are a legitimate one-row shift; measured over 30,000 steps the
			// exemption fired ten times and excused nothing, and dropping it
			// stayed clean, so it is gone: an exemption that never bites costs
			// coverage and proves the reasoning was never tested.
			const appendOnly = action.startsWith("child wrote") || action === "half a line flushed" || action === "poll";
			const anchor = state.chatAnchor;
			const topRow = state.chatMemo?.lines[0];
			const rebuilt = state.chatMemo !== undefined && state.chatMemo.lines !== heldLines;
			const heldResident = heldAnchor !== undefined && state.tail !== undefined && state.tail.records.includes(heldAnchor.record as never);
			if (appendOnly && heldResident && width === heldWidth) {
				if (anchor === undefined || anchor.record !== heldAnchor!.record || anchor.line !== heldAnchor!.line) {
					violation(step, action, "an append does not move a reader who has stopped (IV-0004)", `the place changed: line ${heldAnchor!.line} → ${anchor === undefined ? "following" : `line ${anchor.line}${anchor.record === heldAnchor!.record ? "" : " of another record"}`}`);
				} else if (topRow !== heldRow) {
					violation(step, action, "an append does not move a reader who has stopped (IV-0004)", `top row moved: ${JSON.stringify((heldRow ?? "").slice(0, 40))} → ${JSON.stringify((topRow ?? "").slice(0, 40))}`);
				} else if (rebuilt && (topRow ?? "").trim().length > 0) coverage.appendHeldAPlace++;
			}
			// The parking rule. Following while pages are held means the forward
			// cursor is stopped and the pane believes it is live: the frozen
			// transcript three review rounds were spent on.
			if (state.follow && state.tail?.historyLoaded) {
				violation(step, action, "following must never hold pages", `records=${state.tail.records.length}`);
			}
			if (state.lastScroll < 0) violation(step, action, "the count below the frame is never negative", `${state.lastScroll}`);
			// Honest labels (AGENTS.md 6): the marker offers the move the tail
			// actually allows. A frame drawn while pages were held describes a
			// tail that no longer has them the moment it releases, and the
			// marker's last clause is built from exactly that — so a cached
			// frame can go on telling the reader paging is exhausted when a
			// page is what they can now ask for.
			if (state.tail !== undefined && (text.includes("scroll up for more") || text.includes("y copies the path"))) {
				const offersPage = text.includes("scroll up for more");
				const allowsPage = state.tail.truncatedHead && !state.tail.historyCapped;
				if (offersPage !== allowsPage) {
					violation(step, action, "the marker offers the move the tail allows", `offers=${offersPage} truncatedHead=${state.tail.truncatedHead} capped=${state.tail.historyCapped}`);
				}
			}
			// A motion is answered by exactly one frame, and that frame has been
			// drawn. The parking check above only catches a request left set
			// while `lastScroll` is 0; an anchored pane whose request a frame
			// swallowed without answering escapes it.
			if (state.scrollRequest !== undefined) {
				violation(step, action, "a motion is answered by exactly one frame", `request of ${state.scrollRequest.lines} rows outlived its frame`);
			}
			// IV-0004's fixed-point claim, executable: a frame with no keypress
			// and no append draws the same frame, from the same place.
			//
			// Forced through a rebuild, because an unchanged memo is a hit by
			// definition and proves nothing — which is exactly how scenario 37
			// passed with the marker-row convention deleted, and why the
			// gauntlet round that found it recommended this check. Guarded on
			// being anchored rather than on the marker: `-1` is the case that
			// escaped, `> 0` would catch a group-shrink drift, `0` a wrong
			// record. Nothing needs restoring on success — the redraw is
			// byte-identical, `invalidate()` sets `frameStale` and the build
			// clears it — so the bookkeeping above still describes the frame the
			// step actually drew.
			if (state.chatAnchor !== undefined && state.chatMemo !== undefined && state.chatMemo.lines.length > 0) {
				const placeBefore = state.chatAnchor;
				const scrollBefore = state.lastScroll;
				const drawn = state.chatMemo.lines.join("\n");
				try {
					hub.invalidate();
					hub.render(width);
				} catch (error) {
					violation(step, action, "render must never throw (invariant 1)", `on a forced re-resolve: ${(error as Error).message}`);
					break;
				}
				const after = state.chatMemo;
				const place = state.chatAnchor as { record: object; line: number } | undefined;
				if (after === undefined || after.lines.join("\n") !== drawn
					|| place === undefined || place.record !== placeBefore.record || place.line !== placeBefore.line
					|| state.lastScroll !== scrollBefore) {
					violation(step, action, "a re-resolved frame is the same frame (IV-0004)",
						`place ${placeBefore.line}/${scrollBefore} → ${place === undefined ? "following" : `${place.line}/${state.lastScroll}`}; top ${JSON.stringify(drawn.split("\n")[0]?.slice(0, 40))} → ${JSON.stringify(after?.lines[0]?.slice(0, 40))}`);
				}
			}
			// Recorded last, so it describes the frame that is now current. The
			// re-resolve above rebuilds the memo, and capturing before it made
			// every anchored step look rebuilt to the next one's append check —
			// which put its coverage count back to counting comparisons that
			// prove nothing, the defect two rounds were spent removing.
			heldRow = state.chatMemo?.lines[0];
			heldLines = state.chatMemo?.lines;
			heldWidth = width;
			heldAnchor = state.chatAnchor === undefined ? undefined : { record: state.chatAnchor.record, line: state.chatAnchor.line };
			// The cursor is an index into a set the tail can shorten under it, so
			// pressing n/N proves nothing unless where it lands is checked. Only
			// after a jump: between jumps the set is allowed to hold records the
			// tail has dropped, and pruning them lazily is the design.
			const jumped = action === 'key "n"' || action === 'key "N"' || action === "search submitted";
			if (jumped && state.searchMatches.length > 0) {
				if (state.searchCursor < 0 || state.searchCursor >= state.searchMatches.length) {
					violation(step, action, "after a jump the cursor is inside the match set", `cursor=${state.searchCursor} of ${state.searchMatches.length}`);
				} else if (state.tail && !state.tail.records.includes(state.searchMatches[state.searchCursor] as never)) {
					const resident = new Set(state.tail.records as object[]);
					const stale = state.searchMatches.filter(m => !resident.has(m)).length;
					violation(step, action, "after a jump the match under the cursor is resident",
						`cursor=${state.searchCursor}/${state.searchMatches.length} stale=${stale} records=${state.tail.records.length} scroll=${state.lastScroll} follow=${state.follow} historyLoaded=${state.tail.historyLoaded}`);
				}
			}
			// pi throws on any rendered row wider than the terminal.
			for (const line of frame) {
				const rendered = visibleWidth(line);
				if (rendered > width) {
					violation(step, action, "row width <= terminal width (invariant 2)", `${rendered} > ${width}: ${JSON.stringify(line.slice(0, 60))}`);
					break;
				}
			}
		}

		// A deliberate return to the tail has to show the tail.
		finishLine();
		hub.handleInput("G");
		hub.render(width);
		hub.handleInput("G");
		const newest = next - 1;
		const shown = [...hub.render(width).join("\n").matchAll(/MESSAGE-(\d+)/g)].map(match => Number(match[1]));
		if (shown.length > 0 && Math.max(...shown) < newest && (state.tail?.records.length ?? 0) > 0) {
			const resident = (state.tail?.records ?? []).flatMap(record => {
				const content = (record as { message?: { content?: unknown } }).message?.content;
				const asText = typeof content === "string" ? content : JSON.stringify(content ?? "");
				return [...asText.matchAll(/MESSAGE-(\d+)/g)].map(match => Number(match[1]));
			});
			violation(steps, "final G", "G shows the newest record", `newest=${newest} rendered max=${Math.max(...shown)} resident max=${resident.length ? Math.max(...resident) : -1}`);
		}
	} finally {
		hub.dispose();
		fs.rmSync(root, { recursive: true, force: true });
	}
}

const seeds = Number(process.argv[2] ?? 60);
const steps = Number(process.argv[3] ?? 250);
for (let seed = 1; seed <= seeds; seed++) run(seed, steps);
fs.rmSync(SANDBOX, { recursive: true, force: true });

console.log(`coverage: ${Object.entries(coverage).map(([key, count]) => `${key}=${count}`).join(" ")}`);
if (violations.length === 0) {
	console.log(`\nFUZZ CLEAN — ${seeds} seeds x ${steps} steps, no invariant violated`);
} else {
	const grouped = new Map<string, Violation[]>();
	for (const found of violations) grouped.set(found.invariant, [...(grouped.get(found.invariant) ?? []), found]);
	console.log(`\n${violations.length} violation(s) across ${seeds} seeds:\n`);
	for (const [invariant, list] of grouped) {
		console.log(`✗ ${invariant} — ${list.length}x`);
		for (const found of list.slice(0, 3)) console.log(`    seed ${found.seed} step ${found.step} after ${found.action}: ${found.detail}`);
	}
	process.exitCode = 1;
}
