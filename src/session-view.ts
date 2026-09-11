// The chat pane's substance: tail a child's session file and render its
// messages through pi's own interactive components, so a child transcript
// looks exactly like the main window — same markdown, same tool renderers,
// same diffs, and the same treatment from any extension that restyles those
// component prototypes.
import * as fs from "node:fs";
import {
	AssistantMessageComponent,
	ToolExecutionComponent,
	UserMessageComponent,
	getMarkdownTheme,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth, type TUI } from "@earendil-works/pi-tui";
import { sanitizeLine } from "./output-tail.ts";

/** Only this much of a large session is read, from the end, on attach — and
 * the most any one poll takes from a growing one. Sessions here run to
 * megabytes; the pane opens on the newest window and walks back from there. */
const MAX_TAIL_BYTES = 4 * 1024 * 1024;

/** Newest records rendered from the attach window. Rendering is rebuilt whole
 * on change, so the bound is what keeps a long-lived child affordable. */
const MAX_RECORDS = 400;

/** One user-requested step back. Sized to be read and parsed inside a single
 * keypress; a JSONL line longer than this cannot be completed by joining pages
 * and is skipped whole rather than held in a buffer a foreign writer grows. */
const HISTORY_PAGE_BYTES = 1024 * 1024;

/** How far back the pane goes before it hands off to pi (`y` copies the path).
 *
 * The ceiling is the walk, not the bytes: reaching the oldest loaded record
 * renders everything between it and the tail, measured at 0.3–1.4 ms per
 * record across the largest real sessions on this machine, on the host's event
 * loop. So the reach is counted in RECORDS.
 *
 * It used to be counted in page reads, which quietly punished the sessions the
 * feature exists for. A page that lands inside a record larger than itself
 * yields nothing and still spent budget: on a real 50 MiB session six of eight
 * pages returned no records at all, so the reader got 69 records of history
 * instead of the 1600 the record ceiling allows. Bytes bound the I/O of one
 * keypress and the total a single attachment will read; neither decides how
 * far back a reader may go. */
const MAX_HISTORY_RECORDS = 1600;

/** The most one user motion will read looking for its next records. At roughly
 * a millisecond per page this is a few milliseconds of I/O, so a keypress that
 * has to cross a large record still answers immediately. */
const HISTORY_STEP_BYTES = 8 * 1024 * 1024;

/** The most one attachment will ever read backwards. Without it, a session
 * that is one enormous record would let a reader press for ever and never be
 * told that this is as far as the pane goes. */
const MAX_HISTORY_BYTES = 64 * 1024 * 1024;

/** How much of the consumed tail is remembered to detect a rewrite. */
const ANCHOR_BYTES = 64;

interface SessionRecord {
	type?: string;
	message?: {
		role?: string;
		content?: unknown;
		toolCallId?: string;
		toolName?: string;
		isError?: boolean;
		details?: unknown;
	} & Record<string, unknown>;
}

/** Closing can fail — EIO on a network filesystem, EBADF on a descriptor the
 * platform already reclaimed — and a throw from a `finally` replaces whatever
 * the block was returning. Every read here is inside pi's own event loop, where
 * an escaping exception reaches the uncaught handler and exits the session. */
function closeQuietly(fd: number): void {
	try {
		fs.closeSync(fd);
	} catch {
		// The descriptor is the OS's problem now; the reader has its bytes.
	}
}

/** One JSONL line, or nothing. Sessions interleave message records with
 * bookkeeping (model_change, session_info, …); the pane shows conversation. */
function messageRecord(line: Buffer): SessionRecord | undefined {
	const text = line.toString("utf8").trim();
	if (!text) return undefined;
	try {
		const record = JSON.parse(text) as SessionRecord;
		return record.type === "message" && record.message ? record : undefined;
	} catch {
		// A malformed line is someone else's bug mid-write; skip it.
		return undefined;
	}
}

/** Incremental reader for a session JSONL file someone else is writing.
 *
 * Appends are consumed from a byte offset; a shrinking file (rewritten or
 * replaced) resets the tail. The leftover partial line is kept as BYTES, not
 * string — a UTF-8 sequence split across two polls must not be decoded in
 * halves. */
export class SessionTail {
	readonly records: SessionRecord[] = [];
	readonly filePath: string;
	/** False once the file has gone missing — the pane says so rather than
	 * showing an empty conversation and letting the reader assume silence. */
	fileExists = true;
	private offset = 0;
	/** Where `records[0]`'s line begins in the file — or, until the first
	 * record after a mid-file attach, the byte after the seam newline.
	 * Everything before it is on disk and not resident, so `truncatedHead` is
	 * exactly this being non-zero: the marker that says history exists and the
	 * pager that goes and gets it read the same number and cannot disagree. */
	private headOffset = 0;
	/** Parallel to `records`. A backward page has to stop on a line boundary,
	 * and the only boundary it can trust is one this reader parsed: the
	 * 400-record cap drops records from INSIDE the attach window, so the byte
	 * the window started at is not the byte the retained records start at. */
	private readonly recordOffsets: number[] = [];
	private historyPages = 0;
	private historyRecords = 0;
	private historyBytes = 0;
	/** Set when a page landed inside a line longer than a page. Such a line is
	 * skipped whole rather than joined across pages: joining means holding a
	 * buffer whose size is chosen by another process, and a line that large is
	 * machine output the pane caps at render anyway. */
	private skippingOversized = false;
	/** Set when the forward reader gave up on a line longer than the window the
	 * pane opens on. Its remaining bytes are discarded up to the next newline. */
	private forwardSkipping = false;
	/** How many lines the backward pages stepped over because no line began
	 * inside a whole page. History with a hole in it must not read as history
	 * without one, and a count is the only honest thing to say about a line that
	 * was never parsed. */
	private oversizedSkipped = 0;
	private leftover: Buffer = Buffer.alloc(0);
	private skipFirstLine = false;
	private started = false;
	/** Which file the offset belongs to, and what the bytes just before it were.
	 *
	 * A session rewritten in place keeps its path, its inode AND its birth
	 * time, and can come back larger — `SessionManager._rewriteFile()` reopens
	 * the file "w" to migrate a resumed session, which is exactly that. Neither
	 * size nor identity can see it, and reading on from a stale offset splices
	 * the new file's tail onto the old file's head and presents the result as
	 * one conversation. So the last bytes consumed are remembered and re-read
	 * before consuming more: if they changed, what came before is not what this
	 * reader thinks it read. */
	private identity = "";
	private anchor: Buffer = Buffer.alloc(0);
	/** How many times this reader has attached to the file.
	 *
	 * Every attachment replaces every record object, so a chat anchor taken
	 * under an earlier one names a conversation that is no longer on screen
	 * and has to be given up. A front trim also drops record objects and does
	 * NOT touch this — that reader still has their conversation, just less of
	 * its head, and the nearest surviving place is where they belong. One
	 * number for the whole attachment: a generation per record is the cost the
	 * render cache exists to avoid. */
	attachments = 0;

	constructor(filePath: string) {
		this.filePath = filePath;
	}

	/** Whether anything before the resident records is still on disk. */
	get truncatedHead(): boolean {
		return this.headOffset > 0;
	}

	/** Whether the reader is holding pages the tail would otherwise not have. */
	get historyLoaded(): boolean {
		return this.historyPages > 0;
	}

	/** Whether the records are a generation behind the file. Releasing marks the
	 * attachment stale without reading — so "did release do anything" is not the
	 * question a caller wanting a current tail should be asking. This is. */
	get needsReattach(): boolean {
		return !this.started;
	}

	/** Whether the pane has gone as far back as it will go. The reader is not
	 * stuck — the file is whole on disk and `y` hands it to pi — but the pane
	 * must say which of the two "there is more above" states it is in. */
	get historyCapped(): boolean {
		return this.truncatedHead && (this.historyBytes >= MAX_HISTORY_BYTES || this.historyRecords >= MAX_HISTORY_RECORDS);
	}

	/** Lines the backward pages could not parse: longer than a page, or running
	 * past the head into bytes no page covers. Non-zero means the loaded history
	 * may have a hole in it — may, because an unparsed line could equally have
	 * been bookkeeping the pane never shows. The pane says so where it says how
	 * much of the conversation is above. */
	get skippedEntries(): number {
		return this.oversizedSkipped;
	}

	/** Whether `offset` is the first byte of a line — byte zero, or preceded by
	 * a newline. One byte, read once per attachment. A read that fails answers
	 * "no", which keeps the old behaviour of treating the first line as a
	 * fragment: dropping half a record is a smaller wrong than splicing one. */
	private startsLine(offset: number): boolean {
		if (offset <= 0) return true;
		let fd: number;
		try {
			fd = fs.openSync(this.filePath, "r");
		} catch {
			return false;
		}
		try {
			const byte = Buffer.alloc(1);
			return fs.readSync(fd, byte, 0, 1, offset - 1) === 1 && byte[0] === 0x0a;
		} catch {
			return false;
		} finally {
			closeQuietly(fd);
		}
	}

	/** Whether the bytes immediately before the offset are still the ones this
	 * reader consumed. Cheap — one short read per poll. */
	private anchorHolds(): boolean {
		if (this.anchor.length === 0 || this.offset < this.anchor.length) return true;
		let fd: number;
		try {
			fd = fs.openSync(this.filePath, "r");
		} catch {
			return true;
		}
		try {
			const seen = Buffer.alloc(this.anchor.length);
			const read = fs.readSync(fd, seen, 0, seen.length, this.offset - this.anchor.length);
			return read === seen.length && seen.equals(this.anchor);
		} catch {
			return true;
		} finally {
			closeQuietly(fd);
		}
	}

	/** Consume anything new. True when records were appended or reset. */
	poll(): boolean {
		let stat: fs.Stats;
		try {
			stat = fs.statSync(this.filePath);
		} catch {
			const had = this.fileExists;
			this.fileExists = false;
			return had;
		}
		this.fileExists = true;
		const identity = `${stat.ino}:${stat.dev}:${Math.trunc(stat.birthtimeMs)}`;
		if (this.started && identity !== this.identity) {
			// A different file wearing the same name: start over rather than
			// stitch two transcripts together.
			this.started = false;
		}
		this.identity = identity;
		if (this.started && !this.anchorHolds()) this.started = false;
		let reset = false;
		if (!this.started || stat.size < this.offset) {
			reset = true;
			this.attachments++;
			this.records.length = 0;
			this.recordOffsets.length = 0;
			this.historyPages = 0;
			this.historyRecords = 0;
			this.historyBytes = 0;
			this.skippingOversized = false;
			this.oversizedSkipped = 0;
			this.leftover = Buffer.alloc(0);
			this.forwardSkipping = false;
			const midFile = stat.size > MAX_TAIL_BYTES;
			this.offset = midFile ? stat.size - MAX_TAIL_BYTES : 0;
			this.headOffset = this.offset;
			// A mid-file start usually lands inside a line, and that half-record
			// is the seam to drop. It can also land exactly ON a line start —
			// the window is a count of bytes, not of records — and then there is
			// no fragment to drop, only a whole message that would be thrown
			// away for being first. One byte says which.
			this.skipFirstLine = midFile && !this.startsLine(this.offset);
			this.anchor = Buffer.alloc(0);
			this.started = true;
		}
		// The forward cursor parks while the reader is holding history pages.
		//
		// The reader is by construction not at the tail — reaching it is what
		// hands the pages back — so nothing being drawn is waiting on these
		// bytes. Consuming them anyway would mean either growing the resident
		// set without a bound, or trimming it: from the front, which eats the
		// history under the reader, or from the back, which is a live
		// conversation that silently stops. Parking costs a stale "newer
		// lines" count, which the pane says out loud, and nothing else: the
		// offset does not move, so no byte is skipped, and the checks above
		// still see a rewrite and reset through it.
		if (this.historyPages > 0) return reset;
		if (stat.size === this.offset) return reset;

		const chunkStart = this.offset;
		let fd: number;
		try {
			fd = fs.openSync(this.filePath, "r");
		} catch {
			return reset;
		}
		let chunk: Buffer;
		try {
			// Bounded by the same window the initial attach uses: appends are
			// hostile too. A timer delayed behind a busy event loop — or a
			// child that wrote 200 MB while another run was selected — returns
			// a delta as large as the file, and allocating all of it at once is
			// a multi-hundred-megabyte spike inside the user's own session. The
			// remainder is not lost; the next poll continues from the offset.
			const buffer = Buffer.alloc(Math.min(MAX_TAIL_BYTES, stat.size - this.offset));
			// Only what was actually read: a writer truncating between the stat
			// and the read returns short, and trusting the requested length
			// would advance past bytes that never arrived and feed the
			// allocation's zero fill into the parser as if it were content.
			const read = fs.readSync(fd, buffer, 0, buffer.length, this.offset);
			chunk = read === buffer.length ? buffer : buffer.subarray(0, Math.max(0, read));
			this.offset += chunk.length;
		} catch {
			return reset;
		} finally {
			closeQuietly(fd);
		}
		if (chunk.length === 0) return reset;
		// Carried forward, not taken from this chunk alone: a writer flushing a
		// partial line delivers a handful of bytes, and anchoring on those would
		// leave a rewrite only those few bytes to match by chance. Copied, not
		// sliced — a subarray is a view that would hold the whole concatenation
		// alive, which after a large append is megabytes kept for 64 bytes.
		// Concatenating only when the chunk is too short to fill the window
		// avoids copying a whole large append to take its last few bytes.
		this.anchor = chunk.length >= ANCHOR_BYTES
			? Buffer.from(chunk.subarray(-ANCHOR_BYTES))
			: Buffer.from(Buffer.concat([this.anchor, chunk]).subarray(-ANCHOR_BYTES));

		// Bytes belonging to a line already given up on are dropped, not parsed.
		let body = chunk;
		let bodyStart = chunkStart;
		if (this.forwardSkipping) {
			const newline = body.indexOf(0x0a);
			if (newline === -1) return reset;
			this.forwardSkipping = false;
			bodyStart = chunkStart + newline + 1;
			body = body.subarray(newline + 1);
			if (this.skipFirstLine) {
				// The line just discarded IS the seam line — the half-record the
				// attach window opened inside, which is the only line that can
				// still be pending when this fires. Dropping it is exactly what
				// `skipFirstLine` exists to do, so leaving the flag set spends
				// it a second time, on the first whole record after it.
				this.skipFirstLine = false;
				this.headOffset = bodyStart;
			}
		}
		const data = this.leftover.length > 0 ? Buffer.concat([this.leftover, body]) : body;
		const dataStart = bodyStart - this.leftover.length;
		const lastNewline = data.lastIndexOf(0x0a);
		if (lastNewline === -1) {
			if (data.length > MAX_TAIL_BYTES) {
				// A line longer than the window the pane opens on cannot be
				// shown by it whatever happens next, and holding it means a
				// buffer whose size is chosen by another process — one that may
				// never write the newline that would end it. Give it up the way
				// a backward page gives up on a line it cannot finish, and say
				// so in the same place.
				this.leftover = Buffer.alloc(0);
				this.forwardSkipping = true;
				// A line still pending from the attach seam is not a record this
				// attachment lost: it begins above the head, where the marker
				// already says the conversation continues. Counting it here
				// would count it again when a backward page reaches the same
				// bytes and gives up on them for the same reason.
				if (!this.skipFirstLine) this.oversizedSkipped++;
				return reset;
			}
			this.leftover = data === body ? Buffer.from(data) : data;
			return reset;
		}
		// Copied for the same reason as the anchor: a view would pin the whole
		// read alive, and a poll landing mid-write leaves a partial line every
		// time — on first attach that is the entire tail window held for a few
		// bytes, and a child that died mid-write never completes the line.
		this.leftover = Buffer.from(data.subarray(lastNewline + 1));

		// Walked by byte position rather than split into strings, because every
		// record's offset is what a backward page later stops at. Splitting a
		// decoded string cannot say where a line began: one multi-byte code
		// point in a record ahead of it moves the answer.
		let appended = false;
		let lineStart = 0;
		while (lineStart <= lastNewline) {
			const newline = data.indexOf(0x0a, lineStart);
			const line = data.subarray(lineStart, newline);
			const lineBegin = dataStart + lineStart;
			const lineEnd = dataStart + newline + 1;
			lineStart = newline + 1;
			if (this.skipFirstLine) {
				this.skipFirstLine = false;
				// The seam line is half a record. What follows it is the
				// earliest byte this reader can honestly claim to hold.
				this.headOffset = lineEnd;
				continue;
			}
			const record = messageRecord(line);
			if (!record) continue;
			this.records.push(record);
			this.recordOffsets.push(lineBegin);
			appended = true;
		}
		if (this.records.length > MAX_RECORDS) {
			this.records.splice(0, this.records.length - MAX_RECORDS);
			this.recordOffsets.splice(0, this.recordOffsets.length - MAX_RECORDS);
			// The head follows the trim: these records are inside the window
			// that was read, so the byte the read started at is behind them and
			// a page starting there would hand back records already resident.
			this.headOffset = this.recordOffsets[0]!;
		}
		return appended || reset;
	}

	/** Take one bounded page of older lines and prepend what parses. True when
	 * anything moved — records, the head, or the attachment underneath.
	 *
	 * Called once per user motion, never from render: a page is a synchronous
	 * read and parse on the same event loop that serves the user's own
	 * conversation, and a keypress is the only thing that should schedule one. */
	/** Read backwards until this motion has records to show, or until it runs
	 * out of budget, or until there is nothing left above.
	 *
	 * A single page can legitimately yield nothing: a record larger than a page
	 * takes several reads to cross. Stopping there hands the reader a keypress
	 * that did nothing and, when pages were the budget, spent their reach on
	 * silence. The loop is what makes one motion mean one step of history. */
	loadOlderPage(): boolean {
		if (!this.started || !this.fileExists) return false;
		if (this.headOffset <= 0 || this.historyCapped) return false;
		const startedWith = this.records.length;
		const budgetFrom = this.historyBytes;
		let moved = false;
		while (true) {
			const before = this.records.length;
			const stepped = this.readOlderPage();
			if (!stepped) return moved;
			moved = true;
			// Anything that reattached or ran out ends the motion; so does the
			// first read that actually produced conversation.
			if (!this.started || this.headOffset <= 0 || this.historyCapped) break;
			if (this.records.length > before) break;
			if (this.historyBytes - budgetFrom >= HISTORY_STEP_BYTES) break;
		}
		return moved || this.records.length !== startedWith;
	}

	/** One bounded read of the bytes before the head. */
	private readOlderPage(): boolean {
		if (!this.started || !this.fileExists) return false;
		if (this.headOffset <= 0 || this.historyCapped) return false;
		let stat: fs.Stats;
		try {
			stat = fs.statSync(this.filePath);
		} catch {
			const had = this.fileExists;
			this.fileExists = false;
			return had;
		}
		// The bytes behind the head are the ones this reader consumed only if
		// this is still the file it consumed them from. Anything else and the
		// forward path owns the recovery — one reset, one reattach, no history.
		if (`${stat.ino}:${stat.dev}:${Math.trunc(stat.birthtimeMs)}` !== this.identity || stat.size < this.offset || !this.anchorHolds()) {
			this.started = false;
			this.poll();
			return true;
		}

		const end = this.headOffset;
		const start = Math.max(0, end - HISTORY_PAGE_BYTES);
		let fd: number;
		try {
			fd = fs.openSync(this.filePath, "r");
		} catch {
			return false;
		}
		let page: Buffer;
		try {
			const buffer = Buffer.alloc(end - start);
			const read = fs.readSync(fd, buffer, 0, buffer.length, start);
			// A short read did not reach the head. Prepending what arrived
			// would splice a hole into the middle of the conversation and
			// present it as continuous; leave every cursor alone and let the
			// next keypress try again.
			if (read !== buffer.length) return false;
			page = buffer;
		} catch {
			return false;
		} finally {
			closeQuietly(fd);
		}
		this.historyPages++;
		this.historyBytes += end - start;

		if (this.skippingOversized) {
			// Still inside the long line. Its beginning is this page's last
			// newline, or further back than this page reaches.
			const lastNewline = page.lastIndexOf(0x0a);
			if (lastNewline === -1) {
				this.headOffset = start;
				if (start === 0) {
					this.skippingOversized = false;
					this.oversizedSkipped++;
				}
				return true;
			}
			this.skippingOversized = false;
			this.oversizedSkipped++;
			this.headOffset = start + lastNewline + 1;
			return true;
		}

		// A page begins mid-line unless it begins at the file. That partial
		// first line is not joined to anything: the next page re-reads it
		// whole, which costs a page and holds no buffer between keypresses.
		let scanFrom = 0;
		if (start > 0) {
			const firstNewline = page.indexOf(0x0a);
			// The page ends on a newline by construction, so a page whose only
			// newline is its last byte contains no line start at all: one line
			// spans the whole page and is longer than the ceiling.
			if (firstNewline === -1 || firstNewline === page.length - 1) {
				this.skippingOversized = true;
				this.headOffset = start;
				return true;
			}
			scanFrom = firstNewline + 1;
		}

		const older: SessionRecord[] = [];
		const olderOffsets: number[] = [];
		let lineStart = scanFrom;
		while (lineStart < page.length) {
			const newline = page.indexOf(0x0a, lineStart);
			if (newline === -1) break;
			const record = messageRecord(page.subarray(lineStart, newline));
			if (record) {
				older.push(record);
				olderOffsets.push(start + lineStart);
			}
			lineStart = newline + 1;
		}
		if (lineStart < page.length) {
			// The page stopped short of its own end, so its last line runs past
			// `headOffset` and no page can complete it. That happens when the
			// head is mid-line: the attach window landed inside a record still
			// being written, and the forward reader skips that record as its
			// seam. Dropped by both directions, it would leave a hole that
			// nothing announces — and at byte zero the head would go on to
			// report the conversation complete.
			this.oversizedSkipped++;
		}

		let nextHead = start + scanFrom;
		const room = Math.max(0, MAX_HISTORY_RECORDS - this.historyRecords);
		if (older.length > room) {
			// Tiny records put thousands in one page. Keep the newest that fit
			// and stop the head at the earliest one actually kept, so the cap
			// never hides a record behind an offset that claims to cover it.
			older.splice(0, older.length - room);
			olderOffsets.splice(0, olderOffsets.length - room);
			nextHead = olderOffsets[0] ?? this.headOffset;
		}
		this.headOffset = nextHead;
		if (older.length > 0) {
			this.records.unshift(...older);
			this.recordOffsets.unshift(...olderOffsets);
			this.historyRecords += older.length;
		}
		return true;
	}

	/** Hand the pages back and reattach to the newest window on the next poll.
	 *
	 * Not a splice back to what was resident before: the forward cursor was
	 * parked while the pages were held, so the file has moved on, and replaying
	 * everything written meanwhile to arrive where one seek lands is work with
	 * nobody waiting for it. Cheap enough to call from anywhere — the read
	 * belongs to the next poll, not to this frame. */
	releaseHistory(): boolean {
		if (this.historyPages === 0) return false;
		this.historyPages = 0;
		this.historyRecords = 0;
		this.historyBytes = 0;
		this.skippingOversized = false;
		// The hole belonged to the pages, so it goes back with them. Left set,
		// it would report a record missing from a tail window that has none
		// until the next poll cleared it.
		this.oversizedSkipped = 0;
		this.started = false;
		return true;
	}
}

/** Where the viewport sits, held by content rather than by distance.
 *
 * A distance from the newest line is moved by every append: the record the
 * reader parked on slides out of the pane one row per row the child writes,
 * which is what `g` made obvious and what every scrolled-back position did
 * quietly. A record and a row inside it survive appends, because appends
 * happen below both. */
export interface ChatAnchor {
	/** The record whose group holds the viewport's top row. Held by object:
	 * indices drift under appends and trims. */
	record: object;
	/** The top row's offset from that group's first row. `-1` is the omission
	 * marker above the group — furniture, not conversation, and the row that
	 * says the top of the pane is not the start of the session. It clamps
	 * away harmlessly on a group that has no marker above it. */
	line: number;
}

export interface ChatRenderOptions {
	tui: TUI;
	cwd: string;
	expandedTools: boolean;
	/** Per-record override of the global toggle, when a single tool group has
	 * been expanded or collapsed on its own. */
	expandedFor?: (record: object) => boolean;
	/** Dim styler for the pane's own furniture (markers, notices). */
	dim: (text: string) => string;
	/** How many lines the pane will actually show. */
	viewHeight: number;
	/** Lines up from the newest; 0 is the live tail. Used when `anchor` is
	 * unset — a motion names a quantity of lines, and the frame it asked for
	 * turns that quantity into an anchor. */
	scroll: number;
	/** Where the reader's place is. Takes precedence over `scroll`: the
	 * quantity was only ever a way to arrive somewhere. */
	anchor?: ChatAnchor;
	/** Rows to move the anchor's row toward the top (negative: toward the
	 * bottom) before it becomes the window's first row. A motion measured
	 * from the place the reader holds rather than from the newest line — so a
	 * poll that landed between the frame they saw and their keypress cannot
	 * turn "up one" into a jump down by whatever the child wrote meanwhile. */
	anchorOffset?: number;
}

/** Where one record's lines sit within the returned window. */
export interface ChatGroupSpan {
	record: object;
	hasTools: boolean;
	/** Window-relative rows, clipped to the window. */
	start: number;
	end: number;
}

export interface ChatWindow {
	/** Exactly the slice to display, at most `viewHeight` lines. */
	lines: string[];
	/** Lines produced while filling the window — a floor on the true total,
	 * since older records are only rendered if the window reaches them. */
	linesKnown: number;
	/** The walk consumed every retained record: `linesKnown` is the total. */
	atOldest: boolean;
	/** Record groups intersecting the window, oldest first. */
	groups: ChatGroupSpan[];
	/** What this frame actually put at its top row — the place to hold on to.
	 * Undefined when the window drew nothing. Resolving it reproduces this
	 * same window, so storing it back is what makes a clamp, a group that
	 * changed height, and an anchor the trim ate settle in one frame instead
	 * of drifting frame after frame. */
	anchor: ChatAnchor | undefined;
	/** Lines below the window's last row: what `↓ N newer lines` counts, and
	 * zero exactly when the pane is sitting on the live tail. */
	scroll: number;
}

/** Lines one tool call may contribute before the pane summarises it.
 *
 * This is a bound on pathology, not a preview mechanism. A tool with no
 * registered renderer ignores `setExpanded` and prints its whole result, so a
 * single call can be arbitrarily large; pi's own renderers, meanwhile, already
 * collapse their built-ins and carry their own truncation notices.
 *
 * The budget therefore sits far above what pi produces — measured across a
 * real 7 MB session, the widest collapsed built-in group was 47 lines (`grep`)
 * at 90 columns — because capping below that cut a second hole in the middle
 * of pi's own shaded preview. Anything under budget passes through exactly as
 * pi drew it. */
const TOOL_LINES_COLLAPSED = 200;
const TOOL_LINES_EXPANDED = 2000;
/** The width the budgets above were measured at. A group's line count is a
 * function of the pane's width — the same `grep` that draws 47 lines at 90
 * columns draws 177 at 20 — so a fixed line budget is a tightening cap as the
 * pane narrows, and would start cutting pi's own previews exactly where they
 * are already hardest to read. Scaling by width keeps the measured margin
 * constant at every pane size. */
const TOOL_BUDGET_REFERENCE_WIDTH = 96;
/** Kept from the top of a capped group, so the call itself stays visible. */
const TOOL_HEAD_LINES = 3;

/** A message body with the child's control bytes removed and its line breaks
 * kept.
 *
 * `sanitizeLine` is the one treatment, and it strips newlines along with every
 * other control character — right for a single row of an output log, fatal for
 * a message, where the newlines ARE the markdown: applied whole it turns
 * "## Head\n\n- a\n- b" into "## Head- a- b". So it runs per line.
 *
 * Tabs become spaces here as everywhere else, deliberately. A tab's rendered
 * width depends on the terminal's tab stops, so a row containing one is wider
 * on screen than `visibleWidth` reports — and pi throws on a row wider than
 * the terminal. Keeping the tab would trade one invariant for another. */
function sanitizeMessageText(text: string): string {
	return text.includes("\n") ? text.split("\n").map(sanitizeLine).join("\n") : sanitizeLine(text);
}

/** How far into a tool call's arguments the copy walks. Real calls are one or
 * two levels; the bound is against a structure built to exhaust the stack. */
const MAX_ARGUMENT_DEPTH = 16;

/** Tool arguments are model-written and pi's renderers print them as data
 * rather than as something to escape, so every string in the structure gets
 * the same treatment as prose. The walk is depth-bounded because the structure
 * comes out of a file this reader does not control. */
function sanitizeArguments(value: unknown, depth = 0): unknown {
	if (typeof value === "string") return sanitizeMessageText(value);
	if (value === null || typeof value !== "object") return value;
	if (depth >= MAX_ARGUMENT_DEPTH) {
		// Deeper than any real tool call, and the bound is what stops a hostile
		// structure from walking this reader's stack. What is down there is
		// summarised rather than handed on untreated: pi's generic renderer
		// happens to JSON-escape nested values, so nothing leaks through it
		// today, but that is a fact about how pi draws arguments and not a
		// property of this copy — a renderer that printed them raw would
		// inherit whatever was left unwalked.
		return "…";
	}
	if (Array.isArray(value)) {
		let changed = false;
		const items = value.map(item => {
			const safe = sanitizeArguments(item, depth + 1);
			if (safe !== item) changed = true;
			return safe;
		});
		return changed ? items : value;
	}
	let changed = false;
	const safe: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value)) {
		const safeKey = sanitizeLine(key);
		const safeItem = sanitizeArguments(item, depth + 1);
		if (safeKey !== key || safeItem !== item) changed = true;
		if (safeKey === "__proto__") {
			// A JSON object can carry an own "__proto__" key, and plain
			// assignment would set the prototype instead of a property — the
			// whole subtree then disappears from anything enumerating own keys,
			// which is how pi draws arguments. Defining it keeps it a property
			// and keeps the object's ordinary prototype, which pi's renderers
			// call methods on.
			Object.defineProperty(safe, safeKey, { value: safeItem, enumerable: true, writable: true, configurable: true });
		} else {
			safe[safeKey] = safeItem;
		}
	}
	// Unchanged arguments are handed back as they came, so a clean tool call
	// costs a walk rather than a copy on every cache miss.
	return changed ? safe : value;
}

/** What pi's own result sanitiser keeps and a terminal still acts on.
 *
 * `sanitizeBinaryOutput` (pi's `utils/shell`) filters C0 and a few format
 * characters and stops there, so DEL, the whole C1 range — an eight-bit CSI or
 * OSC introducer on a terminal that decodes them — and the Unicode line and
 * paragraph separators come through. The separators split a row the overlay
 * positioned as one line, which is the pane's own alignment breaking.
 *
 * Tabs, newlines and carriage returns are deliberately untouched: a result has
 * to draw exactly as the main window draws it. */
const RESIDUAL_CONTROLS = /[\u007f-\u009f\u2028\u2029]/g;

/** A tool result safe to hand to pi's renderers.
 *
 * "pi neutralises results" was measured on text blocks, and for those it holds:
 * `getTextOutput` runs them through `stripAnsi` and `sanitizeBinaryOutput`. It
 * does not hold for the rest of the block. On a terminal that cannot draw
 * images — tmux, screen, VS Code, Windows Terminal, which is where this pane
 * usually runs — an image block's `mimeType` is interpolated raw into
 * "[Image: …]", and bash's renderer interpolates `details.fullOutputPath` raw
 * into its "Full output" row. Both were measured clearing the screen. */
function sanitizeResult(result: NonNullable<SessionRecord["message"]>): NonNullable<SessionRecord["message"]> {
	const content = result.content;
	let blocks = content;
	let changed = false;
	if (Array.isArray(content)) {
		blocks = content.map(block => {
			if (typeof block === "string") {
				const safeText = sanitizeMessageText(block);
				if (safeText !== block) changed = true;
				return safeText;
			}
			if (typeof block !== "object" || block === null) return block;
			const source = block as { text?: unknown; mimeType?: unknown };
			const safe: Record<string, unknown> = { ...(block as object) };
			let touched = false;
			if (typeof source.text === "string") {
				const cleaned = source.text.replace(RESIDUAL_CONTROLS, "");
				if (cleaned !== source.text) {
					safe.text = cleaned;
					touched = true;
				}
			}
			if (typeof source.mimeType === "string") {
				const cleaned = sanitizeLine(source.mimeType);
				if (cleaned !== source.mimeType) {
					safe.mimeType = cleaned;
					touched = true;
				}
			}
			if (!touched) return block;
			changed = true;
			return safe;
		});
	}
	const details = result.details === undefined ? undefined : sanitizeArguments(result.details);
	const detailsChanged = details !== result.details;
	if (!changed && !detailsChanged) return result;
	return { ...result, ...(changed ? { content: blocks } : {}), ...(detailsChanged ? { details } : {}) };
}

/** A copy of a message safe to hand to pi's components.
 *
 * Invariant 3 says every foreign string is sanitized at its render site, and
 * this pane had one gap left: the conversation itself. Agent names, models,
 * cwd and bridge replies all pass through `sanitizeLine`; the child's own
 * words did not, so an `ESC[2J` a child wrote — quoting a file it read, or
 * building a command — cleared the reader's screen. Tool RESULTS are not
 * touched: pi's own component already neutralises them, measured collapsed and
 * expanded and for a tool with no registered renderer, and sanitizing them
 * twice would only differ from what the main window shows.
 *
 * The record itself is never mutated. It is the session record, shared with
 * the search index and the render cache. */
function sanitizeMessage(message: NonNullable<SessionRecord["message"]>): NonNullable<SessionRecord["message"]> {
	// `AssistantMessageComponent` reads exactly three fields — content,
	// stopReason, errorMessage — and prints the last one raw whenever the turn
	// ended in an error or an abort. pi writes it from whatever the provider
	// said, which makes it as foreign as the prose beside it.
	const errorMessage = typeof message.errorMessage === "string" ? sanitizeMessageText(message.errorMessage) : undefined;
	const withError = errorMessage !== undefined && errorMessage !== message.errorMessage ? { ...message, errorMessage } : message;
	const content = withError.content;
	if (typeof content === "string") return { ...withError, content: sanitizeMessageText(content) };
	if (!Array.isArray(content)) return withError;
	let changed = false;
	const blocks = content.map(block => {
		if (typeof block !== "object" || block === null) return block;
		const source = block as { type?: string; text?: unknown; thinking?: unknown; name?: unknown; arguments?: unknown };
		const safe: Record<string, unknown> = { ...(block as object) };
		let touched = false;
		if (typeof source.text === "string") {
			safe.text = sanitizeMessageText(source.text);
			touched ||= safe.text !== source.text;
		}
		if (typeof source.thinking === "string") {
			safe.thinking = sanitizeMessageText(source.thinking);
			touched ||= safe.thinking !== source.thinking;
		}
		if (source.type === "toolCall") {
			// The tool name is model-chosen too, and AGENTS.md names it.
			if (typeof source.name === "string") {
				safe.name = sanitizeLine(source.name);
				touched ||= safe.name !== source.name;
			}
			if (source.arguments !== undefined) {
				safe.arguments = sanitizeArguments(source.arguments);
				touched ||= safe.arguments !== source.arguments;
			}
		}
		if (!touched) return block;
		changed = true;
		return safe;
	});
	return changed ? { ...withError, content: blocks } : withError;
}

function textOfBlocks(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(block => (typeof block === "object" && block !== null && (block as { type?: string }).type === "text" ? String((block as { text?: unknown }).text ?? "") : ""))
		.filter(Boolean)
		.join("\n");
}

/** Whether a record renders any tool box — retained (with the group spans)
 * for a future visible per-tool focus; nothing in the hub consumes it today. */
export function hasToolCalls(record: object): boolean {
	const content = (record as SessionRecord).message?.content;
	if (!Array.isArray(content)) return false;
	return content.some(block => {
		if (typeof block !== "object" || block === null) return false;
		const b = block as { type?: string; text?: unknown };
		if (b.type === "toolCall") return true;
		// A machine-report fence renders as a tool box, so it is a tool group
		// for focusing and expanding purposes.
		if (b.type === "text" && typeof b.text === "string" && b.text.includes("```")) {
			MACHINE_REPORT_FENCE.lastIndex = 0;
			return MACHINE_REPORT_FENCE.test(b.text);
		}
		return false;
	});
}

const plainTextCache = new WeakMap<object, string>();

/** A record's searchable text: prose, thinking, tool names and arguments for
 * assistant records; result text for tool results. Bounded per part so one
 * huge result cannot make searching itself expensive. */
export function recordPlainText(record: object): string {
	const cached = plainTextCache.get(record);
	if (cached !== undefined) return cached;
	const message = (record as SessionRecord).message;
	const parts: string[] = [];
	const content = message?.content;
	if (typeof content === "string") parts.push(content.slice(0, 4000));
	else if (Array.isArray(content)) {
		for (const block of content) {
			if (typeof block !== "object" || block === null) continue;
			const b = block as { type?: string; text?: unknown; thinking?: unknown; name?: unknown; arguments?: unknown };
			if (typeof b.text === "string") parts.push(b.text.slice(0, 4000));
			if (typeof b.thinking === "string") parts.push(b.thinking.slice(0, 4000));
			if (b.type === "toolCall" && typeof b.name === "string") {
				let args = "";
				try {
					args = JSON.stringify(b.arguments ?? {});
				} catch {
					// Unserialisable arguments search as the name alone.
				}
				parts.push(`${b.name} ${args.slice(0, 2000)}`);
			}
		}
	}
	const text = parts.join("\n");
	plainTextCache.set(record, text);
	return text;
}

interface GroupCacheEntry {
	width: number;
	expanded: boolean;
	cwd: string;
	/** The result objects this render drew, in call order. Paging older records
	 * in can change which result a call id resolves to, and a cached record
	 * would otherwise keep showing the one it was drawn with. Comparing the
	 * objects catches exactly that; a global "results changed" counter in the
	 * key would instead evict every cached record every time any child emitted
	 * any tool result, which is the cost this cache exists to avoid. */
	results: Array<NonNullable<SessionRecord["message"]> | undefined>;
	lines: string[];
}

/** The results a record's calls resolve to right now, in call order. */
function resultsUsedBy(record: SessionRecord, resultsByCallId: ResultsById): Array<NonNullable<SessionRecord["message"]> | undefined> {
	const content = record.message?.content;
	if (!Array.isArray(content)) return [];
	const used: Array<NonNullable<SessionRecord["message"]> | undefined> = [];
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		const call = block as { type?: string; id?: string };
		if (call.type !== "toolCall") continue;
		used.push(typeof call.id === "string" ? resultsByCallId.get(call.id) : undefined);
	}
	return used;
}

/** Whether a cached entry was drawn with the results in force now. Walks the
 * blocks rather than rebuilding the list, so the common record — no tool calls
 * at all — costs one length check. */
function resultsUnchanged(record: SessionRecord, resultsByCallId: ResultsById, cached: readonly unknown[]): boolean {
	const content = record.message?.content;
	if (!Array.isArray(content)) return cached.length === 0;
	let index = 0;
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		const call = block as { type?: string; id?: string };
		if (call.type !== "toolCall") continue;
		const result = typeof call.id === "string" ? resultsByCallId.get(call.id) : undefined;
		if (index >= cached.length || cached[index] !== result) return false;
		index++;
	}
	return index === cached.length;
}

/** Rendered lines per record, keyed on the record object itself, so scrolling
 * and polling reuse work instead of repeating it. Weak, so trimming the tail's
 * records releases their lines too. */
const groupCache = new WeakMap<object, GroupCacheEntry>();

function capToolLines(lines: string[], expanded: boolean, width: number, dim: (text: string) => string): string[] {
	const base = expanded ? TOOL_LINES_EXPANDED : TOOL_LINES_COLLAPSED;
	// Ceiling as well as floor, so the bound holds on its own rather than on a
	// minimum pane width enforced by the caller in another file.
	const scaled = Math.round((base * TOOL_BUDGET_REFERENCE_WIDTH) / Math.max(1, width));
	const budget = Math.min(base * 5, Math.max(base, scaled));
	if (lines.length <= budget) return lines;
	const tailKeep = Math.max(1, budget - TOOL_HEAD_LINES - 1);
	const hidden = lines.length - TOOL_HEAD_LINES - tailKeep;
	return [
		...lines.slice(0, TOOL_HEAD_LINES),
		dim(`  … ${hidden} lines hidden${expanded ? "" : " · x to expand"}`),
		...lines.slice(-tailKeep),
	];
}

type ResultsById = Map<string, NonNullable<SessionRecord["message"]>>;

function collectResults(records: readonly SessionRecord[]): ResultsById {
	const resultsByCallId: ResultsById = new Map();
	for (const record of records) {
		const message = record.message;
		if (message?.role === "toolResult" && typeof message.toolCallId === "string") {
			// First result wins, matching how the session was actually consumed.
			if (!resultsByCallId.has(message.toolCallId)) resultsByCallId.set(message.toolCallId, message);
		}
	}
	return resultsByCallId;
}

/** Tool call ids in a record that have no result yet. A record holding one is
 * still being answered: its lines will change when the result lands, in a
 * later record that leaves this one untouched. Caching it would freeze the
 * call as permanently pending — which is every tool call on a live child, the
 * one thing the pane exists to show. */
function unresolvedCalls(record: SessionRecord, resultsByCallId: ResultsById): boolean {
	const content = record.message?.content;
	if (!Array.isArray(content)) return false;
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		const call = block as { type?: string; id?: string };
		if (call.type !== "toolCall") continue;
		if (typeof call.id !== "string" || !resultsByCallId.has(call.id)) return true;
	}
	return false;
}

/** The machine-report fence tags the subagents extension instructs children to
 * end with (`acceptance.ts`: "Finish with a fenced JSON block tagged
 * `acceptance-report`…") and then parses for its pass/fail verdict. It is
 * structured output for a machine, printed as prose — a wall of dim JSON in
 * the middle of a conversation. */
const MACHINE_REPORT_FENCE = /```[ \t]*(acceptance(?:[-_]report)?|acceptancereport)[ \t]*\r?\n([\s\S]*?)\r?\n?```/gi;

interface MachineReport {
	tag: string;
	body: string;
}

/** Split machine-report fences out of a message, returning a copy with the
 * fences removed and the reports to render separately. The original message
 * is never mutated — it is the session record itself. Applies to user
 * messages too: the task prompt quotes the report SHAPE at the child, and a
 * 40-line placeholder JSON wall reads no better for being a quotation. */
function extractMachineReports(message: NonNullable<SessionRecord["message"]>): { prose: NonNullable<SessionRecord["message"]>; reports: MachineReport[] } {
	if (!Array.isArray(message.content)) return { prose: message, reports: [] };
	const reports: MachineReport[] = [];
	let changed = false;
	const content: unknown[] = [];
	for (const block of message.content) {
		const text = typeof block === "object" && block !== null && (block as { type?: string }).type === "text" ? (block as { text?: unknown }).text : undefined;
		if (typeof text !== "string" || !text.includes("```")) {
			content.push(block);
			continue;
		}
		MACHINE_REPORT_FENCE.lastIndex = 0;
		const stripped = text.replace(MACHINE_REPORT_FENCE, (_whole, tag: string, body: string) => {
			reports.push({ tag: tag.toLowerCase(), body });
			return "";
		});
		if (stripped === text) {
			content.push(block);
			continue;
		}
		changed = true;
		if (stripped.trim()) content.push({ ...(block as object), text: stripped.replace(/\n{3,}/g, "\n\n").trimEnd() });
	}
	if (!changed) return { prose: message, reports: [] };
	return { prose: { ...message, content }, reports };
}

function pushReportBoxes(
	reports: MachineReport[],
	lines: string[],
	width: number,
	options: ChatRenderOptions,
	expanded: boolean,
): void {
	for (const report of reports) {
		// A real tool component, so the report wears the same box every other
		// piece of machine output wears — and inherits whatever treatment the
		// running pi gives renderer-less tools, exactly like the main window
		// would if this were a tool. Same replay rules as real calls: args
		// complete, never markExecutionStarted.
		const component = new ToolExecutionComponent(
			report.tag,
			`report-${lines.length}`,
			{},
			undefined,
			undefined,
			options.tui,
			options.cwd,
		);
		component.setArgsComplete();
		component.updateResult({ content: [{ type: "text", text: report.body }], isError: false } as never);
		component.setExpanded(expanded);
		lines.push(...capToolLines(component.render(width), expanded, width, options.dim));
	}
}

function renderRecord(
	record: SessionRecord,
	resultsByCallId: ResultsById,
	width: number,
	options: ChatRenderOptions,
	expanded: boolean,
): string[] {
	const raw = record.message;
	if (!raw) return [];
	// Only these two roles draw anything; copying a tool result here would be a
	// copy whose render is thrown away by the guard below.
	if (raw.role !== "user" && raw.role !== "assistant") return [];
	// Sanitized before anything reads it, so every path below — prose, machine
	// reports, tool names, tool arguments — draws from the safe copy.
	const message = sanitizeMessage(raw);
	const markdownTheme = getMarkdownTheme();
	const lines: string[] = [];

	if (message.role === "user") {
		const { prose, reports } = extractMachineReports(message);
		const text = textOfBlocks(prose.content);
		if (text.trim()) lines.push(...new UserMessageComponent(text, markdownTheme).render(width));
		pushReportBoxes(reports, lines, width, options, expanded);
		return lines;
	}
	if (message.role !== "assistant") return lines;

	// Guard before constructing, not after: the component reads `content`
	// eagerly and throws on a shape it does not expect.
	if (!Array.isArray(message.content)) return lines;
	const { prose, reports } = extractMachineReports(message);
	lines.push(...new AssistantMessageComponent(prose as never, false, markdownTheme).render(width));
	pushReportBoxes(reports, lines, width, options, expanded);

	for (const block of message.content) {
		if (typeof block !== "object" || block === null) continue;
		const call = block as { type?: string; id?: string; name?: string; arguments?: unknown };
		if (call.type !== "toolCall" || typeof call.name !== "string") continue;
		const callId = typeof call.id === "string" ? call.id : `hub-${lines.length}`;
		const component = new ToolExecutionComponent(
			call.name,
			callId,
			call.arguments ?? {},
			undefined,
			undefined,
			options.tui,
			options.cwd,
		);
		component.setArgsComplete();
		// Deliberately no markExecutionStarted(): the component would time its
		// own instant replay and print a fabricated duration.
		const result = resultsByCallId.get(callId);
		// The component filters `content` without checking it is a list.
		if (result && Array.isArray(result.content)) component.updateResult(sanitizeResult(result) as never);
		component.setExpanded(expanded);
		lines.push(...capToolLines(component.render(width), expanded, width, options.dim));
	}
	return lines;
}

/** One record's rendered lines, cached against everything that shapes them.
 * Every render is behind a catch: these are foreign components reading a file
 * another process writes, and an exception here reaches pi's uncaught handler,
 * which exits the user's session outright. */
function groupLines(record: SessionRecord, resultsByCallId: ResultsById, width: number, options: ChatRenderOptions): string[] {
	const expanded = options.expandedFor ? options.expandedFor(record) : options.expandedTools;
	// `cwd` is baked into what the components draw (file links, relativised
	// paths), so it belongs in the key even though every selection currently
	// builds fresh records and cannot collide.
	const pending = unresolvedCalls(record, resultsByCallId);
	const cached = pending ? undefined : groupCache.get(record);
	if (cached && cached.width === width && cached.expanded === expanded && cached.cwd === options.cwd && resultsUnchanged(record, resultsByCallId, cached.results)) return cached.lines;
	let lines: string[];
	try {
		lines = renderRecord(record, resultsByCallId, width, options, expanded);
	} catch (error) {
		lines = [options.dim(`⚠ unreadable record: ${error instanceof Error ? error.message : String(error)}`)];
	}
	if (!pending) groupCache.set(record, { width, expanded, cwd: options.cwd, results: resultsUsedBy(record, resultsByCallId), lines });
	return lines;
}

/** Render just the window the pane will show.
 *
 * Records are walked newest-first and stop as soon as the window is full, so
 * the cost is the size of the viewport rather than the size of the session.
 * Rendering the whole retained transcript instead made a cold rebuild take
 * over a second on a real 7 MB session — paid on the host's event loop, which
 * is the same one serving the user's own conversation. */
export function buildChatWindow(tail: SessionTail, width: number, options: ChatRenderOptions): ChatWindow {
	const resultsByCallId = collectResults(tail.records);

	// Where the walk has to reach. A scroll names a quantity of lines, so it
	// stops once it has them. An anchor names a record, so it reaches that
	// record — and then keeps going until the window can be filled and the
	// rows a motion wants above the place exist. Stopping on the record alone
	// was the first version: when the groups below the anchor shrank (`x`
	// collapsing them) or the pane grew, it drew what it had walked and
	// nothing more — twelve rows of twenty-two, the rest blank, and the pane
	// claiming to follow a conversation that could have filled it. Either way
	// nothing above the viewport's top row is rendered but what a motion asked
	// for, which is what keeps the cost the viewport's.
	//
	// An anchor whose record is no longer resident finds nothing to stop on
	// and walks everything — which is the landing the trim case wants anyway.
	const anchored = options.anchor !== undefined;
	const anchorIndex = options.anchor ? (tail.records as object[]).indexOf(options.anchor.record) : -1;
	const rowsAbove = anchored ? Math.max(0, options.anchorOffset ?? 0) : 0;
	const wanted = Math.max(1, options.viewHeight + Math.max(0, options.scroll));
	const walked: Array<{ record: SessionRecord; lines: string[] }> = [];
	let linesKnown = 0;
	let linesAboveAnchor = 0;
	let index = tail.records.length - 1;
	for (; index >= 0; index--) {
		const record = tail.records[index]!;
		const lines = groupLines(record, resultsByCallId, width, options);
		walked.push({ record, lines });
		linesKnown += lines.length;
		if (anchored) {
			if (index < anchorIndex) linesAboveAnchor += lines.length;
			if (index <= anchorIndex && linesKnown >= options.viewHeight && linesAboveAnchor >= rowsAbove) break;
		} else if (linesKnown >= wanted) break;
	}
	// `index` is the oldest record the walk rendered, or below zero when it ran
	// out of records before it was satisfied.
	const atOldest = index <= 0;

	const all: string[] = [];
	const spans: Array<{ record: SessionRecord; start: number; end: number }> = [];
	for (let group = walked.length - 1; group >= 0; group--) {
		const { record, lines } = walked[group]!;
		spans.push({ record, start: all.length, end: all.length + lines.length });
		all.push(...lines);
	}
	let markerRow = false;
	if (atOldest) {
		while (all.length > 0 && !(all.at(-1) ?? "").trim()) all.pop();
		// Three things the top of the window may have to admit, in one row:
		// that the conversation starts above it, that a record inside what it
		// DOES show could not be parsed, and which of the two the reader can do
		// something about. A reader who can keep scrolling and a reader who has
		// reached the pane's limit need different next moves, and the handoff
		// to pi belongs only to the second.
		const parts: string[] = [];
		if (tail.truncatedHead) parts.push("earlier conversation omitted");
		// "entry", not "record": the pager stepped over these without parsing
		// them, so it does not know whether they were conversation or the
		// bookkeeping the pane never shows. Claiming a lost message is a guess.
		// "could not be read" covers both ways it happens — longer than a page,
		// or cut off by the head — because the reader's move is the same.
		if (tail.skippedEntries > 0) parts.push(`${tail.skippedEntries} entr${tail.skippedEntries === 1 ? "y" : "ies"} could not be read`);
		if (parts.length > 0) {
			parts.push(tail.truncatedHead && !tail.historyCapped ? "scroll up for more" : "y copies the path to read it in pi");
			all.unshift(options.dim(`↑ ${parts.join(" · ")}`));
			markerRow = true;
			for (const span of spans) {
				span.start += 1;
				span.end += 1;
			}
		}
	}

	// One window, two ways of saying where it starts, resolved in the
	// coordinates the window is built in — which is the whole reason the
	// resolve lives here rather than in the pane. `bottomOffsetOfRecord` counts
	// raw group lines; these lines have had a marker put above them and blank
	// rows taken off the bottom, so a position computed out there is a position
	// off by that furniture, and re-reading it back would move the pane by the
	// difference on every frame.
	const maxTop = Math.max(0, all.length - options.viewHeight);
	let top: number;
	if (options.anchor !== undefined) {
		const span = spans.find(candidate => candidate.record === options.anchor!.record);
		if (span === undefined) {
			// The record the reader was anchored to is not resident any more:
			// the forward trim took it from the front while they were reading
			// it. The oldest record still here is the nearest surviving place,
			// under a marker that is now true of what they were reading.
			top = 0;
		} else {
			// A group that grew keeps the reader's row where it was; one that
			// shrank under them keeps them inside it rather than above it. A
			// motion then moves from that row, in rows, in these coordinates.
			const height = span.end - span.start;
			top = span.start + Math.min(Math.max(options.anchor.line, -1), Math.max(0, height - 1)) - (options.anchorOffset ?? 0);
		}
	} else {
		top = maxTop - Math.min(Math.max(0, options.scroll), maxTop);
	}
	const windowStart = Math.min(Math.max(0, top), maxTop);
	const end = Math.min(all.length, windowStart + options.viewHeight);
	const scroll = all.length - end;
	const groups: ChatGroupSpan[] = [];
	for (const span of spans) {
		const clampedEnd = Math.min(span.end, all.length);
		if (clampedEnd <= windowStart || span.start >= end) continue;
		groups.push({
			record: span.record,
			hasTools: hasToolCalls(span.record),
			start: Math.max(0, span.start - windowStart),
			end: Math.min(options.viewHeight, clampedEnd - windowStart),
		});
	}
	// What the frame put at its top row, for the pane to hold on to. Reported
	// rather than assumed: the row asked for is not always the row drawn — the
	// bound above pulls a position that has run past the bottom back to the
	// tail, and a trimmed anchor lands here at the top instead.
	let anchor: ChatAnchor | undefined;
	if (end > windowStart && spans.length > 0) {
		if (markerRow && windowStart === 0) anchor = { record: spans[0]!.record, line: -1 };
		else {
			for (const span of spans) {
				if (span.start <= windowStart && windowStart < span.end) {
					anchor = { record: span.record, line: windowStart - span.start };
					break;
				}
			}
			// Only reachable if the top row belongs to no group at all, which
			// the construction above does not produce. Naming the oldest
			// walked record is a place; leaving it undefined would be read as
			// "following", which would be a false claim about a scrolled pane.
			anchor ??= { record: spans[0]!.record, line: 0 };
		}
	}
	const window = all.slice(windowStart, end);
	// Pi's renderer throws on any row wider than the terminal, and these rows
	// come from components that were not told our width is a panel column.
	return { lines: window.map(line => truncateToWidth(line, width)), linesKnown: all.length, atOldest, groups, anchor, scroll };
}

/** Lines from the live tail up to and including `recordIndex`'s group — the
 * quantity a search jump turns into a scroll offset. Walks (cached) renders
 * down to the target, so a deep first jump costs what paging there would;
 * afterwards the cache answers. Returns undefined for an unknown index. */
export function bottomOffsetOfRecord(tail: SessionTail, recordIndex: number, width: number, options: ChatRenderOptions): number | undefined {
	if (recordIndex < 0 || recordIndex >= tail.records.length) return undefined;
	const resultsByCallId = collectResults(tail.records);
	let below = 0;
	for (let index = tail.records.length - 1; index >= recordIndex; index--) {
		below += groupLines(tail.records[index]!, resultsByCallId, width, options).length;
	}
	return below;
}
