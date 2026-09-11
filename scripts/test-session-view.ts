// Standalone verification for the chat pane's reader and its history paging.
//
//   npm run test:session-view
//
// Every fixture is synthetic and lives under a temp TMPDIR, which also moves
// `asyncRunsRoot()`: the hub scans for runs there instead of the machine's real
// artifact root, so the suite never reads a real session or writes anywhere but
// its own sandbox. TMPDIR is set before the hub is ever constructed — nothing
// in the modules below captures a temp path at import time.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import assert from "node:assert/strict";

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "hub-session-view-"));
process.env.TMPDIR = SANDBOX;

import { initTheme } from "@earendil-works/pi-coding-agent";
import { AgentHubComponent } from "../src/hub.ts";
import { asyncRunsRoot } from "../src/runs.ts";
import { buildChatWindow, SessionTail } from "../src/session-view.ts";

// Components throw without a theme.
initTheme("dark");

const TAIL_POLL_MS = 500;

function fixture(name: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
}

function message(id: number, padding = ""): string {
	return JSON.stringify({ type: "message", message: { role: "user", content: `MESSAGE-${id}` }, ...(padding ? { padding } : {}) });
}

/** A session of `count` records, `MESSAGE-0` first, plus the header line every
 * real session opens with. */
function writeSession(file: string, count: number, padding = ""): void {
	const lines = [JSON.stringify({ type: "session-info", id: "synthetic" })];
	for (let index = 0; index < count; index++) lines.push(message(index, padding));
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
}

function recordId(record: { message?: { content?: unknown } }): number {
	const match = /^MESSAGE-(\d+)$/.exec(String(record.message?.content));
	assert(match, `unexpected record: ${String(record.message?.content)}`);
	return Number(match[1]);
}

function ids(tail: SessionTail): number[] {
	return tail.records.map(record => recordId(record));
}

function renderedIds(frame: string): number[] {
	return [...frame.matchAll(/MESSAGE-(\d+)/g)].map(match => Number(match[1]));
}

function assertRange(actual: number[], first: number, last: number, what: string): void {
	assert.deepEqual(actual, Array.from({ length: last - first + 1 }, (_, index) => first + index), what);
}

/** Page back until the reader runs out of file or out of budget. */
function pageToStart(tail: SessionTail, limit = 40): number {
	let pages = 0;
	while (tail.truncatedHead && !tail.historyCapped) {
		assert(pages++ < limit, "backward paging must make progress on every call");
		assert(tail.loadOlderPage(), "a page that is not capped and not at the start must move something");
	}
	return pages;
}

const renderOptions = (cwd: string, viewHeight = 24) => ({
	tui: { requestRender: () => {} } as never,
	cwd,
	expandedTools: false,
	dim: (text: string) => text,
	viewHeight,
	scroll: 0,
});

function hubFor(sessionFile: string, cwd: string, agent: string, state = "complete"): AgentHubComponent {
	const runDir = path.join(asyncRunsRoot(), agent);
	fs.mkdirSync(runDir, { recursive: true });
	fs.writeFileSync(path.join(runDir, "status.json"), JSON.stringify({
		runId: `${agent}-run`,
		state,
		cwd,
		startedAt: Date.now(),
		steps: [{ agent, status: state, sessionFile }],
	}));
	const tui = { terminal: { rows: 40 }, requestRender: () => {} };
	const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
	const events = { on: () => () => {}, emit: () => {} };
	const hub = new AgentHubComponent(tui as never, theme as never, events as never, () => {}, cwd);
	// The default scope is this pi session, which a synthetic run has no
	// identity in; f widens to the project, where the recorded cwd matches.
	hub.handleInput("f");
	return hub;
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

const passed: string[] = [];
async function scenario(name: string, run: (root: string) => void | Promise<void>): Promise<void> {
	const root = fixture("hub-sv");
	try {
		await run(root);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
	passed.push(name);
	console.log(`✓ ${name}`);
}

// 1 ── A session past the attach window pages back to its first byte, and the
// seams between pages neither drop a record nor hand one back twice.
await scenario("a session past the 4 MiB window pages back to byte zero", root => {
	const file = path.join(root, "session.jsonl");
	writeSession(file, 700, "p".repeat(8500));
	assert(fs.statSync(file).size > 4 * 1024 * 1024, "fixture must exceed the attach window");

	const tail = new SessionTail(file);
	tail.poll();
	assert.equal(tail.records.length, 400, "attach keeps the newest 400 records");
	assert.equal(ids(tail)[0], 300);
	assert(tail.truncatedHead, "and reports that the rest is still on disk");
	assert(!tail.historyLoaded);

	const pages = pageToStart(tail);
	assert(pages >= 2, "a 6 MiB fixture must take more than one page");
	assert(!tail.truncatedHead, "the head reaches byte zero");
	assert(tail.historyLoaded);
	assert.equal(tail.skippedEntries, 0);
	assertRange(ids(tail), 0, 699, "every record, once, in order");

	// The head stops being truncated, so the pager stops offering pages.
	assert.equal(tail.loadOlderPage(), false, "there is nothing before the first byte");
});

// 2 ── Records dropped by the 400-record cap sit INSIDE the bytes the attach
// already read. Paging from where the read began would hand them back a second
// time; paging from where the retained records begin reaches them exactly once.
await scenario("records trimmed by the 400-record cap are reachable, once", root => {
	const file = path.join(root, "session.jsonl");
	writeSession(file, 450, "c".repeat(5000));
	assert(fs.statSync(file).size < 4 * 1024 * 1024, "fixture must fit inside the attach window");

	const tail = new SessionTail(file);
	tail.poll();
	assert.equal(tail.records.length, 400);
	assert.equal(ids(tail)[0], 50, "the cap, not the byte window, is what trimmed these");
	assert(tail.truncatedHead, "a trim is history too, and the head has to say so");

	assert(tail.loadOlderPage());
	assertRange(ids(tail), 0, 449, "the trimmed 50 come back, and nothing arrives twice");
	assert(!tail.truncatedHead);
});

// 3 ── A file another process writes, consumed forward: a malformed line, and
// a UTF-8 code point split across two appends.
await scenario("hostile appends: malformed lines and a split code point", root => {
	const file = path.join(root, "session.jsonl");
	writeSession(file, 3);
	const tail = new SessionTail(file);
	tail.poll();
	assertRange(ids(tail), 0, 2, "the fixture attaches whole");

	const split = Buffer.from(`${JSON.stringify({ type: "message", message: { role: "user", content: "MESSAGE-777" }, unicode: "🦄" })}\n`);
	// Cut inside the last code point: decoding the halves separately would
	// produce two replacement characters and one record that never parses.
	fs.appendFileSync(file, split.subarray(0, split.length - 2));
	assert.equal(tail.poll(), false, "half a line is not a record");
	fs.appendFileSync(file, split.subarray(split.length - 2));
	assert(tail.poll(), "the completed line is");
	assert.equal(tail.records.filter(record => String(record.message?.content) === "MESSAGE-777").length, 1, "and lands exactly once");

	fs.appendFileSync(file, "{ this is not json\n");
	assert.equal(tail.poll(), false, "a malformed line is somebody else's bug mid-write");
	fs.appendFileSync(file, `${message(3)}\n`);
	assert(tail.poll(), "and it does not disturb the record after it");
	assert.equal(ids(tail).filter(id => id === 3).length, 1);
});

// 3b ── A line longer than a whole page cannot be completed by joining pages,
// so it is stepped over — and the pane says the history has a hole in it.
await scenario("a line longer than a page is stepped over, and counted", root => {
	const file = path.join(root, "session.jsonl");
	const giant = JSON.stringify({ type: "message", message: { role: "user", content: "MESSAGE-9999" }, padding: "g".repeat(1_400_000) });
	const lines = [JSON.stringify({ type: "session-info", id: "hostile" }), message(0), giant];
	for (let index = 1; index <= 420; index++) lines.push(message(index));
	fs.writeFileSync(file, `${lines.join("\n")}\n`);

	const tail = new SessionTail(file);
	tail.poll();
	assert.equal(tail.records.length, 400);
	pageToStart(tail);

	assert.equal(tail.skippedEntries, 1, "the over-page line is stepped over, and counted");
	assert(!ids(tail).includes(9999), "and never parsed");
	assert(ids(tail).includes(0), "the record before it survives it");
	assertRange(ids(tail).slice(1), 1, 420, "and so does every record after it");

	// A hole in the history has to read as a hole, wherever the pane names the
	// omission — the alternative is history that looks complete and is not.
	assert(!tail.truncatedHead, "the pages step over the giant line and carry on to byte zero");
	// Tall enough that the walk reaches the oldest record: the top marker is
	// drawn at the top, and only a window that gets there sees it.
	const text = buildChatWindow(tail, 100, renderOptions(root, 10_000)).lines.join("\n");
	// "entry", not "record": the pager never parsed this line, so it cannot
	// claim the reader lost conversation rather than bookkeeping.
	assert(text.includes("1 entry could not be read"), "and the hole they left is named");
	assert(text.includes("y copies the path"), "with the one place the whole thing can still be read");
	assert(!text.includes("earlier conversation omitted"), "but nothing is omitted above: that part is complete");
});

// 4 ── The pane goes back a bounded distance and then says so. Tiny records put
// thousands in one page, so the record ceiling is what binds here.
await scenario("paging stops at the record ceiling and hands off to pi", root => {
	const file = path.join(root, "session.jsonl");
	writeSession(file, 12_000);

	const tail = new SessionTail(file);
	tail.poll();
	const pages = pageToStart(tail);
	assert(tail.historyCapped, "12000 tiny records is past what the pane will hold");
	assert(tail.truncatedHead, "and it still knows there is more above");
	assert(tail.records.length <= 400 + 1600, "the resident set stays inside its ceiling");
	assert.equal(tail.loadOlderPage(), false, "a capped pager does no more reads");
	assert(pages <= 4, `tiny records fill the record ceiling almost at once (took ${pages})`);

	// Contiguity holds for what IS loaded: the cap trims a page's oldest
	// records, it does not sample them.
	const loaded = ids(tail);
	assertRange(loaded, loaded[0]!, loaded.at(-1)!, "loaded history is one unbroken run");

	const text = buildChatWindow(tail, 120, renderOptions(root, 100_000)).lines.join("\n");
	assert(text.includes("earlier conversation omitted"), "the omission is named");
	assert(text.includes("y copies the path"), "and at the ceiling the pane says where to read the rest");
	assert(!text.includes("scroll up for more"), "which is not the same thing as offering another page");
});

// 5 ── Reaching the tail hands the pages back, by either route.
await scenario("returning to the tail releases history — by G and by scrolling", async root => {
	const file = path.join(root, "session.jsonl");
	writeSession(file, 700, "p".repeat(8500));
	const hub = hubFor(file, root, "release");
	try {
		assert(hub.render(120).join("\n").includes("MESSAGE-699"), "the pane opens on the tail");

		// Up until history loads.
		let loaded = false;
		for (let step = 0; step < 200 && !loaded; step++) {
			hub.handleInput("u");
			loaded = hub.render(120).join("\n").includes("MESSAGE-100");
		}
		assert(loaded, "ordinary upward motion reaches records the attach window did not hold");
		assert(hub.render(120).join("\n").includes("tail paused"), "and says the forward cursor is parked while it does");

		hub.handleInput("G");
		let frame = hub.render(120).join("\n");
		assert(frame.includes("MESSAGE-699"), "G returns to the tail");
		assert(!frame.includes("tail paused"), "with the cursor running again");
		assert(!frame.includes("MESSAGE-100"), "and the pages given back");

		// The same by scrolling: up into history, then down to the bottom.
		for (let step = 0; step < 200; step++) {
			hub.handleInput("u");
			if (hub.render(120).join("\n").includes("MESSAGE-100")) break;
		}
		assert(hub.render(120).join("\n").includes("tail paused"));
		for (let step = 0; step < 400; step++) {
			hub.handleInput("d");
			frame = hub.render(120).join("\n");
			if (!frame.includes("tail paused")) break;
		}
		assert(!frame.includes("tail paused"), "scrolling back to the bottom releases what G releases");
		assert(frame.includes("MESSAGE-699"), "and lands on the tail");
		await Promise.resolve();
	} finally {
		hub.dispose();
	}
});

// 6 ── A live child while the reader is in history: the pages do not move under
// them, and the search they ran still works.
await scenario("a live child cannot move the reader's history or wipe their search", async root => {
	const file = path.join(root, "session.jsonl");
	writeSession(file, 700, "p".repeat(8500));
	const hub = hubFor(file, root, "live-history", "running");
	try {
		hub.render(120);
		for (let step = 0; step < 200; step++) {
			hub.handleInput("u");
			if (hub.render(120).join("\n").includes("MESSAGE-100")) break;
		}
		assert(renderedIds(hub.render(120).join("\n"))[0]! < 300, "the reader is inside loaded history");

		hub.handleInput("/");
		hub.handleInput("MESSAGE-10");
		hub.handleInput("\r");
		const matchesBefore = (hub as unknown as { searchMatches: object[] }).searchMatches.length;
		assert(matchesBefore > 0, "the search found something");
		// Captured after the jump: the search is itself a motion.
		const before = renderedIds(hub.render(120).join("\n"));
		assert(before.length > 0 && before[0]! < 300, "and it landed in history, not at the tail");

		// The child keeps writing — enough to have trimmed the front twice over.
		fs.appendFileSync(file, `${Array.from({ length: 60 }, (_, index) => message(700 + index)).join("\n")}\n`);
		await sleep(TAIL_POLL_MS + 150);

		assert.deepEqual(renderedIds(hub.render(120).join("\n")), before, "the reader's position is exactly where they left it");
		assert.equal((hub as unknown as { searchMatches: object[] }).searchMatches.length, matchesBefore, "and their matches are all still theirs");
		assert.doesNotThrow(() => hub.handleInput("n"));
		assert(hub.render(120).join("\n").includes("MESSAGE-10"), "n still jumps");

		hub.handleInput("G");
		assert(hub.render(120).join("\n").includes("MESSAGE-759"), "and the tail caught up with everything written meanwhile");
	} finally {
		hub.dispose();
	}
});

// 7 ── The file is replaced while the reader is in history: two transcripts are
// never spliced into one, and the pane shows the file that exists now.
await scenario("a rewrite under loaded history reattaches instead of splicing", root => {
	const file = path.join(root, "session.jsonl");
	writeSession(file, 450, "c".repeat(5000));
	const tail = new SessionTail(file);
	tail.poll();
	assert(tail.loadOlderPage());
	assert(tail.historyLoaded);
	assertRange(ids(tail), 0, 449, "history is loaded");

	// Same path, same size class, different conversation.
	const lines = [JSON.stringify({ type: "session-info", id: "replacement" })];
	for (let index = 5000; index < 5450; index++) lines.push(message(index, "c".repeat(5000)));
	fs.writeFileSync(file, `${lines.join("\n")}\n`);

	assert(tail.poll(), "the replacement is a reset, and a reset is a change");
	assert(!tail.historyLoaded, "the pages belonged to a file that no longer exists");
	assert(tail.records.every(record => recordId(record) >= 5000), "and none of its records are still resident");
	assert.equal(ids(tail).length, 400);

	// A page after the reset reads the new file, not the old offsets.
	assert(tail.loadOlderPage());
	assertRange(ids(tail), 5000, 5449, "the replacement pages back on its own bytes");
});

// 8 ── g steps: to the oldest loaded record, then one page per press.
await scenario("g reaches the true start of the conversation in one press", root => {
	const file = path.join(root, "session.jsonl");
	writeSession(file, 700, "p".repeat(8500));
	const hub = hubFor(file, root, "g-start");
	try {
		hub.render(120);
		assert(renderedIds(hub.render(120).join("\n")).includes(699), "the pane opens on the tail");

		hub.handleInput("g");
		const frame = hub.render(120).join("\n");
		assert(renderedIds(frame).includes(0), "one press reaches the first record the child wrote");
		assert(!frame.includes("earlier conversation omitted"), "and stops claiming there is more above");
		assert.equal((hub as unknown as { tail?: { truncatedHead: boolean } }).tail?.truncatedHead, false);

		// Pressing it again at the start is a no-op, not another read.
		hub.handleInput("g");
		assert(renderedIds(hub.render(120).join("\n")).includes(0), "and again changes nothing");

		hub.handleInput("G");
		assert(renderedIds(hub.render(120).join("\n")).includes(699), "G still returns to the tail");
	} finally {
		hub.dispose();
	}
});

// 8b ── A session past what the pane will hold: g goes as far as it goes and
// then says so, rather than pressing on or pretending it arrived.
await scenario("g stops at the ceiling and says where the rest is", root => {
	const file = path.join(root, "session.jsonl");
	writeSession(file, 12_000);
	const hub = hubFor(file, root, "g-capped");
	try {
		hub.render(120);
		hub.handleInput("g");
		const frame = hub.render(120).join("\n");
		const tail = (hub as unknown as { tail?: { historyCapped: boolean; truncatedHead: boolean; records: unknown[] } }).tail!;
		assert(tail.historyCapped, "12000 records is past what the pane holds");
		assert(tail.truncatedHead, "so there is still conversation above");
		assert(tail.records.length <= 400 + 1600, "and the resident set stayed inside its ceiling");
		assert(frame.includes("y copies the path"), "the pane says where the rest can be read");
		assert(!frame.includes("scroll up for more"), "and does not offer a page it will not load");
	} finally {
		hub.dispose();
	}
});

// 9 ── The regression this design exists to prevent: a reader who visited
// history and came back must keep following, for as long as the child writes.
await scenario("following survives a visit to history, for good", async root => {
	const file = path.join(root, "session.jsonl");
	writeSession(file, 500);
	const hub = hubFor(file, root, "follow", "running");
	try {
		hub.render(120);
		for (let step = 0; step < 200; step++) {
			hub.handleInput("u");
			if (hub.render(120).join("\n").includes("MESSAGE-0")) break;
		}
		hub.handleInput("G");
		assert(hub.render(120).join("\n").includes("MESSAGE-499"), "back at the tail");

		// Well past every resident bound in the reader, in batches, the way a
		// child actually writes.
		let next = 500;
		for (let batch = 0; batch < 4; batch++) {
			const size = 600;
			fs.appendFileSync(file, `${Array.from({ length: size }, (_, index) => message(next + index)).join("\n")}\n`);
			next += size;
			await sleep(TAIL_POLL_MS + 150);
			const newest = next - 1;
			assert(
				hub.render(120).join("\n").includes(`MESSAGE-${newest}`),
				`the pane is still following at ${next} records (newest MESSAGE-${newest})`,
			);
		}
	} finally {
		hub.dispose();
	}
});

// 10 ── Prepending older records can change which result a call id resolves to.
// The cached render of the calling group has to notice.
await scenario("a paged-in result replaces the render that used a later one", root => {
	const file = path.join(root, "session.jsonl");
	const assistant = JSON.stringify({
		type: "message",
		message: { role: "assistant", content: [{ type: "text", text: "the call" }, { type: "toolCall", id: "duplicate", name: "echo", arguments: {} }] },
	});
	const earlier = JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: "duplicate", content: [{ type: "text", text: "EARLIER-RESULT" }] } });
	const later = JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: "duplicate", content: [{ type: "text", text: "LATER-RESULT" }] } });
	const lines = [JSON.stringify({ type: "session-info", id: "results" }), earlier, assistant, later];
	for (let index = 0; index < 398; index++) lines.push(message(index));
	fs.writeFileSync(file, `${lines.join("\n")}\n`);

	const tail = new SessionTail(file);
	tail.poll();
	const options = renderOptions(root, 10_000);
	assert(buildChatWindow(tail, 100, options).lines.join("\n").includes("LATER-RESULT"), "only the later result is resident");

	assert(tail.loadOlderPage());
	const after = buildChatWindow(tail, 100, options).lines.join("\n");
	assert(after.includes("EARLIER-RESULT"), "the paged-in result is the one that pairs now");
	assert(!after.includes("LATER-RESULT"), "and the cached lines drawn from the other one are gone");
});

// 12 ── The clamp is a way to reach the tail, so it has to release like every
// other one. A conversation whose records draw no rows has nowhere to scroll,
// so an upward keypress loads a page and then collapses back to offset zero
// inside render — which is following, with pages held, with the forward cursor
// parked: a live child whose words would never arrive.
await scenario("a conversation that draws no rows cannot park the tail", async root => {
	const file = path.join(root, "session.jsonl");
	// A result draws nothing on its own; it is folded into the group that
	// called it. A file another process writes may hold any number of them.
	const lines = [JSON.stringify({ type: "session-info", id: "no-rows" })];
	for (let index = 0; index < 500; index++) {
		lines.push(JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: `orphan-${index}`, content: [{ type: "text", text: `r${index}` }] } }));
	}
	fs.writeFileSync(file, `${lines.join("\n")}\n`);

	const hub = hubFor(file, root, "no-rows", "running");
	try {
		hub.render(120);
		hub.handleInput("u");
		hub.render(120);
		assert.equal((hub as unknown as { follow: boolean }).follow, true, "the fixture must actually reach the clamp");
		assert.equal((hub as unknown as { tail?: { historyLoaded: boolean } }).tail?.historyLoaded, false, "and following must never hold pages");

		fs.appendFileSync(file, `${message(1)}\n`);
		await sleep(TAIL_POLL_MS + 150);
		assert(hub.render(120).join("\n").includes("MESSAGE-1"), "so the child's next word arrives");
	} finally {
		hub.dispose();
	}

	// The same trap without a pathological file: one enormous tool result and a
	// handful of ordinary messages. The attach window lands inside the giant
	// record, so the seam leaves history above while only a few short records
	// are resident — few enough to fit the viewport, which is all the clamp
	// needs. This is the shape a child that cats a large file actually writes.
	const real = path.join(root, "giant-result.jsonl");
	fs.writeFileSync(real, `${[
		JSON.stringify({ type: "session-info", id: "giant-result" }),
		JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: "big", content: [{ type: "text", text: "B".repeat(4_500_000) }] } }),
		...Array.from({ length: 6 }, (_, index) => message(index)),
	].join("\n")}\n`);
	const hub2 = hubFor(real, root, "giant-result", "running");
	try {
		hub2.render(120);
		assert.equal((hub2 as unknown as { tail?: { truncatedHead: boolean } }).tail?.truncatedHead, true, "the attach seam must leave history above");
		hub2.handleInput("K");
		hub2.render(120);
		assert.equal((hub2 as unknown as { tail?: { historyLoaded: boolean } }).tail?.historyLoaded, false, "following must not hold pages here either");
		fs.appendFileSync(real, `${message(129)}\n`);
		await sleep(TAIL_POLL_MS + 150);
		assert(hub2.render(120).join("\n").includes("MESSAGE-129"), "and the child keeps being heard");
	} finally {
		hub2.dispose();
	}
});

// 13 ── The seam algebra, as a property rather than an example. A page ends at
// a line start and begins mid-line, so every record size near the page boundary
// is a different way for the arithmetic to be off by one. Ids must ascend and
// never repeat, and any gap must be one the pane admits to: a hole it counted
// is honest, a hole it did not is history quietly missing a record.
await scenario("page seams hold for record sizes on and around the boundary", root => {
	const PAGE = 1024 * 1024;
	let seed = 20260825;
	const random = (): number => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;

	const build = (file: string, sizes: number[]): void => {
		const handle = fs.openSync(file, "w");
		try {
			fs.writeSync(handle, `${JSON.stringify({ type: "session-info", id: "seams" })}\n`);
			sizes.forEach((size, index) => {
				const bare = message(index);
				fs.writeSync(handle, `${message(index, "z".repeat(Math.max(0, size - bare.length - 12)))}\n`);
			});
		} finally {
			fs.closeSync(handle);
		}
	};

	const cases: Array<[string, number[]]> = [
		["a record one byte short of a page", [200, PAGE - 1, 200, 200]],
		["a record exactly a page", [200, PAGE, 200, 200]],
		["a record one byte over a page", [200, PAGE + 1, 200, 200]],
		["every seam on a page boundary", [PAGE, PAGE, PAGE, 300]],
		["mixed sizes across several pages", Array.from({ length: 40 }, () => Math.floor(200 + random() * 400_000))],
		["tiny records around one giant", [...Array.from({ length: 300 }, () => 120), PAGE + 50_000, ...Array.from({ length: 300 }, () => 120)]],
	];

	for (const [name, sizes] of cases) {
		const file = path.join(root, `${name.replace(/\W+/g, "-")}.jsonl`);
		build(file, sizes);
		const tail = new SessionTail(file);
		tail.poll();
		pageToStart(tail, 80);
		const loaded = ids(tail);
		let gaps = 0;
		for (let index = 1; index < loaded.length; index++) {
			const step = loaded[index]! - loaded[index - 1]!;
			assert(step > 0, `${name}: ids must ascend (${loaded[index - 1]} -> ${loaded[index]})`);
			if (step > 1) gaps += step - 1;
		}
		assert(gaps <= tail.skippedEntries, `${name}: ${gaps} records missing but only ${tail.skippedEntries} admitted`);
		if (tail.skippedEntries === 0 && !tail.historyCapped) {
			assertRange(loaded, 0, sizes.length - 1, `${name}: nothing skipped and nothing capped means the whole session`);
		}
		fs.rmSync(file, { force: true });
	}
});

// 14 ── Render releases the pages without reading, on purpose: a resize drag
// would otherwise pay a reattach per column. That leaves the records a
// generation behind with the pages already gone, so a keypress asking "did
// release do anything" is asking the wrong question — and G, which means show
// me the tail now, would draw a frame from before the child's last words.
await scenario("a resize releases without reading, and G still means now", async root => {
	const file = path.join(root, "session.jsonl");
	writeSession(file, 600);
	const hub = hubFor(file, root, "resize-release", "running");
	try {
		hub.render(120);
		for (let press = 0; press < 10; press++) {
			hub.handleInput("g");
			hub.render(120);
		}
		assert.equal((hub as unknown as { tail?: { historyLoaded: boolean } }).tail?.historyLoaded, true, "the reader is holding pages");

		// A width change: releases, deliberately without polling.
		hub.render(100);
		assert.equal((hub as unknown as { tail?: { historyLoaded: boolean } }).tail?.historyLoaded, false, "which hands the pages back");

		fs.appendFileSync(file, `${Array.from({ length: 6 }, (_, index) => message(600 + index)).join("\n")}\n`);
		hub.handleInput("G");
		assert(hub.render(100).join("\n").includes("MESSAGE-605"), "G shows the tail in the same frame, not on the next tick");
		await Promise.resolve();
	} finally {
		hub.dispose();
	}
});

// 15 ── A record still being written, long enough that the attach window lands
// inside it. The forward reader skips it as its seam; a backward page cannot
// complete it, because its remaining bytes are past the head. Dropped by both
// directions, it is the one hole that could reach byte zero and let the pane
// report a conversation complete that is not.
await scenario("a record straddling the attach boundary is admitted, not swallowed", root => {
	const file = path.join(root, "session.jsonl");
	const handle = fs.openSync(file, "w");
	try {
		fs.writeSync(handle, `${JSON.stringify({ type: "session-info", id: "in-flight" })}\n`);
		for (let index = 0; index < 10; index++) fs.writeSync(handle, `${message(index)}\n`);
		// No trailing newline: this record is still being written.
		fs.writeSync(handle, `{"type":"message","message":{"role":"user","content":"MESSAGE-9999"},"padding":"${"X".repeat(4_600_000)}`);
	} finally {
		fs.closeSync(handle);
	}

	const tail = new SessionTail(file);
	tail.poll();
	assert.equal(tail.records.length, 0, "the attach window is entirely inside the unfinished record");
	assert(tail.truncatedHead, "so everything real is above the head");

	assert(tail.loadOlderPage());
	assertRange(ids(tail), 0, 9, "the ten complete records before it come back");
	assert(!ids(tail).includes(9999), "the unfinished one cannot be parsed from any page");
	assert.equal(tail.skippedEntries, 1, "so it is counted rather than dropped in silence");
	assert(!tail.truncatedHead, "the head reaches byte zero");

	const text = buildChatWindow(tail, 100, renderOptions(root, 10_000)).lines.join("\n");
	assert(text.includes("1 entry could not be read"), "and the pane says the history it shows has a hole");
	assert(!text.includes("earlier conversation omitted"), "while being honest that nothing is above it");

	// One entry, however many pages its written prefix spans — and none at all
	// while it is still reachable, which it is whenever the file fits inside the
	// attach window and the forward buffer is still holding the line.
	const straddler = (name: string, prefixBytes: number, expected: number): void => {
		const probe = path.join(root, `${name}.jsonl`);
		const out = fs.openSync(probe, "w");
		try {
			fs.writeSync(out, `${JSON.stringify({ type: "session-info", id: name })}\n`);
			for (let index = 0; index < 20; index++) fs.writeSync(out, `${message(index)}\n`);
			fs.writeSync(out, `{"type":"message","message":{"role":"user","content":"MESSAGE-9999"},"padding":"${"X".repeat(prefixBytes)}`);
		} finally {
			fs.closeSync(out);
		}
		const probed = new SessionTail(probe);
		probed.poll();
		pageToStart(probed, 40);
		assert.equal(probed.skippedEntries, expected, `${name}: expected ${expected} unreadable entries`);
		assertRange(ids(probed), 0, 19, `${name}: every complete record survives it`);
		fs.rmSync(probe, { force: true });
	};
	straddler("still-in-the-forward-buffer", 600_000, 0);
	straddler("prefix-spanning-one-page", 4_600_000, 1);
	straddler("prefix-spanning-five-pages", 9_000_000, 1);
});

// 16 ── Render hands the pages back without reading, so between a resize and
// the next poll the records are a generation behind. Every key acts on the file
// as it is: acting on the stale set puts a reader somewhere the next tick takes
// away, and asks the tail to page from an attachment it will refuse.
await scenario("a keypress after a resize acts on the records that exist", async root => {
	const file = path.join(root, "session.jsonl");
	writeSession(file, 700);
	const hub = hubFor(file, root, "stale-keys");
	try {
		hub.render(120);
		hub.handleInput("g");
		hub.render(120);
		hub.handleInput("g");
		const deep = renderedIds(hub.render(120).join("\n"));
		assert(deep.length > 0 && Math.min(...deep) < 300, "the reader is inside paged history");

		hub.render(100);   // a width change releases, deliberately without reading

		hub.handleInput("g");
		const immediate = renderedIds(hub.render(100).join("\n"));
		await sleep(TAIL_POLL_MS + 150);
		const settled = renderedIds(hub.render(100).join("\n"));
		assert(immediate.length > 0 && settled.length > 0, "both frames drew conversation");
		assert.equal(
			Math.min(...immediate),
			Math.min(...settled),
			"g lands where it will still be a tick later, rather than on records the reattach removes",
		);
	} finally {
		hub.dispose();
	}
});

// 17 ── The forward counterpart of the page ceiling. A writer that never emits
// a newline hands the reader a line whose length it alone chooses; holding it
// is a buffer another process sizes, inside pi's own heap. A line longer than
// the window the pane opens on cannot be shown by it whatever happens next, so
// it is given up on and counted — and the reader has to come back afterwards.
await scenario("a forward line the pane could never show is given up, and recovered from", root => {
	const file = path.join(root, "session.jsonl");
	writeSession(file, 1);
	const tail = new SessionTail(file);
	tail.poll();
	assertRange(ids(tail), 0, 0, "one record to start");

	for (let megabyte = 0; megabyte < 6; megabyte++) {
		fs.appendFileSync(file, "x".repeat(1024 * 1024));
		tail.poll();
		assert(
			(tail as unknown as { leftover: Buffer }).leftover.length <= 4 * 1024 * 1024,
			"the buffered line never exceeds the window the pane opens on",
		);
	}
	assert.equal(tail.skippedEntries, 1, "and giving it up is admitted, not silent");

	// The writer finally ends the line and carries on.
	fs.appendFileSync(file, `\n${message(1)}\n`);
	assert(tail.poll(), "the record after it is parsed");
	assertRange(ids(tail), 0, 1, "and the reader is whole again");
});

// 18 ── The match set is held by object because indices drift; the cursor into
// it is an index, and a trim that drops matches from the front moves every
// index after it. Stepping without re-basing applies the step in the old
// array's coordinates and lands k positions out — silently, in the middle of
// the "keep searching a live child while it speaks" workflow.
await scenario("n and N step from where the reader is, after a trim moved everything", async root => {
	const file = path.join(root, "session.jsonl");
	const marked = (id: number): string => JSON.stringify({ type: "message", message: { role: "user", content: `MESSAGE-${id} TARGETWORD` } });
	const lines = [JSON.stringify({ type: "session-info", id: "steps" })];
	for (let index = 0; index < 500; index++) lines.push([100, 200, 300, 400].includes(index) ? marked(index) : message(index));
	fs.writeFileSync(file, `${lines.join("\n")}\n`);

	const hub = hubFor(file, root, "match-steps", "running");
	const state = hub as unknown as { searchMatches: { message?: { content?: unknown } }[]; searchCursor: number };
	const on = (): string => String(state.searchMatches[state.searchCursor]?.message?.content ?? "").split(" ")[0]!;
	try {
		hub.render(120);
		hub.handleInput("/");
		hub.handleInput("TARGETWORD");
		hub.handleInput("\r");
		assert.equal(state.searchMatches.length, 4);
		assert.equal(on(), "MESSAGE-400", "a search lands on the newest match");
		hub.handleInput("n");
		assert.equal(on(), "MESSAGE-300", "n steps one older");

		// The child speaks enough to trim MESSAGE-100 — and its match — away.
		fs.appendFileSync(file, `${Array.from({ length: 35 }, (_, index) => message(500 + index)).join("\n")}\n`);
		await sleep(TAIL_POLL_MS + 150);
		hub.render(120);
		assert.equal(on(), "MESSAGE-300", "the reader has not moved");

		hub.handleInput("n");
		assert.equal(on(), "MESSAGE-200", "and the next step is still one older, not k positions out");
		hub.handleInput("N");
		assert.equal(on(), "MESSAGE-300", "back the way it came");
	} finally {
		hub.dispose();
	}
});

// 19 ── A scroll offset counts lines of one particular conversation. Attaching
// a tail makes it a different one, so an offset carried across is measured
// against nothing. `select` reset before attaching; the scan noticing a session
// file appear under an unchanged selection did not, which parked a reader
// partway up a conversation they never scrolled — with the child's new records
// landing below the fold for good.
await scenario("a session file appearing under the selection attaches at the tail", async root => {
	const file = path.join(root, "appears-later.jsonl");
	const runDir = path.join(asyncRunsRoot(), "appears-later");
	fs.mkdirSync(runDir, { recursive: true });
	const status = (withFile: boolean): string => JSON.stringify({
		runId: "appears-later-run",
		state: "running",
		cwd: root,
		startedAt: Date.now(),
		steps: [{ agent: "appears-later", status: "running", ...(withFile ? { sessionFile: file } : {}) }],
	});
	fs.writeFileSync(path.join(runDir, "status.json"), status(false));

	const tui = { terminal: { rows: 40 }, requestRender: () => {} };
	const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
	const events = { on: () => () => {}, emit: () => {} };
	const hub = new AgentHubComponent(tui as never, theme as never, events as never, () => {}, root);
	try {
		hub.handleInput("f");
		hub.render(120);
		// Scrolling a run that has no conversation yet still moves the offset.
		hub.handleInput("g");
		hub.render(120);

		writeSession(file, 300);
		fs.writeFileSync(path.join(runDir, "status.json"), status(true));
		hub.handleInput("r");
		await sleep(200);
		hub.render(120);

		fs.appendFileSync(file, `${message(999)}\n`);
		await sleep(TAIL_POLL_MS + 150);
		assert(hub.render(120).join("\n").includes("MESSAGE-999"), "the conversation follows from the moment it exists");
	} finally {
		hub.dispose();
	}
});

// 20 ── A search jump that lands on the tail hands the pages back, and that
// reattaches: every record the match set names becomes a different object,
// including the ones whose text is still on the screen. The pane would offer
// "match 5/5 · n older" over a visible match and then answer n with "no longer
// retained".
await scenario("a search jump that reaches the tail keeps its own matches", root => {
	const file = path.join(root, "session.jsonl");
	const marked = (id: number): string => JSON.stringify({ type: "message", message: { role: "user", content: `MESSAGE-${id} FINDME` } });
	const lines = [JSON.stringify({ type: "session-info", id: "tail-jump" })];
	// Matches only at the very end, so the jump lands at offset zero.
	for (let index = 0; index < 700; index++) lines.push(index >= 695 ? marked(index) : message(index));
	fs.writeFileSync(file, `${lines.join("\n")}\n`);

	const hub = hubFor(file, root, "tail-jump");
	const state = hub as unknown as { searchMatches: object[]; searchCursor: number; tail?: { records: object[]; historyLoaded: boolean } };
	try {
		hub.render(120);
		for (let press = 0; press < 6; press++) {
			hub.handleInput("g");
			hub.render(120);
		}
		assert.equal(state.tail?.historyLoaded, true, "the reader is holding pages when the search runs");

		hub.handleInput("/");
		hub.handleInput("FINDME");
		hub.handleInput("\r");
		const frame = hub.render(120).join("\n");
		assert(frame.includes("FINDME"), "the match is on the screen");
		assert.equal(state.tail?.historyLoaded, false, "and landing on the tail handed the pages back");

		const resident = new Set(state.tail?.records ?? []);
		assert.equal(state.searchMatches.filter(match => !resident.has(match)).length, 0, "so the match set names records that exist");
		assert.equal(state.searchMatches.length, 5);

		hub.handleInput("n");
		assert(hub.render(120).join("\n").includes("match 4/5"), "and n steps rather than declaring the matches gone");
	} finally {
		hub.dispose();
	}
});

// 21 ── Two skips can be pending at once. A mid-file attach owes one skip to
// the seam — the half-record the window opened inside — and if that same line
// is longer than the window, the forward reader also gives up on it. Both
// mechanisms then discard, and the second one spends its skip on the first
// whole record after the seam, which is a real message the child wrote.
await scenario("a giant seam line costs one skip, not two", root => {
	const file = path.join(root, "session.jsonl");
	// A record still being written, longer than the whole attach window.
	fs.writeFileSync(file, "Z".repeat(6 * 1024 * 1024));
	const tail = new SessionTail(file);
	tail.poll();
	assert.equal(tail.records.length, 0, "nothing is parseable yet");

	fs.appendFileSync(file, "Z".repeat(1024 * 1024));
	tail.poll();

	// The child finally ends that line and writes two ordinary records.
	fs.appendFileSync(file, `\n${message(1)}\n${message(2)}\n`);
	assert(tail.poll());
	assertRange(ids(tail), 1, 2, "both records after the seam are kept");
	assert(tail.truncatedHead, "and the conversation above the head is still announced");
	// The seam line begins above the head, where the marker already accounts
	// for it; counting it here would count it again from a backward page.
	assert.equal(tail.skippedEntries, 0, "the seam is not also billed as an unreadable entry");
});

// 22 ── Invariant 6, as a check rather than a habit. Each thing the pane says
// is tied to a fact about its own state; this walks a reader through the states
// and holds the claims against the facts. Three of the eleven defects the review
// rounds found were a label that had come loose from what it described.
await scenario("what the pane says tracks what is true", async root => {
	const file = path.join(root, "session.jsonl");
	writeSession(file, 700, "p".repeat(4000));
	const hub = hubFor(file, root, "claims", "running");
	const state = hub as unknown as { lastScroll: number; tail?: { historyLoaded: boolean; truncatedHead: boolean; historyCapped: boolean; skippedEntries: number } };
	try {
		hub.render(120);
		for (const key of ["u", "u", "u", "g", "d", "K", "G", "u", "g", "G"]) {
			hub.handleInput(key);
			const frame = hub.render(120).join("\n");
			const tail = state.tail!;

			// "tail paused" means the forward cursor is parked, and the label
			// rides the indicator row, which exists only when scrolled up.
			const paused = frame.includes("tail paused");
			assert(!paused || tail.historyLoaded, `after ${key}: says paused while the cursor runs`);
			if (state.lastScroll > 0) assert.equal(paused, tail.historyLoaded, `after ${key}: paused label disagrees with the cursor`);

			// The count is what the frame had below it, not a number about the
			// file — and it is the frame's own arithmetic, so a reader holding
			// a place while the child writes watches it climb.
			const newer = /↓ (\d+) newer lines/.exec(frame)?.[1];
			if (newer !== undefined) assert.equal(Number(newer), state.lastScroll, `after ${key}: newer-lines count is not what the frame had below it`);

			// Nothing above means no claim that there is.
			if (!tail.truncatedHead) assert(!frame.includes("earlier conversation omitted"), `after ${key}: claims omission with nothing above`);
			// One next move, never two.
			assert(!(frame.includes("scroll up for more") && frame.includes("y copies the path")), `after ${key}: offers both next moves`);
			// A page is not offered once the pane has stopped giving them.
			if (tail.historyCapped) assert(!frame.includes("scroll up for more"), `after ${key}: offers a page it will not load`);
			// A hole is claimed only where one was made.
			if (tail.skippedEntries === 0) assert(!/could not be read/.test(frame), `after ${key}: claims an unreadable entry with none skipped`);
		}

		// A file that goes away says so, instead of showing what it can no
		// longer read.
		fs.rmSync(file);
		await sleep(TAIL_POLL_MS + 150);
		const gone = hub.render(120).join("\n");
		assert(gone.includes("no longer on disk"), "a vanished file is named");
		assert(!gone.includes("MESSAGE-699"), "and its conversation stops being drawn");
	} finally {
		hub.dispose();
	}
});

// 23 ── The attach window is a count of bytes, not of records, so it can land
// exactly on a line start. There is no fragment to drop then, only a whole
// message that would be thrown away for being first.
await scenario("a record starting exactly on the attach boundary is kept", root => {
	const file = path.join(root, "session.jsonl");
	const MAX = 4 * 1024 * 1024;
	// ~12 KB records, so the window holds well under the 400-record cap and the
	// only thing that could remove the boundary record is the seam skip.
	const seam = JSON.stringify({ type: "message", message: { role: "user", content: "MESSAGE-9999" }, padding: "s".repeat(12_000) });
	const window: string[] = [seam];
	let bytes = Buffer.byteLength(seam) + 1;
	for (let index = 0; ; index++) {
		const line = message(index, "t".repeat(12_000));
		const length = Buffer.byteLength(line) + 1;
		if (bytes + length > MAX) break;
		window.push(line);
		bytes += length;
	}
	// Grow one filler record until the window is exactly MAX bytes, so the
	// attach offset lands precisely on the seam record's first byte.
	let shortfall = MAX - bytes;
	let padding = Math.max(0, shortfall - Buffer.byteLength(message(8888)) - 1);
	for (let attempt = 0; attempt < 8 && shortfall > 0; attempt++) {
		const filler = message(8888, "z".repeat(padding));
		const length = Buffer.byteLength(filler) + 1;
		if (length === shortfall) {
			window.push(filler);
			shortfall = 0;
			break;
		}
		padding += shortfall - length;
	}
	assert.equal(shortfall, 0, "fixture must size the window to the byte");

	const head = [JSON.stringify({ type: "session-info", id: "aligned" })];
	for (let index = 0; index < 40; index++) head.push(message(index, "h".repeat(2000)));
	const headBytes = Buffer.byteLength(`${head.join("\n")}\n`);
	fs.writeFileSync(file, `${head.join("\n")}\n${window.join("\n")}\n`);
	assert.equal(fs.statSync(file).size - MAX, headBytes, "the attach offset must be exactly the seam record's first byte");

	const tail = new SessionTail(file);
	tail.poll();
	assert(tail.records.length < 400, "the cap must not be what trims here");
	assert.equal(String(tail.records[0]?.message?.content), "MESSAGE-9999", "the record at the boundary is a record, not a fragment");
});

// 24 ── Invariant 6 names this one: a notice about run A must never display
// under run B. Notices default to a global slot that every run falls back to,
// so an unkeyed search notice follows the reader to whatever they select next.
// And "no match" is a claim about a conversation the pane may only partly hold.
await scenario("search notices belong to their conversation, and say what they know", async root => {
	for (const name of ["alpha", "beta"]) {
		const runFile = path.join(root, `${name}.jsonl`);
		writeSession(runFile, 20);
		const runDir = path.join(asyncRunsRoot(), name);
		fs.mkdirSync(runDir, { recursive: true });
		fs.writeFileSync(path.join(runDir, "status.json"), JSON.stringify({
			runId: name,
			state: "complete",
			cwd: root,
			startedAt: name === "alpha" ? 2000 : 1000,
			steps: [{ agent: name, status: "complete", sessionFile: runFile }],
		}));
	}
	const hub = new AgentHubComponent(
		{ terminal: { rows: 40 }, requestRender: () => {} } as never,
		{ fg: (_color: string, text: string) => text, bold: (text: string) => text } as never,
		{ on: () => () => {}, emit: () => {} } as never,
		() => {},
		root,
	);
	try {
		hub.handleInput("f");
		hub.render(120);
		hub.handleInput("/");
		hub.handleInput("MESSAGE-5");
		hub.handleInput("\r");
		assert(/match \d+\/\d+/.test(hub.render(120).join("\n")), "the search reports where it landed");
		hub.handleInput("j");
		assert(!/match \d+\/\d+|no match for/.test(hub.render(120).join("\n")), "and that report does not follow to the next run");
	} finally {
		hub.dispose();
	}

	// A truncated conversation can only answer for the part it holds.
	const long = path.join(root, "long.jsonl");
	const lines = [JSON.stringify({ type: "session-info", id: "long" }), JSON.stringify({ type: "message", message: { role: "user", content: "MESSAGE-0 TARGETWORD" } })];
	for (let index = 1; index < 700; index++) lines.push(message(index, "p".repeat(9000)));
	fs.writeFileSync(long, `${lines.join("\n")}\n`);
	const deep = hubFor(long, root, "long");
	try {
		deep.render(120);
		deep.handleInput("/");
		deep.handleInput("TARGETWORD");
		deep.handleInput("\r");
		const frame = deep.render(120).join("\n");
		assert(frame.includes("in what is loaded"), "a flat no would be a claim about history it never read");

		fs.rmSync(long);
		await sleep(TAIL_POLL_MS + 150);
		deep.render(120);
		deep.handleInput("/");
		deep.handleInput("ANYTHING");
		deep.handleInput("\r");
		assert(deep.render(120).join("\n").includes("the session file is gone"), "and a file it cannot read answers with that, not with no-match");
	} finally {
		deep.dispose();
	}
});

// 25 ── Invariant 3, at the one render site that had no treatment: the
// conversation itself. Agent names, models, cwd and bridge replies all pass
// through `sanitizeLine`; the child's own words did not, so an `ESC[2J` it
// wrote — quoting a file it read, or building a command — cleared the reader's
// screen. The treatment has to run per line, because applied whole it strips
// the newlines that ARE the markdown.
await scenario("a child's control bytes do not reach the terminal", root => {
	const ESC = String.fromCharCode(27);
	const BEL = String.fromCharCode(7);
	const file = path.join(root, "session.jsonl");
	const prose = `## Heading\n\n- first item\n- second item\n\n\`\`\`js\nconst x = 1;\n\`\`\`\n\nafter${ESC}[2Jwiped`;
	const assistant = {
		type: "message",
		message: { role: "assistant", content: [
			{ type: "text", text: prose },
			{ type: "thinking", thinking: `secret${ESC}[2Jthought` },
			{ type: "toolCall", id: "c1", name: `bash${ESC}[2J`, arguments: { command: `echo ${ESC}[2Jhi`, nested: { deep: [`x${ESC}[2J`] } } },
		] },
	};
	fs.writeFileSync(file, `${[
		JSON.stringify({ type: "message", message: { role: "user", content: `hello${ESC}[2Jgone${BEL}` } }),
		JSON.stringify(assistant),
		JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "hi" }] } }),
	].join("\n")}\n`);

	const tail = new SessionTail(file);
	tail.poll();

	for (const expandedTools of [false, true]) {
		const drawn = buildChatWindow(tail, 100, { ...renderOptions(root, 800), expandedTools }).lines.join("\n");
		assert.equal(
			(drawn.match(/\x1b\[2J/g) ?? []).length,
			0,
			`expandedTools=${expandedTools}: a clear-screen sequence from the child reached the terminal`,
		);
		// pi writes its own OSC 133 shell markers, which end in BEL; the child's
		// bare BEL must not survive alongside them.
		const bells = (drawn.match(/\x07/g) ?? []).length - (drawn.match(/\x1b\]133;[A-C]\x07/g) ?? []).length;
		assert.equal(bells, 0, `expandedTools=${expandedTools}: the child's BEL reached the terminal`);
	}

	// The treatment must not cost what the pane exists for: pi's own rendering.
	const plain = buildChatWindow(tail, 100, renderOptions(root, 800)).lines
		.map(line => line.replace(/\x1b\[[0-9;:?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, ""))
		.join("\n");
	assert(plain.includes("Heading"), "the heading survives");
	assert.equal((plain.match(/first item|second item/g) ?? []).length, 2, "both bullets survive");
	assert(plain.includes("const x = 1"), "the code block survives");
	assert(plain.includes("echo hi"), "the tool call still renders its command");

	// Shapes the copy has to walk that a naive one would miss: a bare string
	// where a block object was expected, an argument key rather than a value,
	// an argument nested past the walk's own bound, and a structure built to
	// exhaust it. Nothing raw may come out of any of them.
	const shapes: Array<[string, unknown]> = [
		["bare string in the content array", [`bare${ESC}[2Jstring`, { type: "text", text: "ok" }]],
		["argument key", [{ type: "text", text: "c" }, { type: "toolCall", id: "k", name: "some_unknown_tool", arguments: { [`key${ESC}[2J`]: "v" } }]],
		["argument array", [{ type: "text", text: "c" }, { type: "toolCall", id: "a", name: "some_unknown_tool", arguments: { items: [`a${ESC}[2Jb`] } }]],
	];
	let nested: unknown = { leaf: `boom${ESC}[2J` };
	for (let level = 0; level < 5000; level++) nested = { level: nested };
	shapes.push(["argument nested past the walk's bound", [{ type: "text", text: "c" }, { type: "toolCall", id: "n", name: "some_unknown_tool", arguments: nested }]]);

	for (const [what, content] of shapes) {
		const probe = path.join(root, "shape.jsonl");
		fs.writeFileSync(probe, `${JSON.stringify({ type: "message", message: { role: "assistant", content } })}\n`);
		const probed = new SessionTail(probe);
		probed.poll();
		for (const expandedTools of [false, true]) {
			const drawn = buildChatWindow(probed, 110, { ...renderOptions(root, 600), expandedTools }).lines.join("\n");
			assert.equal((drawn.match(/\x1b\[2J/g) ?? []).length, 0, `${what} (expanded=${expandedTools}) reached the terminal`);
		}
		fs.rmSync(probe, { force: true });
	}

	// The record is the session record, shared with the search index and the
	// render cache. Sanitizing copies; it does not edit what was read.
	const stored = tail.records[1]?.message?.content as Array<{ text?: string; name?: string }>;
	assert(stored[0]!.text!.includes(`${ESC}[2J`), "the parsed record still holds exactly what the file held");
	assert(stored[2]!.name!.includes(`${ESC}[2J`), "including in the tool call");
});

// 26 ── The fields the treatment did not walk. `AssistantMessageComponent`
// prints `message.errorMessage` raw when a turn ends in an error or an abort,
// and pi writes that from whatever the provider said. And "pi neutralises tool
// results" holds only for their text: on a terminal that cannot draw images —
// tmux, screen, VS Code, which is where this pane runs — an image block's
// mimeType goes straight into "[Image: …]", and bash's renderer puts
// `details.fullOutputPath` straight into its "Full output" row.
await scenario("the fields around the conversation are foreign too", async root => {
	const ESC = String.fromCharCode(27);
	// pi-coding-agent bundles its own pi-tui; its renderers ask that instance.
	const nestedPath = path.join(process.cwd(), "node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-tui/dist/index.js");
	const instances = [await import("@earendil-works/pi-tui")];
	if (fs.existsSync(nestedPath)) instances.push(await import(nestedPath));
	const restore = instances.map(instance => (instance as { getCapabilities(): object }).getCapabilities());
	for (const instance of instances) {
		const forced = instance as { setCapabilities(value: object): void; getCapabilities(): object };
		forced.setCapabilities({ ...forced.getCapabilities(), images: null });
	}

	try {
		const file = path.join(root, "session.jsonl");
		fs.writeFileSync(file, `${[
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "error", errorMessage: `provider exploded${ESC}[2Jwipe` } },
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "aborted" }], stopReason: "aborted", errorMessage: `stopped${ESC}[2Jwipe` } },
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "look" }, { type: "toolCall", id: "r1", name: "read", arguments: { filePath: "/tmp/shot.png" } }] } },
			{ type: "message", message: { role: "toolResult", toolCallId: "r1", content: [{ type: "image", data: "AAAA", mimeType: `image/png${ESC}[2Jevil` }] } },
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "run" }, { type: "toolCall", id: "b1", name: "bash", arguments: { command: "ls" } }] } },
			{ type: "message", message: { role: "toolResult", toolCallId: "b1", content: [{ type: "text", text: `out\u009bevil\u007f\u2028split` }], details: { fullOutputPath: `/tmp/x${ESC}[2Jevil` } } },
		].map(record => JSON.stringify(record)).join("\n")}\n`);

		const tail = new SessionTail(file);
		tail.poll();
		for (const expandedTools of [false, true]) {
			const drawn = buildChatWindow(tail, 110, { ...renderOptions(root, 900), expandedTools }).lines.join("\n");
			assert.equal((drawn.match(/\x1b\[2J/g) ?? []).length, 0, `expanded=${expandedTools}: a clear-screen sequence reached the terminal`);
			// pi's own result sanitiser keeps these; a terminal still acts on them.
			assert.equal((drawn.match(/[\u007f-\u009f\u2028\u2029]/g) ?? []).length, 0, `expanded=${expandedTools}: DEL/C1/separator survived in a result`);
		}
		// Non-vacuous: the image fallback has to have actually been drawn, or
		// this fixture proves nothing about the mimeType path.
		const expanded = buildChatWindow(tail, 110, { ...renderOptions(root, 900), expandedTools: true }).lines.join("\n");
		assert(expanded.includes("[Image:"), "the fixture must exercise the no-image fallback, or it proves nothing about mimeType");
	} finally {
		instances.forEach((instance, index) => (instance as { setCapabilities(value: object): void }).setCapabilities(restore[index]!));
	}
});

// 27 ── A JSON object may carry an own "__proto__" key. Assigning it while
// copying sets the prototype instead of a property, and the subtree then
// vanishes from anything enumerating own keys — which is how pi draws
// arguments. The treatment must not lose what it was only meant to clean.
await scenario("an argument named __proto__ survives being sanitized", root => {
	const file = path.join(root, "session.jsonl");
	fs.writeFileSync(file, `${JSON.stringify({ type: "message", message: { role: "assistant", content: [
		{ type: "text", text: "call" },
		{ type: "toolCall", id: "p1", name: "some_unknown_tool", arguments: JSON.parse('{"__proto__":{"cmd":"KEPT"},"normal":1}') },
	] } })}\n`);
	const tail = new SessionTail(file);
	tail.poll();
	const drawn = buildChatWindow(tail, 110, { ...renderOptions(root, 600), expandedTools: true }).lines.join("\n");
	assert(drawn.includes("normal"), "the ordinary key renders");
	assert(drawn.includes("KEPT"), "and so does the one named __proto__");
});

// 28 ── Reach is counted in records, not in reads. A record larger than a page
// takes several reads to cross, and each of those yields nothing; when reads
// were the budget, they spent it on silence. On a real 50 MiB session six of
// eight reads returned no records and the reader got 69 records of history
// instead of the 1600 the ceiling allows — worst on exactly the sessions this
// exists for.
await scenario("records larger than a page do not spend the reader's reach", root => {
	const file = path.join(root, "session.jsonl");
	// Ordinary conversation with multi-megabyte tool output between chunks, so
	// crossing it takes reads that produce nothing.
	const lines = [JSON.stringify({ type: "session-info", id: "heavy" })];
	let id = 0;
	for (let block = 0; block < 12; block++) {
		for (let n = 0; n < 40; n++, id++) lines.push(message(id));
		lines.push(JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: `big-${block}`, content: [{ type: "text", text: "X".repeat(2_600_000) }] } }));
	}
	for (let n = 0; n < 420; n++, id++) lines.push(message(id));
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
	assert(fs.statSync(file).size > 25 * 1024 * 1024, "fixture must be big enough to need many reads");

	const tail = new SessionTail(file);
	tail.poll();
	const attached = tail.records.length;

	let motions = 0;
	let worst = 0;
	while (tail.truncatedHead && !tail.historyCapped) {
		assert(motions++ < 80, "paging must converge");
		const started = process.hrtime.bigint();
		assert(tail.loadOlderPage(), "a motion that is neither capped nor at the start must move something");
		worst = Math.max(worst, Number(process.hrtime.bigint() - started) / 1_000_000);
	}

	const gained = tail.records.length - attached;
	assert(gained > 400, `history has to survive the big records (gained ${gained})`);
	// One motion stays a keypress: it reads until it has something to show,
	// bounded, rather than handing back a press that did nothing.
	assert(worst < 250, `one motion must stay responsive (worst ${worst.toFixed(0)} ms)`);
	assertRange(ids(tail), ids(tail)[0]!, ids(tail).at(-1)!, "and what it loaded is one unbroken run");
});

// ── IV-0004: the reader's place is held by content, not by distance ────────
//
// A position counted as lines up from the newest is moved by every append, so
// a child that keeps writing walked the reader down its own conversation: `g`
// put the first record at the top and three five-record appends left it at
// record 15. Every scrolled-back position drifted the same way; `g` is only
// where the landmark made it visible. It happens exactly when the session is
// fully resident, because holding pages parks the forward cursor — which is
// the young child a reader is actually watching.

/** A hub over `count` ordinary records, with a name of its own so the run dirs
 * under the shared artifact root cannot collide. */
function anchoredHub(root: string, name: string, count: number, padding = ""): { hub: AgentHubComponent; file: string } {
	const file = path.join(root, `${name}.jsonl`);
	writeSession(file, count, padding);
	return { hub: hubFor(file, root, name, "running"), file };
}

/** Everything the pane says about where it is, read the way the fuzz reads it. */
function place(hub: AgentHubComponent): { follow: boolean; lastScroll: number; chatAnchor?: { record: object; line: number } } {
	return hub as unknown as { follow: boolean; lastScroll: number; chatAnchor?: { record: object; line: number } };
}

const topId = (hub: AgentHubComponent): number | undefined => renderedIds(hub.render(120).join("\n"))[0];
const newerCount = (hub: AgentHubComponent): number | undefined => {
	const found = /↓ (\d+) newer lines/.exec(hub.render(120).join("\n"))?.[1];
	return found === undefined ? undefined : Number(found);
};
const appendRecords = (file: string, from: number, count: number): void => {
	fs.appendFileSync(file, `${Array.from({ length: count }, (_, index) => message(from + index)).join("\n")}\n`);
};

// 30 ── The defect, as the reader met it. One press of `g`, then a child that
// keeps writing: the start of the conversation stays at the top of the pane,
// and the only number that moves is the count of what is below.
await scenario("g holds the start of the conversation while the child writes", async root => {
	const { hub, file } = anchoredHub(root, "g-holds", 60);
	try {
		hub.render(120);
		hub.handleInput("g");
		assert.equal(topId(hub), 0, "g puts the first record at the top");
		assert.equal(place(hub).follow, false, "and leaves the tail");
		let below = newerCount(hub)!;
		assert(below > 0, "with a count of what is below it");

		for (let round = 0; round < 3; round++) {
			appendRecords(file, 60 + round * 5, 5);
			await sleep(TAIL_POLL_MS + 150);
			assert.equal(topId(hub), 0, `after ${(round + 1) * 5} appended records the start is still the start`);
			const now = newerCount(hub)!;
			assert(now > below, `and the count of newer lines climbs (${below} → ${now})`);
			below = now;
		}
		assert.equal(place(hub).follow, false, "none of which resumed following");

		// The way back is the reader's, and it is still one press.
		hub.handleInput("G");
		assert.equal(place(hub).follow, true, "G follows again");
		assert(hub.render(120).join("\n").includes("MESSAGE-74"), "and lands on everything written meanwhile");
	} finally {
		hub.dispose();
	}
});

// 31 ── The same for a position nobody would call a landmark, and where
// following begins: at the tail, and nowhere short of it. A motion is also a
// delta against the frame the reader saw, so two presses before one frame have
// to land where two presses land.
await scenario("a scrolled-back reader keeps their place, and only the tail follows", async root => {
	// Where two presses land when each gets its own frame — the reference a
	// held key has to match. Built first, in its own pane over the same
	// fixture, because the claim is that the two are the same place and
	// "somewhere inside the conversation" is not a claim at all: a gauntlet
	// round dropped the second press's motion entirely and this scenario
	// passed. It still does against an upward-only version of that mutation,
	// which no other scenario reaches.
	const stepwise = anchoredHub(root, "stepwise", 60);
	let oneAtATime: number | undefined;
	try {
		stepwise.hub.render(120);
		stepwise.hub.handleInput("u");
		stepwise.hub.render(120);
		stepwise.hub.handleInput("u");
		stepwise.hub.render(120);
		oneAtATime = topId(stepwise.hub);
	} finally {
		stepwise.hub.dispose();
	}

	const { hub, file } = anchoredHub(root, "place", 60);
	try {
		hub.render(120);
		hub.handleInput("u");
		hub.handleInput("u");
		const twoAtOnce = topId(hub);
		const reached = newerCount(hub)!;
		assert(reached > 0, "two half-page motions leave the tail");
		assert(twoAtOnce !== undefined && twoAtOnce > 0, "and land inside the conversation");
		assert.equal(twoAtOnce, oneAtATime, "two presses before one frame land where two presses land");

		appendRecords(file, 60, 5);
		await sleep(TAIL_POLL_MS + 150);
		assert.equal(topId(hub), twoAtOnce, "an append does not move the row the reader is reading");
		assert(newerCount(hub)! > reached, "it moves the count of what is below it");

		// Down, but not all the way: still a place, not the tail.
		hub.handleInput("d");
		hub.render(120);
		assert.equal(place(hub).follow, false, "a motion short of the tail does not resume following");
		assert(newerCount(hub)! > 0, "and still says what is below");

		// All the way down is the tail, and the tail is following.
		for (let press = 0; press < 60 && !place(hub).follow; press++) {
			hub.handleInput("d");
			hub.render(120);
		}
		assert.equal(place(hub).follow, true, "reaching the bottom follows");
		assert.equal(newerCount(hub), undefined, "with nothing below to count");
		assert(hub.render(120).join("\n").includes("MESSAGE-64"), "on the newest record");
	} finally {
		hub.dispose();
	}
});

// 32 ── A jump is a place like any other. The match stayed put while the child
// wrote, or the pane walked the reader off the thing they searched for.
await scenario("a search jump stays on its match while the child writes", async root => {
	const { hub, file } = anchoredHub(root, "jump", 300);
	try {
		hub.render(120);
		for (const key of ["/", "M", "E", "S", "S", "A", "G", "E", "-", "4", "2", "\r"]) hub.handleInput(key);
		const frame = hub.render(120).join("\n");
		assert(frame.includes("MESSAGE-42"), "the jump lands on its match");
		assert.equal(place(hub).follow, false, "away from the tail");
		const held = topId(hub);

		appendRecords(file, 300, 20);
		await sleep(TAIL_POLL_MS + 150);
		assert(hub.render(120).join("\n").includes("MESSAGE-42"), "and the match is still on screen after the child writes");
		assert.equal(topId(hub), held, "at the same row of the same record");
	} finally {
		hub.dispose();
	}
});

/** A conversation of tool calls whose rendered height really does change when
 * expanded. `read` is one pi registers a renderer for, so it summarises
 * collapsed and prints its lines expanded — measured 180 → 544 lines over 30
 * calls. A tool with NO registered renderer (`echo`) draws the same rows
 * either way, which made the first version of scenario 33 test nothing: it
 * passed on the code that has the defect. */
function writeToolSession(file: string, count: number, resultLines: number): void {
	const lines = [JSON.stringify({ type: "session-info", id: "tools" })];
	for (let index = 0; index < count; index++) {
		lines.push(JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `MESSAGE-${index}` }, { type: "toolCall", id: `call-${index}`, name: "read", arguments: { filePath: `/tmp/read-${index}.txt` } }] } }));
		lines.push(JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: `call-${index}`, content: [{ type: "text", text: Array.from({ length: resultLines }, (_, row) => `out-${index}-${row}`).join("\n") }] } }));
	}
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
}

// 33 ── Expanding tool output changes the height of every group on the screen,
// so a distance from the bottom lands somewhere else entirely. The record the
// reader was reading is still the record they were reading.
await scenario("expanding tool output keeps the record the reader is on", root => {
	const file = path.join(root, "expand.jsonl");
	writeToolSession(file, 60, 8);

	// The fixture's own property, measured off the builder rather than off a
	// frame: `linesKnown` counts what a walk produced, which shrinks as groups
	// grow, so it cannot say whether the CONVERSATION got taller. Without this
	// check the scenario proves nothing — its first version used `echo`, which
	// pi has no renderer for, so it drew identical rows either way and passed
	// against the code that has the defect.
	const measured = new SessionTail(file);
	measured.poll();
	const wholeThing = { ...renderOptions(root), scroll: 100_000 };
	const collapsedHeight = buildChatWindow(measured, 120, wholeThing).linesKnown;
	const expandedHeight = buildChatWindow(measured, 120, { ...wholeThing, expandedTools: true }).linesKnown;
	assert(expandedHeight > collapsedHeight * 1.4, `expanding must change the fixture's height (${collapsedHeight} → ${expandedHeight})`);

	const hub = hubFor(file, root, "expand", "running");
	// Which record the pane is holding, as opposed to which records are on the
	// screen. "Still visible somewhere" was the first version of this check and
	// it could not fail: a reviewer deleted the snap — leaving the reader four
	// rows into expanded tool output with the record it belongs to above the
	// fold — and all 47 scenarios passed, because the record was still drawn
	// further down. The claim is that it is at the TOP, whole.
	const anchoredId = (): number | undefined => {
		const record = place(hub).chatAnchor?.record as { message?: { content?: unknown } } | undefined;
		const found = record === undefined ? null : /MESSAGE-(\d+)/.exec(JSON.stringify(record.message?.content ?? ""));
		return found === null ? undefined : Number(found[1]);
	};
	try {
		hub.render(120);
		hub.handleInput("u");
		hub.handleInput("u");
		const before = topId(hub);
		assert(before !== undefined && before > 0, "the reader is somewhere inside the conversation");

		for (const toggle of ["expanding", "collapsing again"]) {
			hub.handleInput("x");
			hub.render(120);
			const held = anchoredId();
			assert.equal(place(hub).chatAnchor?.line, 0, `${toggle} puts the reader on their record's first row`);
			assert.equal(topId(hub), held, `${toggle} draws that record at the top of the pane, not merely on screen`);
			assert(held !== undefined && Math.abs(held - before!) <= 1, `${toggle} keeps the record they were reading (MESSAGE-${held} for MESSAGE-${before})`);
		}
	} finally {
		hub.dispose();
	}
});

// 34 ── The sharpest version: the lines arrive INSIDE the anchored record's own
// group, below the row the reader is on, when a pending call's result lands.
// The row must not move, and a record with unresolved calls is never cached,
// so this is the group the pane rebuilds every frame.
await scenario("a result landing under the anchored record does not move it", async root => {
	const file = path.join(root, "pending.jsonl");
	const lines = [
		JSON.stringify({ type: "session-info", id: "pending" }),
		JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "MESSAGE-0" }, { type: "toolCall", id: "late", name: "echo", arguments: {} }] } }),
	];
	for (let index = 1; index <= 50; index++) lines.push(message(index));
	fs.writeFileSync(file, `${lines.join("\n")}\n`);

	const hub = hubFor(file, root, "pending", "running");
	try {
		hub.render(120);
		hub.handleInput("g");
		assert.equal(topId(hub), 0, "the reader is on the record whose call has not come back");
		const below = newerCount(hub)!;

		fs.appendFileSync(file, `${JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: "late", content: [{ type: "text", text: "LATE-RESULT" }] } })}\n`);
		await sleep(TAIL_POLL_MS + 150);
		assert.equal(topId(hub), 0, "the result renders into their group without moving their row");
		assert(newerCount(hub)! > below, "the group grew below them");
	} finally {
		hub.dispose();
	}
});

// 35 ── The one place the pane still moves under a reader, and the reason it is
// a different thing from the defect. The forward trim drops records off the
// front of a conversation the reader still has; a reader standing on the front
// is standing on records that are being dropped, so the pane puts them on the
// oldest one left, under the marker that is now true of what they were reading.
//
// It is not the drift: nothing is measured against a moving bottom, and the row
// they were reading is gone rather than displaced. It is also confined — a
// reader anywhere but the trimmed window holds, and this session is pinned at
// the 400-record cap, so every append trims. What must hold is that they land
// on a record that exists, keep their distance from the tail, and never get
// silently returned to it.
await scenario("a trim under the reader lands them on the oldest record left", async root => {
	const { hub, file } = anchoredHub(root, "trim", 400);
	const tailOf = (): { records: object[] } => (hub as unknown as { tail: { records: object[] } }).tail;
	try {
		hub.render(120);
		hub.handleInput("g");
		assert.equal(topId(hub), 0, "the reader is at the start of a fully resident session");
		assert(place(hub).lastScroll > 0, "and away from the tail");

		appendRecords(file, 400, 50);
		await sleep(TAIL_POLL_MS + 150);
		const frame = hub.render(120).join("\n");
		assert.equal(topId(hub), 50, "the trim took records 0-49, so record 50 is the nearest place left");
		assert.equal(place(hub).follow, false, "which is a place, not the tail");
		assert(frame.includes("earlier conversation omitted"), "under a marker that is now true of it");

		// Every further append trims again, and every time the answer is the
		// same one: the oldest record that is actually there.
		for (let round = 0; round < 3; round++) {
			appendRecords(file, 450 + round * 5, 5);
			await sleep(TAIL_POLL_MS + 150);
			const oldest = recordId(tailOf().records[0] as { message?: { content?: unknown } });
			assert.equal(topId(hub), oldest, `round ${round}: the reader is on the oldest record still resident`);
			assert.equal(place(hub).follow, false, `round ${round}: and has not been handed back to the tail`);
			assert(newerCount(hub)! > 0, `round ${round}: with the distance to it counted honestly`);
		}
	} finally {
		hub.dispose();
	}
});

// 36 ── A rewrite is a different conversation, and a place in the old one is
// measured against nothing — the rule a scroll offset needed too, told apart
// from a trim by the attachment it was taken under.
await scenario("a rewrite under the reader returns them to the tail", async root => {
	const { hub, file } = anchoredHub(root, "rewrite", 60);
	try {
		hub.render(120);
		hub.handleInput("g");
		// The frame is what turns the press into a place, and a place is what
		// this is about: before it, the pane is holding a motion, not an anchor.
		hub.render(120);
		assert.notEqual(place(hub).chatAnchor, undefined, "the reader has a place in the conversation on screen");
		assert.equal(place(hub).follow, false, "away from the tail");

		fs.rmSync(file);
		fs.writeFileSync(file, `${[JSON.stringify({ type: "session-info", id: "replaced" }), ...Array.from({ length: 30 }, (_, index) => message(900 + index))].join("\n")}\n`);
		await sleep(TAIL_POLL_MS + 150);

		// The frame is where the pane notices: a `requestRender` the host has
		// not answered yet leaves the old place in the fields, which is why
		// this reads the frame first and the fields after it.
		assert(hub.render(120).join("\n").includes("MESSAGE-929"), "a different file under the same name is drawn from its newest record");
		assert.equal(place(hub).follow, true, "followed, not held at a place in the conversation that is gone");
		assert.equal(place(hub).chatAnchor, undefined, "with no anchor into it left behind");
	} finally {
		hub.dispose();
	}
});

// 37 ── The marker row is a place too. `g` on a session too big to page whole
// lands on the row that says the top of the pane is not the start of the
// session, and keeping it is the difference between a pane that admits there
// is more above and one that silently claims it is showing the beginning.
await scenario("g holds the marker row, not the record under it", root => {
	const file = path.join(root, "ceiling.jsonl");
	writeSession(file, 2600, "p".repeat(3000));
	const hub = hubFor(file, root, "ceiling", "running");
	try {
		hub.render(120);
		hub.handleInput("g");
		const first = hub.render(120).join("\n");
		assert(first.includes("earlier conversation omitted"), "the pane says the conversation continues above");
		assert(first.includes("y copies the path"), "and hands the rest to pi, having stopped paging");
		const top = topId(hub);

		// No key, no append: the same place has to draw the same frame, or the
		// pane would walk itself a row per render.
		//
		// Each frame is forced through a rebuild. Without that this loop reads
		// the memo three times and asserts against a cached string — it passed
		// with the `line = −1` convention deleted, which is the one defect it
		// exists to catch, because the resolve it claims to exercise never ran.
		// A gauntlet reviewer found it by deleting the convention and watching
		// all 47 scenarios pass.
		for (let frame = 0; frame < 3; frame++) {
			hub.invalidate();
			const again = hub.render(120).join("\n");
			assert.equal(place(hub).chatAnchor?.line, -1, `frame ${frame}: the place is still the marker row above the oldest record`);
			assert(again.includes("earlier conversation omitted"), `frame ${frame}: so the marker survives being re-resolved`);
			assert.equal(topId(hub), top, `frame ${frame}: and so does the row under it`);
		}
	} finally {
		hub.dispose();
	}
});

// 38 ── Review round: a motion the frame cannot answer. The first
// implementation dropped the anchor the moment a key set a scroll request, so a
// frame with no conversation to resolve against — the file gone — cleared the
// request and left the pane following, with `lastScroll` still counting the
// place it had just given up: `↓ 22 newer lines` under "no longer on disk".
await scenario("a motion while the file is gone leaves the reader where they were", async root => {
	const { hub, file } = anchoredHub(root, "gone", 60);
	try {
		hub.render(120);
		hub.handleInput("u");
		hub.handleInput("u");
		hub.render(120);
		const held = newerCount(hub)!;
		assert(held > 0 && place(hub).chatAnchor !== undefined, "the reader has a place");

		fs.rmSync(file);
		await sleep(TAIL_POLL_MS + 150);
		assert(hub.render(120).join("\n").includes("no longer on disk"), "the pane says the file is gone");

		hub.handleInput("u");
		const frame = hub.render(120).join("\n");
		assert.equal(place(hub).follow, false, "a frame that could not answer the motion does not resume following");
		assert.notEqual(place(hub).chatAnchor, undefined, "the place is kept for when the file is back");
		assert.equal(place(hub).lastScroll, held, "and the count of what was below it is kept with it");
		assert.equal(place(hub).follow, place(hub).lastScroll === 0, "following and having nothing below agree");
		assert(frame.includes("no longer on disk"), "over the same honest message");
		// The indicator is a claim about the frame's lines, and this frame has
		// none: "22 newer lines" under "no longer on disk" counts below nothing.
		assert.equal(newerCount(hub), undefined, "with no count printed under a body that is not the conversation");
	} finally {
		hub.dispose();
	}
});

// 39 ── Review round: a memo is a frame of one attachment. A reattach replaces
// every record and can land on the same count with the same truncated head,
// and the memo key had neither way to tell — so the pane kept drawing the
// parked records over the reattached tail while saying it followed. The shape
// that reaches it: pages held with the count unchanged, a child writing past
// the cap meanwhile, then the resize path's release-without-read and a key
// whose resync reattaches to a tail of exactly 400 again.
//
// Holding pages without records takes a line longer than the attach window
// PLUS one motion's read budget (4 + 8 MiB): a motion reads until it has
// records to show, so anything shorter is crossed in one press and the head
// reaches byte zero — which changes the shape and hides the hole. A 1.3 MB
// line, the first version of this fixture, did exactly that.
await scenario("a reattach landing on the same shape does not wear the old frame", root => {
	const file = path.join(root, "same-shape.jsonl");
	const lines = [
		JSON.stringify({ type: "session-info", id: "same-shape" }),
		JSON.stringify({ type: "message", message: { role: "user", content: "GIANT" }, padding: "G".repeat(13_000_000) }),
	];
	for (let index = 0; index < 400; index++) lines.push(message(index));
	fs.writeFileSync(file, `${lines.join("\n")}\n`);

	const hub = hubFor(file, root, "same-shape", "running");
	const state = hub as unknown as { follow: boolean; tail: { records: unknown[]; truncatedHead: boolean; historyLoaded: boolean; attachments: number; poll(): boolean } };
	try {
		hub.render(120);
		assert.equal(state.tail.records.length, 400, "the attach window holds exactly the short records");
		assert(state.tail.truncatedHead, "with the giant line above them");

		// Up to the loaded top and one more: the page lands inside the giant
		// line, holds no records, and parks the cursor.
		for (let press = 0; press < 200 && !state.tail.historyLoaded; press++) {
			hub.handleInput("\x1b[5~");
			hub.render(120);
		}
		assert(state.tail.historyLoaded, "a page is held");
		assert.equal(state.tail.records.length, 400, "and it brought no records");
		assert(state.tail.truncatedHead, "the head is still above");
		const attachment = state.tail.attachments;

		// The child writes past the cap; the parked cursor consumes none of it.
		fs.appendFileSync(file, `${Array.from({ length: 400 }, (_, index) => message(400 + index)).join("\n")}\n`);
		// A resize releases without reading and draws a frame from the parked
		// records — whose count and truncated head the reattached tail will
		// match exactly.
		hub.render(100);
		assert.equal(state.follow, true, "the resize returned to the tail");
		assert.equal(state.tail.attachments, attachment, "without reading yet");

		// A key nav mode ignores: its resync reattaches, and nothing else
		// touches the memo.
		hub.handleInput("\x1b[C");
		const frame = hub.render(100).join("\n");
		assert.equal(state.tail.attachments, attachment + 1, "the key's resync reattached");
		assert.equal(state.tail.records.length, 400, "to the same count");
		assert(state.tail.truncatedHead, "with the same truncated head");
		assert(frame.includes("MESSAGE-799"), "and the frame is of the reattached tail, not the parked one");
	} finally {
		hub.dispose();
	}
});

// ── Adversarial round 1 (a second model, cold, against 48d8c45) ─────────────

// 40 ── F1. The file is replaced under an anchored reader and, before the timer
// notices, they press `g`. `loadOlderPage` detects the rewrite, reattaches, and
// goes on paging the NEW file, so the frame arrives holding pages under an
// anchor from the old one. The attachment check gave the place up — and with
// it the request, so the tail branch saw nothing to release: following, cursor
// parked, the child's next line never shown. Two rules now: an absolute motion
// is answered on the file that is there, and a frame at the tail always
// releases.
await scenario("a rewrite detected while paging cannot leave the pane following with pages held", root => {
	const file = path.join(root, "replaced.jsonl");
	writeSession(file, 1300, "p".repeat(4000));
	const hub = hubFor(file, root, "replaced", "running");
	const state = hub as unknown as { follow: boolean; tail: { historyLoaded: boolean; attachments: number; poll(): boolean } };
	try {
		hub.render(120);
		hub.handleInput("u");
		hub.handleInput("u");
		hub.render(120);
		assert.equal(state.follow, false, "the reader holds a place in the first file");
		const attachment = state.tail.attachments;

		fs.rmSync(file);
		fs.writeFileSync(file, `${[JSON.stringify({ type: "session-info", id: "replaced-2" }), ...Array.from({ length: 1400 }, (_, index) => message(index, "q".repeat(4000)))].join("\n")}\n`);
		hub.handleInput("g");
		hub.render(120);
		assert.equal(state.tail.attachments, attachment + 1, "g's paging detected the replacement and reattached");
		assert(!(state.follow && state.tail.historyLoaded), "following never holds pages");
		assert.equal(topId(hub), 0, "and g is answered on the file that is there: its start");

		hub.handleInput("G");
		hub.render(120);
		fs.appendFileSync(file, `${message(99999)}\n`);
		if (state.tail.poll()) hub.invalidate();
		assert(hub.render(120).join("\n").includes("MESSAGE-99999"), "the child's next line arrives");
	} finally {
		hub.dispose();
	}
});

// 41 ── F2. A poll lands between the frame the reader saw and their keypress —
// pi debounces a frame by up to 16 ms, so a held key hits this on many ticks.
// A motion measured as `lastScroll + delta` was measured against a bottom the
// poll had already moved: "up one" landed five records DOWN. A motion from the
// place the reader holds cannot be moved by what arrived below it.
await scenario("a poll between the frame and the key does not turn up into down", root => {
	const { hub, file } = anchoredHub(root, "between", 60);
	const state = hub as unknown as { tail: { poll(): boolean } };
	try {
		hub.render(120);
		hub.handleInput("u");
		hub.handleInput("u");
		hub.render(120);
		const before = topId(hub)!;
		const placeBefore = place(hub).chatAnchor!;
		const rowBefore = (hub as unknown as { chatMemo: { lines: string[] } }).chatMemo.lines[0];

		appendRecords(file, 60, 5);
		if (state.tail.poll()) hub.invalidate();   // the timer's consuming half, and no frame yet
		hub.handleInput("K");
		const after = topId(hub)!;
		assert(after <= before, `K moves up or holds, never down (top ${before} → ${after})`);
		assert(before - after <= 1, `and by at most one record for one row (top ${before} → ${after})`);
		// Both of which a K that did nothing would satisfy — the reviewer's
		// point. It has to have moved: a different row of the same record, or
		// the record above.
		const placeAfter = place(hub).chatAnchor!;
		assert(placeAfter.record !== placeBefore.record || placeAfter.line === placeBefore.line - 1, "and it moved: one row up within the record, or into the one above");
		assert.notEqual((hub as unknown as { chatMemo: { lines: string[] } }).chatMemo.lines[0], rowBefore, "so the top row is a different row");
	} finally {
		hub.dispose();
	}
});

// 42 ── F3. The anchored walk stopped on the anchor's record. When the groups
// below it shrank (`x` collapsing them) or the pane grew, it drew what it had
// walked — twelve rows of twenty-two, the rest blank — and claimed to follow a
// conversation that could have filled the pane. The walk now fills the window.
await scenario("a frame is never blank below a conversation that could fill it", root => {
	const file = path.join(root, "fill.jsonl");
	writeToolSession(file, 60, 8);
	const tui = { terminal: { rows: 40 }, requestRender: () => {} };
	const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
	const events = { on: () => () => {}, emit: () => {} };
	const runDir = path.join(asyncRunsRoot(), "fill");
	fs.mkdirSync(runDir, { recursive: true });
	fs.writeFileSync(path.join(runDir, "status.json"), JSON.stringify({ runId: "fill-run", state: "running", cwd: root, startedAt: Date.now(), steps: [{ agent: "fill", status: "running", sessionFile: file }] }));
	const hub = new AgentHubComponent(tui as never, theme as never, events as never, () => {}, root);
	const memo = (): { lines: string[]; height: number } => (hub as unknown as { chatMemo: { lines: string[]; height: number } }).chatMemo;
	try {
		hub.handleInput("f");
		hub.render(120);
		hub.handleInput("x");
		hub.render(120);
		for (const key of ["K", "K", "K"]) hub.handleInput(key);
		hub.render(120);
		assert(place(hub).chatAnchor !== undefined, "the reader holds a place a few rows up, in expanded groups");

		hub.handleInput("x");
		const collapsed = hub.render(120).join("\n");
		assert.equal(memo().lines.length, memo().height, "collapsing fills the pane");
		assert(collapsed.includes("MESSAGE-59") && collapsed.includes("MESSAGE-58"), "with the tail, including the record the reader was on");

		// The same when the pane grows under a place.
		hub.handleInput("K");
		hub.handleInput("K");
		hub.render(120);
		tui.terminal.rows = 60;
		hub.render(120);
		assert.equal(memo().lines.length, memo().height, "a taller pane is filled too");
	} finally {
		hub.dispose();
	}
});

// ── Adversarial round 2 (the same reviewer, against 3906358) ────────────────

// 43 ── R2-F2. Two presses inside one render debounce that together reach the
// tail. The first clears the memo; the second, trusting `lastScroll` only
// while the memo lived, went to the builder, whose tail branch releases
// without reading — so the parked child's newest line waited for the next
// poll. A keypress does not make the frame's count stale; only a consuming
// poll or a height change does, and that is what `frameStale` records.
await scenario("two presses in one debounce that reach the tail land there with a read", root => {
	const file = path.join(root, "held-d.jsonl");
	writeSession(file, 1300, "p".repeat(4000));
	const hub = hubFor(file, root, "held-d", "running");
	const state = hub as unknown as { follow: boolean; lastScroll: number; tail: { historyLoaded: boolean } };
	try {
		hub.render(120);
		hub.handleInput("g");
		hub.render(120);
		assert(state.tail.historyLoaded, "pages are held");
		// Down a frame at a time until two half-pane presses would reach the tail.
		for (let press = 0; press < 5000 && state.lastScroll > 22; press++) {
			hub.handleInput("d");
			hub.render(120);
		}
		assert(state.lastScroll > 11 && state.lastScroll <= 22, `two presses from the tail, not one (${state.lastScroll} rows)`);
		assert(state.tail.historyLoaded, "with pages still held, so the cursor is parked");
		fs.appendFileSync(file, `${message(55555, "p".repeat(4000))}\n`);

		hub.handleInput("d");
		hub.handleInput("d");
		const frame = hub.render(120).join("\n");
		assert.equal(state.follow, true, "the second press reached the tail");
		assert(!state.tail.historyLoaded, "and handed the pages back");
		assert(frame.includes("MESSAGE-55555"), "with the read that makes the tail the tail, so the parked line is already on screen");
	} finally {
		hub.dispose();
	}
});

// 44 ── R2-F3. A search landing was an absolute count computed at the keypress;
// a poll inside the debounce shifted the whole window by what it consumed and
// the match left the screen under a notice that still said "match 1/1". The
// landing is a place now: FROM the match, moved by nothing.
await scenario("a search landing survives a poll inside the debounce", root => {
	const { hub, file } = anchoredHub(root, "landing", 300);
	const state = hub as unknown as { tail: { poll(): boolean } };
	try {
		hub.render(120);
		for (const key of ["/", "M", "E", "S", "S", "A", "G", "E", "-", "4", "2", "\r"]) hub.handleInput(key);
		appendRecords(file, 300, 5);
		if (state.tail.poll()) hub.invalidate();   // consumed before the frame the jump asked for
		const frame = hub.render(120).join("\n");
		assert(frame.includes("MESSAGE-42"), "the match is on screen");
		assert.equal(topId(hub), 42, "on the top row, where the jump put it");
	} finally {
		hub.dispose();
	}
});

// 45 ── R2-F4 / Q1. Invariant 11 was true in code and pinned by nothing: the
// builder's tail branch releases, but a frame that cannot build has no tail
// branch. Pages loaded by `g`'s reattach, the file gone inside the debounce,
// the frame drawn: following, with pages, until some later frame built. The
// choke point in `render` releases on every frame that ends following.
await scenario("a frame that ends following ends without pages, even one that could not build", root => {
	const file = path.join(root, "vanish.jsonl");
	writeSession(file, 1300, "p".repeat(4000));
	const hub = hubFor(file, root, "vanish", "running");
	const state = hub as unknown as { follow: boolean; tail: { historyLoaded: boolean; poll(): boolean } };
	try {
		hub.render(120);
		hub.handleInput("u");
		hub.handleInput("u");
		hub.render(120);
		fs.rmSync(file);
		fs.writeFileSync(file, `${[JSON.stringify({ type: "session-info", id: "vanish-2" }), ...Array.from({ length: 1400 }, (_, index) => message(index, "q".repeat(4000)))].join("\n")}\n`);
		hub.handleInput("g");
		assert(state.tail.historyLoaded, "g reattached inside its paging and holds pages on the replacement");

		fs.renameSync(file, `${file}.away`);
		if (state.tail.poll()) hub.invalidate();
		const frame = hub.render(120).join("\n");
		assert(frame.includes("no longer on disk"), "the frame could not build");
		assert.equal(state.follow, true, "and ends following");
		assert(!state.tail.historyLoaded, "without pages: a frame that could not build still released");

		fs.renameSync(`${file}.away`, file);
		if (state.tail.poll()) hub.invalidate();
		hub.render(120);
		fs.appendFileSync(file, `${message(77777, "q".repeat(4000))}\n`);
		if (state.tail.poll()) hub.invalidate();
		assert(hub.render(120).join("\n").includes("MESSAGE-77777"), "so the child's next line arrives once the file is back");
	} finally {
		hub.dispose();
	}
});

// 46 ── Q4. The marker row shifts every span by one. Scenario 37 pins that for
// the first span (the anchor ON the marker); nothing pinned it for a place
// further down on a frame that has the marker in it — which only an upward
// motion that walks back to the first record produces. The reviewer showed a
// shift-by-two for non-first spans passed everything. So: land on a record
// well below the marker, page up, and check the top row against the whole
// conversation laid out by the builder itself.
await scenario("a page up lands exactly a page above, on a frame with the marker row in it", root => {
	const { hub, file } = anchoredHub(root, "shift", 20);
	const state = hub as unknown as { lastPaneHeight: number; lastChatWidth: number; chatMemo?: { lines: string[] }; tail: SessionTail };
	try {
		hub.render(120);
		// A marker row without a truncated head: a forward line the pane gives
		// up on — which takes a line that exceeds the window with no newline in
		// anything read so far (scenario 18's shape; a newline arriving in the
		// same read as the crossing parses the line whole) — then a record it
		// can read.
		for (let megabyte = 0; megabyte < 5; megabyte++) {
			fs.appendFileSync(file, "x".repeat(1024 * 1024));
			if (state.tail.poll()) hub.invalidate();
		}
		fs.appendFileSync(file, `\n${message(20)}\n`);
		if (state.tail.poll()) hub.invalidate();
		hub.render(120);
		assert.equal(state.tail.skippedEntries, 1, "the marker has something to say");
		const width = state.lastChatWidth;
		const whole = buildChatWindow(state.tail, width, { ...renderOptions(root, 10_000), scroll: 100_000 });
		assert(whole.lines[0]!.includes("could not be read"), "row 0 of the whole conversation is the marker");

		// Where a window sits in the whole conversation: the offset at which
		// all its rows match. One row is not enough — every group opens on the
		// same blank spacer row, and the first one is right under the marker.
		const locate = (window: string[]): number => {
			for (let at = 0; at + window.length <= whole.lines.length; at++) {
				if (window.every((row, index) => whole.lines[at + index] === row)) return at;
			}
			return -1;
		};

		for (const key of ["/", "M", "E", "S", "S", "A", "G", "E", "-", "8", "\r"]) hub.handleInput(key);
		hub.render(120);
		assert.equal(topId(hub), 8, "the search put MESSAGE-8 on the top row");
		const from = locate(state.chatMemo!.lines);
		const page = state.lastPaneHeight;
		assert(from > 0 && from - page >= 0, `that window (row ${from}) has a page (${page}) above it`);

		hub.handleInput("\x1b[5~");
		hub.render(120);
		assert.equal(locate(state.chatMemo!.lines), from - page, `PgUp lands exactly ${page} rows above, in the geometry the marker row shifted`);
	} finally {
		hub.dispose();
	}
});

// ── Adversarial round 3 (the same reviewer, against 8d22478) ────────────────

// 47 ── R3-F1. Two round-two sites assumed a pending relative request was
// measured from the frame's own place — `reachesTail` compares `lastScroll`
// against it, and `x` re-bases it to the anchor. The relative search landing
// is the second kind of relative request, measured from the match, and the
// code did not tell them apart: `d` inside the debounce after `/…⏎` compared
// the previous place's count and landed on the tail, throwing the jump away
// under a notice that still said `match 1/1`; `x` moved the jump back to the
// pre-search place. Both apply only to a request from the frame's own anchor.
await scenario("a key inside the debounce after a search landing moves from the match", root => {
	const { hub } = anchoredHub(root, "nudge", 300);
	const search = (): void => { for (const key of ["/", "M", "E", "S", "S", "A", "G", "E", "-", "4", "2", "\r"]) hub.handleInput(key); };
	try {
		// From the tail: find it, then nudge down half a pane before the frame.
		hub.render(120);
		search();
		hub.handleInput("d");
		hub.render(120);
		assert.equal(place(hub).follow, false, "d after a landing is a motion from the match, not a landing on the tail");
		const nudged = topId(hub)!;
		assert(nudged >= 42 && nudged - 42 <= 5, `and half a pane below the match is a few records on (top ${nudged})`);

		// From the tail: find it, then one row down before the frame.
		hub.handleInput("G");
		hub.render(120);
		search();
		hub.handleInput("J");
		assert.equal(topId(hub), 42, "one row down from the match's first row is still its group");
		assert.equal(place(hub).follow, false, "and not the tail");

		// From a place near the tail: find it, then expand before the frame.
		hub.handleInput("G");
		hub.render(120);
		hub.handleInput("u");
		hub.render(120);
		search();
		hub.handleInput("x");
		assert(hub.render(120).join("\n").includes("MESSAGE-42"), "x keeps the jump on the match, not the place the search left");
	} finally {
		hub.dispose();
	}
});

// 48 ── Gauntlet round 3. A poll that gives up on a forward line bumps the
// count of entries it could not read and appends nothing, so it returns false
// and the pane never clears its memo. The marker row is built from that count,
// so the frame goes on saying the conversation is whole while the tail knows
// it is not — AGENTS.md invariant 6, through the one door the memo key had
// left open. The key carries `skippedEntries` for this; nothing pinned it, and
// removing it left all 47 scenarios and the fuzz clean.
await scenario("an entry the pane gave up on reaches the marker without a keypress", root => {
	const file = path.join(root, "gave-up.jsonl");
	// Short enough that the window reaches the oldest record while following,
	// which is the only state that draws a marker at all.
	writeSession(file, 4);
	const hub = hubFor(file, root, "gave-up", "running");
	const state = hub as unknown as { tail: { poll(): boolean; skippedEntries: number }; chatMemo?: { atOldest: boolean } };
	try {
		hub.render(120);
		assert.equal(state.chatMemo?.atOldest, true, "the frame shows the whole conversation");
		assert(!hub.render(120).join("\n").includes("could not be read"), "and claims nothing was lost");

		// A line longer than the window the pane opens on, arriving without the
		// newline that would end it: the reader gives up on it and counts it.
		// Every one of these polls appends no record, so none of them clears
		// the memo — which is the whole point.
		let cleared = 0;
		for (let megabyte = 0; megabyte < 5; megabyte++) {
			fs.appendFileSync(file, "x".repeat(1024 * 1024));
			if (state.tail.poll()) {
				hub.invalidate();
				cleared++;
			}
		}
		assert.equal(state.tail.skippedEntries, 1, "the reader gave up on exactly one entry");
		assert.equal(cleared, 0, "and no poll along the way cleared the pane's memo");
		assert(hub.render(120).join("\n").includes("1 entry could not be read"), "the very next frame says so anyway");
	} finally {
		hub.dispose();
	}
});

// 49 ── Gauntlet round 3, fallback challenge. A frame built while pages were
// held describes a tail that the same frame then releases, and the marker's
// last clause is built from exactly that — so the rows say "paging is
// exhausted, copy the path" at the instant a page is what the reader can ask
// for. Correcting itself depended on the indicator row changing the viewport
// height on that transition, which is luck rather than a rule. The frame is
// drawn and not cached, so the next one redraws from what is true.
await scenario("a frame whose own release outdated it is not cached", root => {
	const file = path.join(root, "released.jsonl");
	// IV-0003's zero-row shape, which is what reaches the release inside a
	// build: results whose calls are not resident draw nothing, so the window
	// has nowhere to scroll and the place collapses to the tail. Past the
	// reach ceiling, so `g` stops with history still above it — a fixture that
	// reaches byte zero has no marker at all and proves nothing.
	const lines = [JSON.stringify({ type: "session-info", id: "released" })];
	for (let index = 0; index < 2200; index++) {
		lines.push(JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: `orphan-${index}`, content: [{ type: "text", text: `r${index}` }] }, padding: "p".repeat(1000) }));
	}
	fs.writeFileSync(file, `${lines.join("\n")}\n`);

	const hub = hubFor(file, root, "released", "running");
	const state = hub as unknown as { chatMemo?: unknown; tail: { truncatedHead: boolean; historyCapped: boolean; historyLoaded: boolean } };
	const offer = (frame: string): string => frame.includes("y copies the path") ? "handoff" : frame.includes("scroll up for more") ? "page" : "none";
	try {
		hub.render(120);
		hub.handleInput("g");
		const drawn = hub.render(120).join("\n");
		assert(!state.tail.historyLoaded, "the build reached the tail and handed the pages back");
		assert(state.tail.truncatedHead, "with history still above, so a marker is drawn at all");
		assert.equal(offer(drawn), "handoff", "and those rows describe the tail that had the pages");
		assert.equal(state.chatMemo, undefined, "so the frame keeps no cache of itself");

		const frame = hub.render(120).join("\n");
		assert.equal(offer(frame), "page", "and the next frame offers the page the tail now allows");
	} finally {
		hub.dispose();
	}
});

// 50 ── Gauntlet round 3, fallback challenge, survivors 1 and 2. Both are the
// same decision: whether the last frame's count of what was below it can still
// be trusted at the keypress. `x` changes every group's height, so the count it
// produced is not the count the new heights would produce — which is why `x`
// goes through `invalidate()` and not a bare memo clear, and why `reachesTail`
// consults `frameStale` rather than `lastScroll` alone. Both mutations survived
// 49 scenarios and the fuzz.
await scenario("a height change makes the last frame's count untrustworthy for a landing", root => {
	const file = path.join(root, "stale-count.jsonl");
	// Tool groups that grow when expanded, and enough of them to page: the
	// landing has to be one the reader could plausibly reach with pages held.
	const lines = [JSON.stringify({ type: "session-info", id: "stale-count" })];
	for (let index = 0; index < 400; index++) {
		lines.push(JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `MESSAGE-${index}` }, { type: "toolCall", id: `call-${index}`, name: "read", arguments: { filePath: `/tmp/read-${index}.txt` } }] }, padding: "p".repeat(6000) }));
		lines.push(JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: `call-${index}`, content: [{ type: "text", text: Array.from({ length: 20 }, (_, row) => `out-${index}-${row}`).join("\n") }] } }));
	}
	fs.writeFileSync(file, `${lines.join("\n")}\n`);

	const hub = hubFor(file, root, "stale-count", "running");
	const state = hub as unknown as { follow: boolean; lastScroll: number; frameStale: boolean; tail: { historyLoaded: boolean } };
	try {
		hub.render(120);
		// A place a little way up, with the frame's count current.
		hub.handleInput("u");
		hub.render(120);
		assert.equal(state.follow, false, "the reader holds a place");
		assert.equal(state.frameStale, false, "and the frame's count is current");
		const beforeToggle = state.lastScroll;
		assert(beforeToggle > 0, "with something below it");

		// Expanding changes every group's height, so that count describes a
		// layout that no longer exists — even though no record moved.
		hub.handleInput("x");
		assert.equal(state.frameStale, true, "expanding marks the count as no longer describing the frame");

		// A downward motion big enough to reach the tail under the OLD count
		// but not under the new one. Trusting the old count lands on the tail;
		// the place has to survive instead.
		hub.handleInput("d");
		hub.render(120);
		assert.equal(state.follow, false, "so a motion measured against it does not land on the tail");
		assert.equal(state.frameStale, false, "and the frame that answered it is current again");

		// And the pane still agrees with itself.
		assert.equal(state.follow, state.lastScroll === 0, "following is exactly having nothing below the frame");
	} finally {
		hub.dispose();
	}
});

fs.rmSync(SANDBOX, { recursive: true, force: true });
console.log(`\nALL ${passed.length} SESSION VIEW SCENARIOS PASSED`);
