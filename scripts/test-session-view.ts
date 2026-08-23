import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import assert from "node:assert/strict";

import { initTheme } from "@earendil-works/pi-coding-agent";
import { AgentHubComponent } from "../src/hub.ts";
import { buildChatWindow, buildOldestChatWindow, SessionTail } from "../src/session-view.ts";

initTheme("dark");

function tempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function message(id: number, padding = ""): string {
	return JSON.stringify({
		type: "message",
		message: { role: "user", content: `MESSAGE-${id}` },
		...(padding ? { padding } : {}),
	});
}

function orphanResult(id: number): string {
	return JSON.stringify({
		type: "message",
		message: { role: "toolResult", toolCallId: `orphan-${id}`, content: [] },
	});
}

function recordId(record: { message?: { content?: unknown } }): number {
	const match = /^MESSAGE-(\d+)$/.exec(String(record.message?.content));
	assert(match, `unexpected session record: ${String(record.message?.content)}`);
	return Number(match[1]);
}

function ids(tail: SessionTail): number[] {
	return tail.records.map(record => recordId(record));
}

function renderedIds(text: string): number[] {
	return [...text.matchAll(/MESSAGE-(\d+)/g)].map(match => Number(match[1]));
}

function assertSequence(actual: number[], expectedStart: number, expectedEnd: number): void {
	assert.deepEqual(actual, Array.from({ length: expectedEnd - expectedStart + 1 }, (_, index) => expectedStart + index));
}

function syntheticHub(projectRoot: string, sessionFile: string, agent: string): { hub: AgentHubComponent; runsRoot: string } {
	const runsRoot = tempDir("hub-runs-");
	const runDir = path.join(runsRoot, agent);
	fs.mkdirSync(runDir, { recursive: true });
	fs.writeFileSync(path.join(runDir, "status.json"), JSON.stringify({
		runId: `${agent}-run`,
		state: "complete",
		cwd: projectRoot,
		startedAt: Date.now(),
		steps: [{ agent, status: "complete", sessionFile }],
	}));
	const tui = { terminal: { rows: 40 }, requestRender: () => {} };
	const theme = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	};
	const events = {
		on: (_event: string, _handler: (data: unknown) => void) => () => {},
		emit: (_event: string, _data: unknown) => {},
	};
	const hub = new AgentHubComponent(tui as never, theme as never, events, () => {}, projectRoot, undefined, undefined, runsRoot);
	hub.handleInput("f");
	return { hub, runsRoot };
}

// Initial attach is bounded by both the byte window and the record cap. This
// file is deliberately larger than 4 MiB while leaving several hundred older
// records inside the initial byte window, before the 400-record cap.
{
	const root = tempDir("hub-session-pages-");
	const file = path.join(root, "large.jsonl");
	const padding = "p".repeat(8500);
	const total = 700;
	const lines = [JSON.stringify({ type: "session", id: "synthetic" })];
	for (let index = 0; index < total; index++) lines.push(message(index, padding));
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
	assert(fs.statSync(file).size > 4 * 1024 * 1024, "fixture must exceed the initial byte page");

	const tail = new SessionTail(file);
	assert.equal(tail.poll(), true);
	assert.equal(tail.records.length, 400, "initial attach must retain at most 400 records");
	assert(tail.truncatedHead, "initial attach must advertise omitted history");
	assert.equal(ids(tail)[0], 300, "initial records must be the newest capped records");

	// The first backward page must reach records that were trimmed even though
	// they were inside the initial 4 MiB read; a cursor stuck at the byte-page
	// start would fail this smaller-than-4-MiB boundary case below.
	assert(tail.loadOlderPage(), "first backward page should make progress");
	assert(ids(tail).some(id => id < 300), "records trimmed inside the initial byte window must be reachable");

	let pageCount = 1;
	while (tail.truncatedHead) {
		assert(pageCount < 32, "backward paging must make bounded progress");
		assert(tail.loadOlderPage(), "each backward page should make progress");
		pageCount++;
	}
	assertSequence(ids(tail), 0, total - 1);
	assert.equal(new Set(ids(tail)).size, total, "backward seams must not duplicate records");

	// Append polling remains a forward operation after older pages are resident.
	fs.appendFileSync(file, `${message(total)}\n`);
	assert(tail.poll(), "append after paging must be observed");
	assertSequence(ids(tail), 0, total);

	// A JSONL record split across polls, including a split UTF-8 code point,
	// stays in the byte leftover and lands exactly once when completed.
	const split = JSON.stringify({ type: "message", message: { role: "user", content: "MESSAGE-701" }, unicode: "🦄" });
	const splitBytes = Buffer.from(`${split}\n`);
	fs.appendFileSync(file, splitBytes.subarray(0, splitBytes.length - 2));
	assert.equal(tail.poll(), false, "an incomplete split line is not a record yet");
	fs.appendFileSync(file, splitBytes.subarray(splitBytes.length - 2));
	assert(tail.poll(), "the completed split line must be observed");
	assert.equal(tail.records.filter(record => String(record.message?.content) === "MESSAGE-701").length, 1);

	// Malformed lines are skipped without disturbing the next valid append.
	fs.appendFileSync(file, "{not-json\n");
	assert.equal(tail.poll(), false);
	fs.appendFileSync(file, `${message(702)}\n`);
	assert(tail.poll());
	assert.equal(ids(tail).filter(id => id === 702).length, 1);

	// A same-path rewrite that remains large enough to avoid the shrink check
	// must still reset through the byte anchor rather than stitch transcripts.
	const beforeRewriteSize = fs.statSync(file).size;
	const rewrittenLines = [JSON.stringify({ type: "session", id: "rewritten" })];
	for (let index = 0; index < total; index++) rewrittenLines.push(message(1000 + index, padding));
	fs.writeFileSync(file, `${rewrittenLines.join("\n")}\n`);
	assert(fs.statSync(file).size >= beforeRewriteSize, "rewrite fixture must avoid the shrink branch");
	assert(tail.poll(), "same-path rewrite must reset through the anchor");
	assert(tail.records.every(record => recordId(record) >= 1000), "rewritten records must replace old pages");

	// An in-place shrink/rewrite clears all resident pages and reattaches the
	// replacement conversation instead of stitching old and new records.
	const replacement = [JSON.stringify({ type: "session", id: "replacement" }), message(900), message(901)].join("\n") + "\n";
	fs.writeFileSync(file, replacement);
	assert(tail.poll(), "shrink/rewrite must reset the reader");
	assert.deepEqual(ids(tail), [900, 901]);
	assert(!tail.truncatedHead);

	fs.unlinkSync(file);
	assert(tail.poll(), "missing file transition must be reported");
	assert.equal(tail.fileExists, false);
	fs.writeFileSync(file, `${message(902)}\n`);
	assert(tail.poll(), "a recreated file must reattach safely");
	assert.deepEqual(ids(tail), [902]);

	fs.rmSync(root, { recursive: true, force: true });
	console.log(`✓ SessionTail large paging, seams, append, rewrite and missing-file checks (${pageCount} pages)`);
}

// A file below 4 MiB but over 400 records proves the record-cap seam itself is
// a paging boundary; no initial byte truncation can make this history visible.
{
	const root = tempDir("hub-session-cap-");
	const file = path.join(root, "cap.jsonl");
	const lines = [JSON.stringify({ type: "session", id: "cap" })];
	for (let index = 0; index < 450; index++) lines.push(message(index, "c".repeat(5000)));
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
	assert(fs.statSync(file).size < 4 * 1024 * 1024);
	const tail = new SessionTail(file);
	tail.poll();
	assert.equal(tail.records.length, 400);
	assert.equal(ids(tail)[0], 50);
	assert(tail.truncatedHead);

	// Same-inode, same-birthtime, same-size rewrites on either side of the
	// backward seam must reset even though the forward tail anchor is unchanged.
	const original = fs.readFileSync(file);
	const originalStat = fs.statSync(file);
	const assertStableIdentity = (): void => {
		const current = fs.statSync(file);
		assert.equal(current.ino, originalStat.ino);
		assert.equal(current.dev, originalStat.dev);
		assert.equal(Math.trunc(current.birthtimeMs), Math.trunc(originalStat.birthtimeMs));
		assert.equal(current.size, originalStat.size);
	};
	const headOffset = Buffer.byteLength(`${lines.slice(0, 51).join("\n")}\n`);
	const beforeSeam = Buffer.from(original);
	assert.equal(beforeSeam[headOffset - 4], "c".charCodeAt(0));
	beforeSeam[headOffset - 4] = "d".charCodeAt(0);
	assert(beforeSeam.subarray(-64).equals(original.subarray(-64)));
	fs.writeFileSync(file, beforeSeam);
	assertStableIdentity();
	assert(tail.poll(), "a rewrite immediately before the head seam must reset");
	assert.equal(ids(tail)[0], 50);
	assert.equal(tail.resultGeneration, 0);
	fs.writeFileSync(file, original);
	assertStableIdentity();
	assert(tail.poll(), "restoring the before-seam bytes must reset again");

	const afterSeam = Buffer.from(original);
	const oldHeadRecord = Buffer.from("MESSAGE-50");
	const headPosition = afterSeam.indexOf(oldHeadRecord, headOffset);
	assert.equal(headPosition, headOffset + Buffer.from('{"type":"message","message":{"role":"user","content":"').length);
	Buffer.from("UPDATED-50").copy(afterSeam, headPosition);
	assert(afterSeam.subarray(-64).equals(original.subarray(-64)));
	fs.writeFileSync(file, afterSeam);
	assertStableIdentity();
	assert(tail.poll(), "a rewrite immediately after the head seam must reset");
	assert(tail.records.some(record => String(record.message?.content) === "UPDATED-50"));
	assert(!tail.records.some(record => String(record.message?.content) === "MESSAGE-50"));
	fs.writeFileSync(file, original);
	assertStableIdentity();
	assert(tail.poll(), "restoring the same-size source must reset again");

	assert(tail.loadOlderPage());
	assertSequence(ids(tail), 0, 449);
	assert(!tail.truncatedHead);

	// At true byte zero only the after-side anchor exists. It still must detect
	// a header-only rewrite and fresh-attach the bounded newest records.
	const firstLoadedRecord = tail.records[0];
	const atByteZero = Buffer.from(original);
	const headerId = atByteZero.indexOf(Buffer.from('"id":"cap"'));
	assert(headerId >= 0 && headerId < 64);
	Buffer.from('"id":"zap"').copy(atByteZero, headerId);
	assert(atByteZero.subarray(-64).equals(original.subarray(-64)));
	fs.writeFileSync(file, atByteZero);
	assertStableIdentity();
	assert(tail.poll(), "the head anchor at byte zero must detect a header rewrite");
	assert.equal(ids(tail)[0], 50, "rewrite reset must fresh-attach the bounded newest records");
	assert.notEqual(tail.records[0], firstLoadedRecord, "records from before the rewrite must not remain stitched in place");
	assert.equal(tail.bufferedLineBytes, 0);
	assert.equal(tail.lastBackwardReadBytes, 0);
	fs.rmSync(root, { recursive: true, force: true });
	console.log("✓ SessionTail reaches records trimmed solely by the initial 400-record cap");
}

// Missing-path invalidation cannot rely on inode identity: a surviving hard
// link can recreate the same inode/dev/birthtime, size and sampled bytes.
{
	const root = tempDir("hub-session-hardlink-");
	const file = path.join(root, "session.jsonl");
	const keeper = path.join(root, "keeper.jsonl");
	const lines = [JSON.stringify({ type: "session", id: "hardlink" })];
	for (let index = 0; index < 450; index++) lines.push(message(index));
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
	fs.linkSync(file, keeper);
	const identity = fs.statSync(file, { bigint: true });
	const tail = new SessionTail(file);
	tail.poll();
	const firstObjects = new Set(tail.records);
	const firstEpoch = tail.attachmentEpoch;

	fs.unlinkSync(file);
	assert(tail.poll(), "poll missing transition must invalidate the active attachment");
	assert.equal(tail.fileExists, false);
	assert(tail.attachmentEpoch > firstEpoch);
	fs.linkSync(keeper, file);
	const recreated = fs.statSync(file, { bigint: true });
	assert.equal(recreated.ino, identity.ino);
	assert.equal(recreated.dev, identity.dev);
	assert.equal(recreated.birthtimeNs, identity.birthtimeNs);
	assert.equal(recreated.size, identity.size);
	assert(tail.poll(), "same-inode recreation must fresh attach");
	assert(tail.records.every(record => !firstObjects.has(record)), "no record object may survive the missing/recreate boundary");

	const secondObjects = new Set(tail.records);
	fs.unlinkSync(file);
	assert(tail.loadOlderPage(), "loadOlderPage missing transition must also invalidate the attachment");
	assert.equal(tail.fileExists, false);
	fs.linkSync(keeper, file);
	assert(tail.poll(), "recreation after a paging miss must fresh attach");
	assert(tail.records.every(record => !secondObjects.has(record)));
	const trimEpoch = tail.recordsEpoch;
	fs.appendFileSync(file, `${message(450)}\n`);
	assert(tail.poll());
	assert(tail.recordsEpoch > trimEpoch, "forward 400-record trimming must invalidate stale record references");
	assert.equal(tail.records.length, 400);
	assert.equal(recordId(tail.records.at(-1)!), 450);
	assert.equal(new Set(tail.records).size, tail.records.length);
	fs.rmSync(root, { recursive: true, force: true });
	console.log("✓ same-inode hard-link recreation invalidates poll and paging attachments before append");
}

// ctimeNs catches an equal-size middle rewrite outside the head/tail anchors;
// append growth still follows the existing anchor path without false reset.
{
	const root = tempDir("hub-session-ctime-");
	const file = path.join(root, "middle.jsonl");
	const padding = "m".repeat(1000);
	const lines = [JSON.stringify({ type: "session", id: "ctime" })];
	for (let index = 0; index < 450; index++) lines.push(message(index, padding));
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
	const original = fs.readFileSync(file);
	const before = fs.statSync(file, { bigint: true });
	const tail = new SessionTail(file);
	tail.poll();
	const oldObjects = new Set(tail.records);
	const oldEpoch = tail.attachmentEpoch;
	const headOffset = Buffer.byteLength(`${lines.slice(0, 51).join("\n")}\n`);
	const position = original.indexOf(Buffer.from("MESSAGE-200"));
	assert(position > headOffset + 64 && position < original.length - 64, "rewrite must sit outside both sampled seams");
	const fd = fs.openSync(file, "r+");
	try {
		assert.equal(fs.writeSync(fd, Buffer.from("UPDATED-200"), 0, 11, position), 11);
	} finally {
		fs.closeSync(fd);
	}
	const after = fs.statSync(file, { bigint: true });
	assert.equal(after.ino, before.ino);
	assert.equal(after.dev, before.dev);
	assert.equal(after.birthtimeNs, before.birthtimeNs);
	assert.equal(after.size, before.size);
	assert.notEqual(after.ctimeNs, before.ctimeNs, "fixture requires a high-resolution change token");
	const rewritten = fs.readFileSync(file);
	assert(rewritten.subarray(0, 64).equals(original.subarray(0, 64)));
	assert(rewritten.subarray(headOffset - 64, headOffset + 64).equals(original.subarray(headOffset - 64, headOffset + 64)));
	assert(rewritten.subarray(-64).equals(original.subarray(-64)));
	assert(tail.poll(), "equal-size middle rewrite must fresh reset through ctimeNs");
	assert(tail.attachmentEpoch > oldEpoch);
	assert(tail.records.every(record => !oldObjects.has(record)));
	assert(tail.records.some(record => String(record.message?.content) === "UPDATED-200"));
	assert(!tail.records.some(record => String(record.message?.content) === "MESSAGE-200"));
	const freshEpoch = tail.attachmentEpoch;
	fs.appendFileSync(file, `${message(450)}\n`);
	assert(tail.poll(), "append after a ctime reset must use only the fresh generation");
	assert.equal(tail.attachmentEpoch, freshEpoch, "append growth must not be mistaken for a ctime rewrite");
	assert.equal(tail.records.length, 400);
	assert.equal(String(tail.records.at(-1)?.message?.content), "MESSAGE-450");
	assert(tail.records.every(record => !oldObjects.has(record)));
	fs.rmSync(root, { recursive: true, force: true });
	console.log("✓ ctimeNs detects an anchor-invisible equal-size middle rewrite without breaking append");
}

// A pending append changes ctime before backward paging consumes it. Growth is
// allowed through the old anchors, then the forward poll consumes the append.
{
	const root = tempDir("hub-session-page-append-");
	const file = path.join(root, "page-append.jsonl");
	const lines = [JSON.stringify({ type: "session", id: "page-append" })];
	for (let index = 0; index < 450; index++) lines.push(message(index));
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
	const tail = new SessionTail(file);
	tail.poll();
	const epoch = tail.attachmentEpoch;
	fs.appendFileSync(file, `${message(450)}\n`);
	assert(tail.loadOlderPage(), "pending append must not make backward paging look like a rewrite");
	assert.equal(tail.attachmentEpoch, epoch);
	assertSequence(ids(tail), 0, 449);
	assert(tail.poll(), "forward poll must consume the append left pending during paging");
	assertSequence(ids(tail), 0, 450);
	assert.equal(tail.attachmentEpoch, epoch);
	fs.rmSync(root, { recursive: true, force: true });
	console.log("✓ backward paging coexists with a pending ctime-changing append");
}

// Forward reads stage every cursor/parser mutation until a post-read stat. A
// same-size generation swap injected in that window must never become visible.
{
	const root = tempDir("hub-session-forward-race-");
	const file = path.join(root, "race.jsonl");
	const generation = (label: string, count: number): string => {
		const lines = [JSON.stringify({ type: "session", id: label })];
		for (let index = 0; index < count; index++) {
			lines.push(JSON.stringify({ type: "message", message: { role: "user", content: `${label}-${String(index).padStart(4, "0")}` } }));
		}
		return `${lines.join("\n")}\n`;
	};
	fs.writeFileSync(file, generation("OLD", 450));
	let injectRewrite = false;
	const tail = new SessionTail(file, {
		afterForwardRead: () => {
			if (!injectRewrite) return;
			injectRewrite = false;
			fs.writeFileSync(file, generation("NEW", 451));
		},
	});
	assert(tail.poll());
	fs.appendFileSync(file, JSON.stringify({ type: "message", message: { role: "user", content: "OLD-0450" } }) + "\n");
	injectRewrite = true;
	assert(tail.poll(), "rewrite race must return only after a bounded fresh attachment");
	assert.equal(tail.records.length, 400);
	assert(tail.records.every(record => String(record.message?.content).startsWith("NEW-")), "first returned state must contain one generation only");
	assert(!tail.records.some(record => String(record.message?.content).startsWith("OLD-")));
	fs.rmSync(root, { recursive: true, force: true });
	console.log("✓ post-read token discards an injected same-size generation race before parser commit");
}

// Growth injected after read is a pure append: commit only the bytes already
// read, then leave the later bytes for the next poll without resetting.
{
	const root = tempDir("hub-session-forward-append-race-");
	const file = path.join(root, "append-race.jsonl");
	fs.writeFileSync(file, `${message(0)}\n`);
	let injectAppend = false;
	const tail = new SessionTail(file, {
		afterForwardRead: () => {
			if (!injectAppend) return;
			injectAppend = false;
			fs.appendFileSync(file, `${message(2)}\n`);
		},
	});
	assert(tail.poll());
	const epoch = tail.attachmentEpoch;
	fs.appendFileSync(file, `${message(1)}\n`);
	injectAppend = true;
	assert(tail.poll());
	assert.deepEqual(ids(tail), [0, 1], "bytes appended after the staged read wait for the next poll");
	assert.equal(tail.attachmentEpoch, epoch);
	assert(tail.poll());
	assert.deepEqual(ids(tail), [0, 1, 2]);
	assert.equal(tail.attachmentEpoch, epoch);
	fs.rmSync(root, { recursive: true, force: true });
	console.log("✓ post-read growth commits only staged bytes and consumes the later append next poll");
}

// A 50 MiB / 5000-record fixture proves every backward frame is one byte
// page plus one viewport walk, regardless of how much history is resident.
{
	const root = tempDir("hub-session-performance-");
	const file = path.join(root, "large.jsonl");
	const padding = "x".repeat(10_000);
	const lines = [JSON.stringify({ type: "session", id: "performance" })];
	for (let index = 0; index < 5000; index++) lines.push(message(index, padding));
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
	const size = fs.statSync(file).size;
	assert(size > 48 * 1024 * 1024, "performance fixture must exceed 48 MiB");
	const tail = new SessionTail(file);
	tail.poll();
	assert.equal(tail.records.length, 400);
	const options = {
		tui: { requestRender: () => {} } as never,
		cwd: root,
		expandedTools: false,
		dim: (text: string) => text,
		viewHeight: 24,
		scroll: 0,
	};
	let pages = 0;
	let maxRead = 0;
	let maxVisited = 0;
	let maxFrameMs = 0;
	while (tail.truncatedHead) {
		assert(pages++ < 100, "performance fixture must converge in bounded pages");
		const started = process.hrtime.bigint();
		assert(tail.loadOlderPage());
		const window = buildOldestChatWindow(tail, 100, options);
		maxFrameMs = Math.max(maxFrameMs, Number(process.hrtime.bigint() - started) / 1_000_000);
		maxRead = Math.max(maxRead, tail.lastBackwardReadBytes);
		maxVisited = Math.max(maxVisited, window.recordsVisited);
		assert(tail.lastBackwardReadBytes <= 1024 * 1024, "one backward frame must read at most one bounded page");
		assert(window.recordsVisited <= 96, "oldest render work must be bounded by 4×viewport, independent of residency");
		assert(window.lines.length <= 24);
	}
	assert.equal(tail.records.length, 5000, "all 5000 records must remain reachable within the resident budget");
	fs.rmSync(root, { recursive: true, force: true });
	console.log(`✓ ${(size / 1024 / 1024).toFixed(1)} MiB / 5000 records: ${pages} frames, max read ${maxRead} B, max visited ${maxVisited}, max frame ${maxFrameMs.toFixed(1)} ms`);
}

// Tiny lines can put far more than the resident record budget in one byte
// page. Each load retains only the nearest bounded slice, so a complete upward
// traversal still exposes every record before newer history is evicted.
{
	const root = tempDir("hub-session-tiny-");
	const file = path.join(root, "tiny.jsonl");
	const total = 12_000;
	const lines = [JSON.stringify({ type: "session", id: "tiny" })];
	for (let index = 0; index < total; index++) lines.push(message(index));
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
	const tail = new SessionTail(file);
	tail.poll();
	assert.equal(tail.resultGeneration, 0, "an empty result map must not acquire a generation");
	const seen = new Set(ids(tail));
	let pages = 0;
	while (tail.truncatedHead) {
		assert(pages++ < 20, "tiny-record paging must make bounded progress");
		const generation: number = tail.resultGeneration;
		assert(tail.loadOlderPage());
		assert.equal(tail.resultGeneration, generation, "pages without tool results must not change result generation");
		assert(tail.records.length <= 8192, "resident record count must stay bounded");
		for (const id of ids(tail)) seen.add(id);
	}
	assert.equal(seen.size, total, "residency eviction must not make an unread record unreachable on the upward traversal");
	assert.deepEqual([...seen].sort((a, b) => a - b), Array.from({ length: total }, (_, index) => index));
	const resident = ids(tail);
	const recordsEpoch = tail.recordsEpoch;
	const resultGeneration = tail.resultGeneration;
	fs.appendFileSync(file, `${message(total)}\n${JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: "transient", content: [{ type: "text", text: "TRANSIENT" }] } })}\n`);
	assert(tail.poll());
	assert.deepEqual(ids(tail), resident, "full residency must reject only the transient appended suffix");
	assert.equal(tail.recordsEpoch, recordsEpoch, "self-eviction changes no resident identity/index epoch");
	assert.equal(tail.resultGeneration, resultGeneration, "self-evicted result changes no effective result generation");
	fs.rmSync(root, { recursive: true, force: true });
	console.log(`✓ tiny-record traversal reaches all ${total} records within the 8192-record resident bound (${pages} pages)`);
}

// Standalone results draw no rows. The oldest renderer must still stop at a
// deterministic record budget instead of scanning every loaded result.
{
	const root = tempDir("hub-session-zero-lines-");
	const file = path.join(root, "zero-lines.jsonl");
	const lines = [JSON.stringify({ type: "session", id: "zero-lines" })];
	for (let index = 0; index < 5000; index++) {
		lines.push(JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: `orphan-${index}`, content: [] } }));
	}
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
	const tail = new SessionTail(file);
	tail.poll();
	while (tail.truncatedHead) assert(tail.loadOlderPage());
	const window = buildOldestChatWindow(tail, 100, {
		tui: { requestRender: () => {} } as never,
		cwd: root,
		expandedTools: false,
		dim: (text: string) => text,
		viewHeight: 24,
		scroll: 0,
	});
	assert.equal(window.recordsVisited, 96, "zero-line scan must stop at 4×viewport");
	assert(window.lines.join("\n").includes("non-rendering records"));
	fs.rmSync(root, { recursive: true, force: true });
	console.log("✓ oldest zero-line scan is capped at 4×viewport records");
}

// A persistent record cursor crosses multiple bounded zero-line chunks and can
// move back to the exact prior chunk without enlarging any frame's scan.
{
	const root = tempDir("hub-session-zero-prefix-");
	const file = path.join(root, "zero-prefix.jsonl");
	const lines = [JSON.stringify({ type: "session", id: "zero-prefix" })];
	for (let index = 0; index < 250; index++) lines.push(orphanResult(index));
	lines.push(message(9000));
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
	const tail = new SessionTail(file);
	tail.poll();
	const options = {
		tui: { requestRender: () => {} } as never,
		cwd: root,
		expandedTools: false,
		dim: (text: string) => text,
		viewHeight: 24,
		scroll: 0,
	};
	let recordStart = 0;
	const back: number[] = [];
	let window = buildOldestChatWindow(tail, 100, options, recordStart);
	for (let frame = 0; frame < 4 && !window.lines.join("\n").includes("MESSAGE-9000"); frame++) {
		assert(window.recordsVisited <= 96);
		assert.notEqual(window.nextRecordStart, undefined, "zero-line chunk must expose bounded forward progress");
		back.push(recordStart);
		recordStart = window.nextRecordStart!;
		window = buildOldestChatWindow(tail, 100, options, recordStart);
	}
	assert(window.lines.join("\n").includes("MESSAGE-9000"), "bounded ordinary progress must reach the visible record");
	assert(window.recordsVisited <= 96);
	const previous = back.pop();
	assert.notEqual(previous, undefined);
	window = buildOldestChatWindow(tail, 100, options, previous!);
	assert(!window.lines.join("\n").includes("MESSAGE-9000"), "backward cursor must return to the preceding resident chunk");
	assert(window.recordsVisited <= 96);
	fs.rmSync(root, { recursive: true, force: true });
	console.log("✓ persistent top cursor crosses and reverses over bounded zero-line chunks");
}

// A duplicate tool-call id proves prepend result generation invalidates the
// cached assistant group: a later result is visible first, then an earlier
// result replaces it after the backward page arrives.
{
	const root = tempDir("hub-session-tools-");
	const file = path.join(root, "tools.jsonl");
	const assistant = JSON.stringify({ type: "message", message: { role: "assistant", content: [
		{ type: "text", text: "tool call" },
		{ type: "toolCall", id: "duplicate-call", name: "echo", arguments: {} },
	] } });
	const earlier = JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: "duplicate-call", content: [{ type: "text", text: "EARLIER-RESULT" }] } });
	const later = JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: "duplicate-call", content: [{ type: "text", text: "LATER-RESULT" }] } });
	const lines = [JSON.stringify({ type: "session", id: "tools" }), earlier, assistant, later];
	for (let index = 0; index < 398; index++) lines.push(message(index));
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
	const tail = new SessionTail(file);
	tail.poll();
	const options = {
		tui: { requestRender: () => {} } as never,
		cwd: root,
		expandedTools: false,
		dim: (text: string) => text,
		viewHeight: 10000,
		scroll: 0,
	};
	const first = buildChatWindow(tail, 100, options).lines.join("\n");
	assert(first.includes("LATER-RESULT"), "the retained later duplicate result must render first");
	const generation = tail.resultGeneration;
	assert(tail.loadOlderPage());
	assert(tail.resultGeneration > generation, "prepend replacement must increment result generation");
	const second = buildChatWindow(tail, 100, options).lines.join("\n");
	assert(second.includes("EARLIER-RESULT"), "the earlier duplicate result must replace the cached later result");
	assert(!second.includes("LATER-RESULT"), "stale cached tool output must not survive prepend");
	const stableGeneration = tail.resultGeneration;
	assert.equal(tail.loadOlderPage(), false);
	assert.equal(tail.resultGeneration, stableGeneration, "a no-op page must not change result generation");
	fs.rmSync(root, { recursive: true, force: true });
	console.log("✓ tool-result generation invalidates duplicate-id render cache");
}

// A >1 MiB seam line exercises the copied backward carry: the first page ends
// on the line's newline, the next page supplies its missing prefix, and the
// message is skipped without decoding or duplication.
{
	const root = tempDir("hub-session-seam-");
	const file = path.join(root, "seam.jsonl");
	const giant = JSON.stringify({
		type: "message",
		message: { role: "user", content: "MESSAGE-giant-🦄" },
		padding: "g".repeat(1_200_000),
	});
	const lines = [JSON.stringify({ type: "session", id: "seam" }), "{malformed", message(9999), giant];
	for (let index = 0; index < 401; index++) lines.push(message(index));
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
	const tail = new SessionTail(file);
	tail.poll();
	assert.equal(tail.records.length, 400);
	assert(tail.truncatedHead);
	let calls = 0;
	while (tail.truncatedHead) {
		assert(calls++ < 8, "giant seam must still make bounded progress");
		assert(tail.loadOlderPage());
		assert(tail.bufferedLineBytes <= 1024 * 1024, "backward carry must never exceed the line ceiling");
	}
	assert(calls >= 2, "oversized line must exercise a no-newline page sequence");
	const giantRecords = tail.records.filter(record => String(record.message?.content) === "MESSAGE-giant-🦄");
	assert.equal(giantRecords.length, 0, "oversized records must be skipped without decoding");
	assert(ids(tail).includes(9999), "a valid record before the oversized crossing line must not be skipped with it");
	assert.equal(tail.records.length, 402);
	fs.rmSync(root, { recursive: true, force: true });
	console.log("✓ SessionTail malformed/giant seam keeps bounded carry and preserves adjacent records");
}

// Forward partial lines use the same ceiling: a writer can stream forever
// without a newline and the reader must discard that line, then recover.
{
	const root = tempDir("hub-session-forward-giant-");
	const file = path.join(root, "forward.jsonl");
	fs.writeFileSync(file, `${message(0)}\n`);
	const tail = new SessionTail(file);
	tail.poll();
	fs.appendFileSync(file, "x".repeat(700_000));
	assert.equal(tail.poll(), false);
	assert.equal(tail.bufferedLineBytes, 700_000);
	fs.appendFileSync(file, "x".repeat(700_000));
	assert.equal(tail.poll(), false);
	assert(tail.bufferedLineBytes <= 1024 * 1024, "forward carry must discard an over-ceiling no-newline line");
	fs.appendFileSync(file, `\n${message(1)}\n`);
	assert(tail.poll(), "the first valid line after a skipped giant line must be parsed");
	assert.deepEqual(ids(tail), [0, 1]);
	fs.writeFileSync(file, "");
	assert(tail.poll(), "an empty rewrite must report a reset so the Hub invalidates stale rendered lines");
	assert.deepEqual(ids(tail), []);
	assert.equal(tail.bufferedLineBytes, 0);
	assert.equal(tail.lastBackwardReadBytes, 0);
	fs.rmSync(root, { recursive: true, force: true });
	console.log("✓ forward no-newline carry is bounded, recovers, and empty rewrites report reset");
}

// Public Hub integration: after one g, render frames continue the bounded
// page progression automatically. This uses only handleInput/render/dispose;
// no private Hub state is inspected.
{
	const root = tempDir("hub-public-");
	const file = path.join(root, "hub.jsonl");
	const padding = "h".repeat(8500);
	const total = 650;
	const lines = [JSON.stringify({ type: "session", id: "hub" })];
	for (let index = 0; index < total; index++) lines.push(message(index, padding));
	fs.writeFileSync(file, `${lines.join("\n")}\n`);

	const runsRoot = tempDir("hub-runs-");
	const runDir = path.join(runsRoot, "session-view-test");
	fs.mkdirSync(runDir, { recursive: true });
	fs.writeFileSync(path.join(runDir, "status.json"), JSON.stringify({
		runId: "session-view-public-test",
		state: "complete",
		cwd: root,
		startedAt: Date.now(),
		steps: [{ agent: "paging-public-test", status: "complete", sessionFile: file }],
	}));

	let rendersRequested = 0;
	const tui = {
		terminal: { rows: 40 },
		requestRender: () => { rendersRequested++; },
	};
	const theme = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	};
	const events = {
		on: (_event: string, _handler: (data: unknown) => void) => () => {},
		emit: (_event: string, _data: unknown) => {},
	};
	const hub = new AgentHubComponent(tui as never, theme as never, events, () => {}, root, undefined, undefined, runsRoot);
	try {
		// The default session scope has no bridge identity in this synthetic
		// harness; f moves to the explicitly supplied project scope.
		hub.handleInput("f");
		const initial = hub.render(120).join("\n");
		assert(initial.includes("MESSAGE-649"), "Hub must attach the newest bounded tail");

		// Ordinary upward motion reaches the retained boundary and loads a page
		// without relying on private Hub fields or a special g shortcut.
		hub.handleInput("G");
		hub.render(120);
		let ordinaryReachedOlder = false;
		for (let step = 0; step < 180; step++) {
			hub.handleInput("u");
			if (hub.render(120).join("\n").includes("MESSAGE-200")) {
				ordinaryReachedOlder = true;
				break;
			}
		}
		assert(ordinaryReachedOlder, "ordinary upward scrolling must load older history at the boundary");

		hub.handleInput("g");
		let reachedStart = false;
		let frames = 0;
		while (frames++ < 32) {
			rendersRequested = 0;
			const rendered = hub.render(120).join("\n");
			if (rendered.includes("MESSAGE-0")) {
				reachedStart = true;
				break;
			}
			assert(rendersRequested > 0, "g must schedule the next bounded page render");
		}
		assert(reachedStart, "one g invocation must eventually expose the true session start");
		hub.handleInput("K");
		assert(hub.render(120).join("\n").includes("MESSAGE-0"), "up at the top anchor must remain at the true start");

		// The completed top anchor supports ordinary movement in both directions;
		// search must also clear it rather than having its match position ignored.
		hub.handleInput("d");
		const belowTop = hub.render(120).join("\n");
		assert(!belowTop.includes("MESSAGE-0"), "down from the top anchor must move to newer retained rows");
		assert(!belowTop.includes("MESSAGE-649"), "ordinary down must not masquerade as G/live tail");
		hub.handleInput("u");
		assert(hub.render(120).join("\n").includes("MESSAGE-0"), "up must return to the true-start anchor");
		hub.handleInput("G");
		assert(hub.render(120).join("\n").includes("MESSAGE-649"));
		hub.handleInput("g");
		assert(hub.render(120).join("\n").includes("MESSAGE-0"));
		hub.handleInput("/");
		hub.handleInput("MESSAGE-300");
		hub.handleInput("\r");
		assert(hub.render(120).join("\n").includes("MESSAGE-300"), "search from top mode must show its match");

		// Appends cannot reinterpret the top anchor as scroll=0/live tail. The
		// timer is the public production polling path used by the component.
		hub.handleInput("g");
		assert(hub.render(120).join("\n").includes("MESSAGE-0"));
		fs.appendFileSync(file, `${message(total)}\n`);
		await new Promise(resolve => setTimeout(resolve, 650));
		const stillTop = hub.render(120).join("\n");
		assert(stillTop.includes("MESSAGE-0"));
		assert(!stillTop.includes("MESSAGE-650"), "an append must not move the top-anchored viewport");

		hub.handleInput("G");
		const live = hub.render(120).join("\n");
		assert(live.includes("MESSAGE-650"), "G must return to the current live tail");
	} finally {
		hub.dispose();
		fs.rmSync(runsRoot, { recursive: true, force: true });
		fs.rmSync(root, { recursive: true, force: true });
	}
	console.log("✓ Hub public scroll/g/search/append integration preserves top and returns to tail");
}

// Worst-case matching orphan results are indexed in one forward resident pass;
// none can trigger a reverse owner scan.
{
	const root = tempDir("hub-search-linear-");
	const file = path.join(root, "search-linear.jsonl");
	const lines = [JSON.stringify({ type: "session", id: "search-linear" })];
	for (let index = 0; index < 12_000; index++) {
		lines.push(JSON.stringify({
			type: "message",
			message: { role: "toolResult", toolCallId: `missing-${index}`, content: [{ type: "text", text: "LINEAR-MATCH" }] },
		}));
	}
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
	const { hub, runsRoot } = syntheticHub(root, file, "search-linear");
	try {
		hub.render(120);
		hub.handleInput("g");
		for (let frame = 0; frame < 20; frame++) hub.render(120);
		hub.handleInput("/");
		hub.handleInput("LINEAR-MATCH");
		hub.handleInput("\r");
		assert.equal(hub.searchRecordsVisited, 8192, "search work must equal the bounded resident record count");
		assert.equal(hub.searchMatchCount, 0, "unmatched results have no assistant jump owner");
	} finally {
		hub.dispose();
		fs.rmSync(runsRoot, { recursive: true, force: true });
		fs.rmSync(root, { recursive: true, force: true });
	}
	console.log("✓ 8192 matching unmatched tool results use one linear owner-index pass");
}

// Exact stale-search regression: 8192 strong match references are released in
// one epoch reconciliation when G destructively reattaches the 400-record tail.
{
	const root = tempDir("hub-search-epoch-");
	const file = path.join(root, "search.jsonl");
	const lines = [JSON.stringify({ type: "session", id: "search-epoch" })];
	for (let index = 0; index < 12_000; index++) lines.push(message(index));
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
	const { hub, runsRoot } = syntheticHub(root, file, "search-epoch");
	try {
		assert(hub.render(120).join("\n").includes("MESSAGE-11999"));
		hub.handleInput("g");
		let reachedStart = false;
		for (let frame = 0; frame < 20; frame++) {
			if (hub.render(120).join("\n").includes("MESSAGE-0")) {
				reachedStart = true;
				break;
			}
		}
		assert(reachedStart);
		hub.handleInput("/");
		hub.handleInput("MESSAGE-");
		hub.handleInput("\r");
		assert.equal(hub.searchMatchCount, 8192, "fixture must retain the full bounded match set");
		hub.handleInput("G");
		assert.equal(hub.searchMatchCount, 0, "destructive tail reset must release all stale search references");
		assert.doesNotThrow(() => hub.handleInput("n"));
		assert(hub.render(120).join("\n").includes("MESSAGE-11999"));
	} finally {
		hub.dispose();
		fs.rmSync(runsRoot, { recursive: true, force: true });
		fs.rmSync(root, { recursive: true, force: true });
	}
	console.log("✓ Hub clears 8192 stale search refs before n after G/live-tail reset");
}

// A transient source append rejected by a full 8192-record resident window is
// not a destructive epoch: the exact top cursor remains stable until G.
{
	const root = tempDir("hub-resident-append-");
	const file = path.join(root, "resident-append.jsonl");
	const lines = [JSON.stringify({ type: "session", id: "resident-append" })];
	for (let index = 0; index < 12_000; index++) lines.push(message(index));
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
	const { hub, runsRoot } = syntheticHub(root, file, "resident-append");
	try {
		hub.render(120);
		hub.handleInput("g");
		let reachedStart = false;
		for (let frame = 0; frame < 20; frame++) {
			if (hub.render(120).join("\n").includes("MESSAGE-0")) {
				reachedStart = true;
				break;
			}
		}
		assert(reachedStart);
		let positioned: number[] = [];
		for (let motion = 0; motion < 8; motion++) {
			hub.handleInput("d");
			positioned = renderedIds(hub.render(120).join("\n"));
			if (positioned.some(id => id >= 15 && id <= 21)) break;
		}
		assert(positioned.some(id => id >= 15 && id <= 21), "fixture must stop around MESSAGE-15..21");
		fs.appendFileSync(file, `${message(12_000)}\n`);
		await new Promise(resolve => setTimeout(resolve, 650));
		const afterAppend = renderedIds(hub.render(120).join("\n"));
		assert.deepEqual(afterAppend, positioned, "self-evicted append must not reset the top cursor/back stack");
		hub.handleInput("G");
		assert(hub.render(120).join("\n").includes("MESSAGE-12000"), "G must still reattach the newest source tail");
	} finally {
		hub.dispose();
		fs.rmSync(runsRoot, { recursive: true, force: true });
		fs.rmSync(root, { recursive: true, force: true });
	}
	console.log("✓ resident-full self-evicted append preserves exact Hub top position and G sees source tail");
}

// Public top-mode motions use the persistent record cursor, not an ever-growing
// absolute line offset, across more than one zero-line record budget.
{
	const root = tempDir("hub-zero-prefix-public-");
	const file = path.join(root, "zero-prefix.jsonl");
	const lines = [JSON.stringify({ type: "session", id: "zero-prefix-public" })];
	for (let index = 0; index < 250; index++) lines.push(orphanResult(index));
	lines.push(message(9001));
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
	const { hub, runsRoot } = syntheticHub(root, file, "zero-prefix-public");
	try {
		hub.render(120);
		hub.handleInput("g");
		assert(!hub.render(120).join("\n").includes("MESSAGE-9001"));
		hub.handleInput("d");
		assert(!hub.render(120).join("\n").includes("MESSAGE-9001"));
		hub.handleInput("d");
		assert(hub.render(120).join("\n").includes("MESSAGE-9001"), "ordinary down must reach past two zero-line chunks");
		hub.handleInput("u");
		assert(!hub.render(120).join("\n").includes("MESSAGE-9001"), "ordinary up must return to the previous resident chunk");
		hub.handleInput("d");
		assert(hub.render(120).join("\n").includes("MESSAGE-9001"));
	} finally {
		hub.dispose();
		fs.rmSync(runsRoot, { recursive: true, force: true });
		fs.rmSync(root, { recursive: true, force: true });
	}
	console.log("✓ Hub ordinary down/up crosses bounded zero-line prefix chunks");
}

// A path disappearing exactly when g asks for its first page must render the
// missing state in that same frame, then recover from a fresh recreated file.
{
	const root = tempDir("hub-render-missing-");
	const file = path.join(root, "missing.jsonl");
	const lines = [JSON.stringify({ type: "session", id: "render-missing" })];
	for (let index = 0; index < 650; index++) lines.push(message(index, "q".repeat(8500)));
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
	const { hub, runsRoot } = syntheticHub(root, file, "render-missing");
	try {
		assert(hub.render(120).join("\n").includes("MESSAGE-649"));
		hub.handleInput("g");
		fs.unlinkSync(file);
		const missing = hub.render(120).join("\n");
		assert(missing.includes("session file is no longer on disk"));
		assert(!missing.includes("MESSAGE-649"), "same-frame missing transition must not render stale old lines");
		fs.writeFileSync(file, `${message(9000)}\n`);
		await new Promise(resolve => setTimeout(resolve, 650));
		const recreated = hub.render(120).join("\n");
		assert(recreated.includes("MESSAGE-9000"), "timer poll must leave the missing state with fresh content");
		assert(!recreated.includes("MESSAGE-649"));
	} finally {
		hub.dispose();
		fs.rmSync(runsRoot, { recursive: true, force: true });
		fs.rmSync(root, { recursive: true, force: true });
	}
	console.log("✓ missing-during-g renders no stale lines and a recreation fresh-attaches");
}

// Ordinary boundary paging must abandon its pre-load window when the source is
// replaced and render the fresh bounded tail in the same frame.
{
	const root = tempDir("hub-render-replacement-");
	const file = path.join(root, "replacement.jsonl");
	const original = [JSON.stringify({ type: "session", id: "old" })];
	for (let index = 0; index < 450; index++) original.push(message(index));
	fs.writeFileSync(file, `${original.join("\n")}\n`);
	const { hub, runsRoot } = syntheticHub(root, file, "render-replacement");
	try {
		assert(hub.render(120).join("\n").includes("MESSAGE-449"));
		// Accumulate an unrendered scroll beyond the retained boundary so the
		// next frame is deterministically the frame that calls loadOlderPage.
		for (let step = 0; step < 200; step++) hub.handleInput("u");
		const replacement = [JSON.stringify({ type: "session", id: "new" })];
		for (let index = 500; index < 950; index++) replacement.push(message(index));
		fs.writeFileSync(file, `${replacement.join("\n")}\n`);
		const fresh = hub.render(120).join("\n");
		assert(fresh.includes("MESSAGE-949"), "replacement transition must re-evaluate to the fresh tail in the same render");
		assert(!fresh.includes("MESSAGE-449"));
		assert(hub.render(120).join("\n").includes("MESSAGE-949"), "replacement must not freeze the render state");
	} finally {
		hub.dispose();
		fs.rmSync(runsRoot, { recursive: true, force: true });
		fs.rmSync(root, { recursive: true, force: true });
	}
	console.log("✓ replacement-during-boundary abandons stale window and renders fresh tail same-frame");
}

console.log("ALL SESSION VIEW ASSERTIONS PASSED");
