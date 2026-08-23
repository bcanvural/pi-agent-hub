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

/** Only this much of a large session is read, from the end, on initial attach.
 * Sessions here run to megabytes; the pane is a viewer, not an archaeologist.
 * Older pages are user-requested and bounded independently. */
const MAX_TAIL_BYTES = 4 * 1024 * 1024;

/** Initial newest records rendered. Once the user asks for history, pages stay
 * resident so scrolling can keep reaching the true beginning. */
const INITIAL_MAX_RECORDS = 400;

/** One synchronous user-requested backward read. Keeping this below the
 * initial attach bound prevents a single scroll event from reading a whole
 * session. */
const BACKWARD_PAGE_BYTES = 1024 * 1024;

/** A byte page can contain thousands of tiny records. Retaining only its
 * nearest records makes each prepend bounded without skipping history: the
 * next request ends at the earliest retained record and rereads farther back. */
const BACKWARD_PAGE_RECORDS = 1024;

/** JSONL records larger than one page are not safe to decode on the UI event
 * loop. They are skipped after their newline is located; neither direction
 * retains or joins more than this many bytes for a seam. */
const MAX_JSONL_LINE_BYTES = 1024 * 1024;

/** User-loaded records stay resident only within an explicit serialized-byte
 * and count budget. Once the budget is hit, newer resident pages are evicted;
 * the file remains the source of truth and G can reattach its bounded tail. */
const MAX_RESIDENT_RECORD_BYTES = 64 * 1024 * 1024;
const MAX_RESIDENT_RECORDS = 8192;

/** How much of the consumed tail is remembered to detect a rewrite. */
const ANCHOR_BYTES = 64;

interface SessionFileState {
	size: number;
	identity: string;
	changeToken: string;
}

function sessionFileState(filePath: string): SessionFileState {
	try {
		const stat = fs.statSync(filePath, { bigint: true }) as fs.BigIntStats & { birthtimeNs?: bigint; ctimeNs?: bigint };
		const size = Number(stat.size);
		if (!Number.isSafeInteger(size) || size < 0) throw new RangeError("session file is too large to address safely");
		const birth = stat.birthtimeNs ?? stat.birthtimeMs * 1_000_000n;
		const changed = stat.ctimeNs ?? stat.ctimeMs * 1_000_000n;
		return {
			size,
			identity: `${stat.ino}:${stat.dev}:${birth}`,
			changeToken: `ns:${changed}`,
		};
	} catch (error) {
		// Older Node/filesystem combinations may not expose nanosecond bigint
		// timestamps. Keep the same identity/token semantics at their best
		// portable resolution; a missing file still throws from this fallback.
		if (error instanceof RangeError) throw error;
		const stat = fs.statSync(filePath);
		return {
			size: stat.size,
			identity: `${stat.ino}:${stat.dev}:${stat.birthtimeMs}`,
			changeToken: `ms:${stat.ctimeMs}:${stat.mtimeMs}`,
		};
	}
}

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

function messageRecord(line: Buffer): SessionRecord | undefined {
	if (line.length > MAX_JSONL_LINE_BYTES) return undefined;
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

/** Visit only newline-terminated lines and return the byte count consumed.
 * Keeping offsets in bytes makes a backward seam independent of UTF-8 code
 * point width and leaves a split final line for the next poll/page. */
function visitCompleteLines(
	data: Buffer,
	dataStart: number,
	visit: (line: Buffer, lineStart: number, lineEnd: number) => void,
): number {
	let lineStart = 0;
	while (true) {
		const newline = data.indexOf(0x0a, lineStart);
		if (newline === -1) return lineStart;
		visit(data.subarray(lineStart, newline), dataStart + lineStart, dataStart + newline + 1);
		lineStart = newline + 1;
	}
}

/** Incremental reader for a session JSONL file someone else is writing.
 *
 * Appends are consumed from a byte offset; a shrinking file (rewritten or
 * replaced) resets the tail. The leftover partial line is kept as BYTES, not
 * string — a UTF-8 sequence split across two polls must not be decoded in
 * halves. */
export interface SessionTailTestHooks {
	/** Deterministic race injection after bytes are read but before they commit. */
	afterForwardRead?: () => void;
}

export class SessionTail {
	readonly records: SessionRecord[] = [];
	readonly filePath: string;
	/** True while bytes before the retained records still need paging in. */
	truncatedHead = false;
	/** False once the file has gone missing — the pane says so rather than
	 * showing an empty conversation and letting the reader assume silence. */
	fileExists = true;
	private offset = 0;
	/** Byte offset of the earliest complete line represented by `records`, or
	 * the next line after the initial seam before the first message is parsed. */
	private headOffset = 0;
	/** Byte offsets parallel to `records`; backward pages use them to stop at a
	 * record boundary after the initial 400-record cap. */
	private readonly recordOffsets: number[] = [];
	private readonly recordSizes: number[] = [];
	private residentBytes = 0;
	private newerEvicted = false;
	private attachmentEpochValue = 0;
	private recordsEpochValue = 0;
	private readonly resultsByCallId = new Map<string, NonNullable<SessionRecord["message"]>>();
	private resultGenerationValue = 0;
	/** Bytes from a backward page whose first line crossed its left edge. They
	 * are copied and completed by the next page instead of being dropped. */
	private backwardCarry: Buffer = Buffer.alloc(0);
	private backwardSkipping = false;
	private lastBackwardReadBytesValue = 0;
	/** Once true, append polls keep all user-loaded pages resident. */
	private historyLoaded = false;
	private leftover: Buffer = Buffer.alloc(0);
	private forwardSkipping = false;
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
	private changeToken = "";
	private anchor: Buffer = Buffer.alloc(0);
	private headBefore = Buffer.alloc(0);
	private headAfter = Buffer.alloc(0);
	private headAnchorSet = false;
	private forwardRetrying = false;
	private readonly testHooks: SessionTailTestHooks | undefined;

	constructor(filePath: string, testHooks?: SessionTailTestHooks) {
		this.filePath = filePath;
		this.testHooks = testHooks;
	}

	/** The result index is maintained while pages move, so a viewport render
	 * does not rescan every resident record just to pair tool calls. */
	get resultMap(): ReadonlyMap<string, NonNullable<SessionRecord["message"]>> {
		return this.resultsByCallId;
	}

	get resultGeneration(): number {
		return this.resultGenerationValue;
	}

	get attachmentEpoch(): number {
		return this.attachmentEpochValue;
	}

	get recordsEpoch(): number {
		return this.recordsEpochValue;
	}

	/** Minimal deterministic harness signals for byte/state work bounds. */
	get lastBackwardReadBytes(): number {
		return this.lastBackwardReadBytesValue;
	}

	get bufferedLineBytes(): number {
		return Math.max(this.leftover.length, this.backwardCarry.length);
	}

	private clearResultMap(): void {
		if (this.resultsByCallId.size === 0) return;
		this.resultsByCallId.clear();
		this.resultGenerationValue++;
	}

	private rebuildResultMap(): void {
		const next = new Map<string, NonNullable<SessionRecord["message"]>>();
		for (const record of this.records) {
			const message = record.message;
			if (message?.role === "toolResult" && typeof message.toolCallId === "string" && !next.has(message.toolCallId)) {
				next.set(message.toolCallId, message);
			}
		}
		if (next.size === this.resultsByCallId.size) {
			let same = true;
			for (const [id, message] of next) {
				if (this.resultsByCallId.get(id) !== message) {
					same = false;
					break;
				}
			}
			if (same) return;
		}
		this.resultsByCallId.clear();
		for (const [id, message] of next) this.resultsByCallId.set(id, message);
		this.resultGenerationValue++;
	}

	private rememberResult(record: SessionRecord, replace = false): void {
		const message = record.message;
		if (message?.role !== "toolResult" || typeof message.toolCallId !== "string") return;
		const current = this.resultsByCallId.get(message.toolCallId);
		if (current !== message && (replace || current === undefined)) {
			this.resultsByCallId.set(message.toolCallId, message);
			this.resultGenerationValue++;
		}
	}

	private enforceResidentBound(transientSuffixStart = 0): void {
		if (!this.historyLoaded) return;
		let evicted = false;
		let residentInvalidated = false;
		while (this.records.length > MAX_RESIDENT_RECORDS || this.residentBytes > MAX_RESIDENT_RECORD_BYTES) {
			const index = this.records.length - 1;
			if (index < 0) break;
			if (!evicted) this.newerEvicted = true;
			evicted = true;
			if (index < transientSuffixStart) residentInvalidated = true;
			this.residentBytes -= this.recordSizes[index] ?? 0;
			this.records.pop();
			this.recordOffsets.pop();
			this.recordSizes.pop();
		}
		if (residentInvalidated) this.recordsEpochValue++;
		// A transient appended tool result still entered the index before it was
		// rejected, so any eviction requires an effective-map reconciliation.
		if (evicted) this.rebuildResultMap();
	}

	private markMissing(): boolean {
		const changed = this.fileExists;
		if (this.fileExists || this.started) {
			this.started = false;
			this.attachmentEpochValue++;
			this.recordsEpochValue++;
		}
		this.fileExists = false;
		return changed;
	}

	/** Reattach the bounded newest page after resident history evicted newer
	 * records. It is deliberately a no-op while all pages still fit. */
	resetToLiveTail(): boolean {
		if (!this.newerEvicted) return false;
		this.started = false;
		this.poll();
		return true;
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
			fs.closeSync(fd);
		}
	}

	/** Keep bytes on both sides of the backward seam. The forward anchor can
	 * stay unchanged when a same-size rewrite edits only the old head. */
	private refreshHeadAnchor(): void {
		let stat: fs.Stats;
		try {
			stat = fs.statSync(this.filePath);
		} catch {
			return;
		}
		const beforeLength = Math.min(ANCHOR_BYTES, this.headOffset);
		const afterLength = Math.min(ANCHOR_BYTES, Math.max(0, stat.size - this.headOffset));
		let fd: number;
		try {
			fd = fs.openSync(this.filePath, "r");
		} catch {
			return;
		}
		try {
			const before = Buffer.alloc(beforeLength);
			const after = Buffer.alloc(afterLength);
			const beforeRead = beforeLength === 0 ? beforeLength : fs.readSync(fd, before, 0, beforeLength, this.headOffset - beforeLength);
			const afterRead = afterLength === 0 ? afterLength : fs.readSync(fd, after, 0, afterLength, this.headOffset);
			if (beforeRead !== beforeLength || afterRead !== afterLength) return;
			this.headBefore = before;
			this.headAfter = after;
			this.headAnchorSet = true;
		} catch {
			// A short or vanished read is retried on the next poll/page.
		} finally {
			fs.closeSync(fd);
		}
	}

	private headAnchorHolds(): boolean {
		if (!this.headAnchorSet) return true;
		let stat: fs.Stats;
		try {
			stat = fs.statSync(this.filePath);
		} catch {
			return true;
		}
		if (stat.size < this.headOffset || stat.size < this.headOffset + this.headAfter.length) return false;
		let fd: number;
		try {
			fd = fs.openSync(this.filePath, "r");
		} catch {
			return true;
		}
		try {
			const before = Buffer.alloc(this.headBefore.length);
			const after = Buffer.alloc(this.headAfter.length);
			const beforeRead = this.headBefore.length === 0 ? 0 : fs.readSync(fd, before, 0, before.length, this.headOffset - before.length);
			const afterRead = this.headAfter.length === 0 ? 0 : fs.readSync(fd, after, 0, after.length, this.headOffset);
			return beforeRead === before.length && afterRead === after.length && before.equals(this.headBefore) && after.equals(this.headAfter);
		} catch {
			return true;
		} finally {
			fs.closeSync(fd);
		}
	}

	private retryFreshPoll(): boolean {
		this.started = false;
		// One immediate retry gives render/timer callers a fresh bounded view.
		// A writer racing that retry leaves the already-cleared state empty and
		// defers again, rather than recursing until the host stack is exhausted.
		if (this.forwardRetrying) return true;
		this.forwardRetrying = true;
		try {
			this.poll();
			return true;
		} finally {
			this.forwardRetrying = false;
		}
	}

	/** Consume anything new. True when records were appended or reset. */
	poll(): boolean {
		let reset = false;
		let stat: SessionFileState;
		try {
			stat = sessionFileState(this.filePath);
		} catch {
			return this.markMissing();
		}
		this.fileExists = true;
		const identity = stat.identity;
		if (this.started && identity !== this.identity) {
			// A different file wearing the same name: start over rather than
			// stitch two transcripts together.
			this.started = false;
		}
		this.identity = identity;
		if (this.started && (!this.anchorHolds() || !this.headAnchorHolds())) this.started = false;
		if (this.started && stat.size === this.offset && this.changeToken !== "" && stat.changeToken !== this.changeToken) {
			// Equal-size in-place rewrites can live outside all sampled anchors.
			// ctime is only destructive when there is no append growth to consume.
			this.started = false;
		}
		if (!this.started || stat.size < this.offset) {
			reset = true;
			this.attachmentEpochValue++;
			this.recordsEpochValue++;
			this.records.length = 0;
			this.recordOffsets.length = 0;
			this.recordSizes.length = 0;
			this.residentBytes = 0;
			this.newerEvicted = false;
			this.clearResultMap();
			this.leftover = Buffer.alloc(0);
			this.forwardSkipping = false;
			this.backwardCarry = Buffer.alloc(0);
			this.backwardSkipping = false;
			this.lastBackwardReadBytesValue = 0;
			this.headBefore = Buffer.alloc(0);
			this.headAfter = Buffer.alloc(0);
			this.headAnchorSet = false;
			this.historyLoaded = false;
			this.truncatedHead = stat.size > MAX_TAIL_BYTES;
			this.offset = this.truncatedHead ? stat.size - MAX_TAIL_BYTES : 0;
			this.headOffset = this.offset;
			// A mid-file start lands mid-line; the first newline is the seam.
			this.skipFirstLine = this.truncatedHead;
			this.anchor = Buffer.alloc(0);
			this.changeToken = stat.changeToken;
			this.started = true;
		}
		if (stat.size === this.offset) {
			this.changeToken = stat.changeToken;
			this.refreshHeadAnchor();
			return reset;
		}

		const chunkStart = this.offset;
		let fd: number;
		try {
			fd = fs.openSync(this.filePath, "r");
		} catch {
			return this.markMissing();
		}
		let chunk: Buffer;
		try {
			// Appends are hostile too: a delayed timer can find a huge delta. Read
			// it over bounded polls instead of allocating the whole growth at once.
			const buffer = Buffer.alloc(Math.min(MAX_TAIL_BYTES, stat.size - chunkStart));
			// The cursor remains staged until a post-read file token proves these
			// bytes still belong to the attachment that supplied the pre-read stat.
			const read = fs.readSync(fd, buffer, 0, buffer.length, chunkStart);
			chunk = read === buffer.length ? buffer : buffer.subarray(0, Math.max(0, read));
		} catch {
			return false;
		} finally {
			fs.closeSync(fd);
		}
		try {
			this.testHooks?.afterForwardRead?.();
		} catch {
			return false;
		}
		let after: SessionFileState;
		try {
			after = sessionFileState(this.filePath);
		} catch {
			return this.markMissing();
		}
		const readEnd = chunkStart + chunk.length;
		if (
			after.identity !== this.identity ||
			after.size < stat.size ||
			after.size < readEnd ||
			(after.size === stat.size && after.changeToken !== stat.changeToken) ||
			!this.anchorHolds() ||
			!this.headAnchorHolds()
		) {
			return this.retryFreshPoll();
		}
		if (chunk.length === 0) return reset;
		const transientSuffixStart = this.records.length;
		this.offset = readEnd;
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

		let appended = false;
		const acceptLine = (line: Buffer | undefined, lineStart: number, lineEnd: number): void => {
			if (this.skipFirstLine) {
				this.skipFirstLine = false;
				// The first line after an initial mid-file seek is the seam. It
				// becomes eligible for a backward page, not the forward tail.
				this.headOffset = lineEnd;
				return;
			}
			if (line === undefined) return;
			const record = messageRecord(line);
			if (!record) return;
			this.records.push(record);
			this.recordOffsets.push(lineStart);
			this.recordSizes.push(line.length + 1);
			this.residentBytes += line.length + 1;
			appended = true;
		};

		let cursor = 0;
		if (this.forwardSkipping) {
			const newline = chunk.indexOf(0x0a);
			if (newline === -1) {
				cursor = chunk.length;
			} else {
				acceptLine(undefined, chunkStart, chunkStart + newline + 1);
				this.forwardSkipping = false;
				cursor = newline + 1;
			}
		}
		if (!this.forwardSkipping && cursor < chunk.length && this.leftover.length > 0) {
			const newline = chunk.indexOf(0x0a, cursor);
			if (newline === -1) {
				const part = chunk.subarray(cursor);
				if (this.leftover.length + part.length > MAX_JSONL_LINE_BYTES) {
					this.leftover = Buffer.alloc(0);
					this.forwardSkipping = true;
				} else {
					this.leftover = Buffer.concat([this.leftover, part]);
				}
				cursor = chunk.length;
			} else {
				const part = chunk.subarray(cursor, newline);
				const lineStart = chunkStart + cursor - this.leftover.length;
				if (this.leftover.length + part.length <= MAX_JSONL_LINE_BYTES) {
					acceptLine(Buffer.concat([this.leftover, part]), lineStart, chunkStart + newline + 1);
				} else {
					acceptLine(undefined, lineStart, chunkStart + newline + 1);
				}
				this.leftover = Buffer.alloc(0);
				cursor = newline + 1;
			}
		}
		if (!this.forwardSkipping && cursor < chunk.length) {
			const data = chunk.subarray(cursor);
			const consumed = visitCompleteLines(data, chunkStart + cursor, (line, lineStart, lineEnd) => acceptLine(line, lineStart, lineEnd));
			const partial = data.subarray(consumed);
			if (partial.length > MAX_JSONL_LINE_BYTES) {
				this.forwardSkipping = true;
				this.leftover = Buffer.alloc(0);
			} else {
				// Copying prevents a tiny partial line from pinning the bounded read.
				this.leftover = Buffer.from(partial);
			}
		}

		let trimmed = false;
		if (!this.historyLoaded && this.records.length > INITIAL_MAX_RECORDS) {
			const drop = this.records.length - INITIAL_MAX_RECORDS;
			this.records.splice(0, drop);
			this.recordsEpochValue++;
			this.recordOffsets.splice(0, drop);
			this.recordSizes.splice(0, drop);
			this.residentBytes = this.recordSizes.reduce((sum, size) => sum + size, 0);
			this.headOffset = this.recordOffsets[0] ?? this.headOffset;
			trimmed = true;
		}
		this.truncatedHead = this.headOffset > 0;
		this.enforceResidentBound(transientSuffixStart);
		if (reset || trimmed) {
			// A destructive attachment/front trim needs the full effective map.
			this.rebuildResultMap();
		} else {
			// Only suffix records that survived the resident bound become visible
			// results; a self-evicted transient append changes no generation.
			for (let index = transientSuffixStart; index < this.records.length; index++) this.rememberResult(this.records[index]!);
		}
		this.changeToken = after.changeToken;
		this.refreshHeadAnchor();
		return appended || reset;
	}

	/** Prepend one bounded page of older complete lines. A page may end on a
	 * line seam; its crossing bytes stay copied until the next call, so no
	 * record is lost or emitted twice. */
	loadOlderPage(): boolean {
		if (!this.started || !this.fileExists) return false;
		if (!this.truncatedHead || this.headOffset <= 0) {
			this.truncatedHead = false;
			return false;
		}
		let stat: SessionFileState;
		try {
			stat = sessionFileState(this.filePath);
		} catch {
			return this.markMissing();
		}
		this.fileExists = true;
		const identity = stat.identity;
		if (
			identity !== this.identity ||
			stat.size < this.offset ||
			stat.size < this.headOffset ||
			(stat.size === this.offset && this.changeToken !== "" && stat.changeToken !== this.changeToken) ||
			!this.anchorHolds() ||
			!this.headAnchorHolds()
		) {
			// Let the normal forward path clear every cursor and reattach a
			// bounded newest page before this operation can mix files.
			this.started = false;
			this.poll();
			return true;
		}

		const end = this.headOffset;
		const start = Math.max(0, end - BACKWARD_PAGE_BYTES);
		const length = end - start;
		if (length <= 0) {
			this.headOffset = 0;
			this.truncatedHead = false;
			this.backwardCarry = Buffer.alloc(0);
			this.backwardSkipping = false;
			this.refreshHeadAnchor();
			return true;
		}

		let fd: number;
		try {
			fd = fs.openSync(this.filePath, "r");
		} catch {
			return this.markMissing();
		}
		let page: Buffer;
		try {
			const buffer = Buffer.alloc(length);
			const read = fs.readSync(fd, buffer, 0, buffer.length, start);
			this.lastBackwardReadBytesValue = read;
			// A short backward read does not reach the current seam. Leave all
			// state untouched and retry on the next user request.
			if (read !== buffer.length) return false;
			page = buffer;
		} catch {
			return false;
		} finally {
			fs.closeSync(fd);
		}
		let after: SessionFileState;
		try {
			after = sessionFileState(this.filePath);
		} catch {
			this.markMissing();
			return true;
		}
		if (
			after.identity !== this.identity ||
			after.size < this.offset ||
			after.size < this.headOffset ||
			(after.size === stat.size && after.changeToken !== stat.changeToken) ||
			!this.anchorHolds() ||
			!this.headAnchorHolds()
		) {
			this.started = false;
			this.poll();
			return true;
		}
		this.historyLoaded = true;

		const firstNewline = page.indexOf(0x0a);
		const older: Array<{ record: SessionRecord; offset: number; size: number }> = [];
		const prepend = (data: Buffer, dataStart: number): void => {
			visitCompleteLines(data, dataStart, (line, lineStart) => {
				const record = messageRecord(line);
				if (record) older.push({ record, offset: lineStart, size: line.length + 1 });
			});
		};

		if (this.backwardSkipping) {
			// The previous line exceeded the decode ceiling. This page is only
			// searched for the newline before it; none of its bytes are retained.
			if (firstNewline === -1) {
				this.headOffset = start;
				this.truncatedHead = this.headOffset > 0;
				if (!this.truncatedHead) this.backwardSkipping = false;
				this.refreshHeadAnchor();
				return true;
			}
			this.backwardSkipping = false;
			this.backwardCarry = Buffer.alloc(0);
			// The last newline is the oversized line's beginning. Earlier
			// complete records remain before this cursor for the next page.
			this.headOffset = start + page.lastIndexOf(0x0a) + 1;
			this.truncatedHead = this.headOffset > 0;
			this.refreshHeadAnchor();
			return true;
		}

		if (this.backwardCarry.length === 0) {
			if (start === 0) {
				if (firstNewline !== -1) prepend(page, 0);
				this.headOffset = 0;
				this.truncatedHead = false;
			} else if (firstNewline === -1 || firstNewline === page.length - 1) {
				if (page.length > MAX_JSONL_LINE_BYTES) {
					this.backwardSkipping = true;
					this.headOffset = start;
					this.truncatedHead = true;
				} else {
					this.backwardCarry = Buffer.from(page);
					this.headOffset = start;
					this.truncatedHead = true;
				}
				this.refreshHeadAnchor();
				return true;
			} else {
				prepend(page.subarray(firstNewline + 1), start + firstNewline + 1);
				this.headOffset = start + firstNewline + 1;
				this.truncatedHead = true;
			}
		} else if (firstNewline === -1) {
			if (page.length + this.backwardCarry.length > MAX_JSONL_LINE_BYTES) {
				this.backwardCarry = Buffer.alloc(0);
				this.backwardSkipping = true;
				this.headOffset = start;
				this.truncatedHead = true;
			} else {
				this.backwardCarry = Buffer.concat([page, this.backwardCarry]);
				this.headOffset = start;
				this.truncatedHead = true;
			}
			this.refreshHeadAnchor();
			return true;
		} else {
			const lastNewline = page.lastIndexOf(0x0a);
			// Complete lines before the carried crossing line are independent of
			// that line's size and must not disappear when the crossing is skipped.
			if (lastNewline > firstNewline) {
				prepend(page.subarray(firstNewline + 1, lastNewline + 1), start + firstNewline + 1);
			}
			const crossing = page.subarray(lastNewline + 1);
			if (crossing.length + this.backwardCarry.length <= MAX_JSONL_LINE_BYTES) {
				const data = crossing.length > 0 ? Buffer.concat([crossing, this.backwardCarry]) : this.backwardCarry;
				prepend(data, start + lastNewline + 1);
			}
			// Otherwise the boundary is known: skip the oversized crossing line
			// without first allocating the over-ceiling join being rejected.
			this.backwardCarry = Buffer.alloc(0);
			this.headOffset = start + firstNewline + 1;
			this.truncatedHead = true;
		}

		if (older.length > BACKWARD_PAGE_RECORDS) {
			older.splice(0, older.length - BACKWARD_PAGE_RECORDS);
			// End the next read at the first retained record. Tiny-line pages may
			// be reread, but no record disappears behind the residency ceiling.
			this.headOffset = older[0]!.offset;
			this.truncatedHead = true;
		}
		if (older.length > 0) {
			this.records.unshift(...older.map(entry => entry.record));
			this.recordOffsets.unshift(...older.map(entry => entry.offset));
			this.recordSizes.unshift(...older.map(entry => entry.size));
			this.residentBytes += older.reduce((sum, entry) => sum + entry.size, 0);
			// The earliest result in the prepended slice is the effective one.
			// Set each id once so generation changes only for final map changes.
			const earliest = new Map<string, SessionRecord>();
			for (const entry of older) {
				const message = entry.record.message;
				if (message?.role === "toolResult" && typeof message.toolCallId === "string" && !earliest.has(message.toolCallId)) {
					earliest.set(message.toolCallId, entry.record);
				}
			}
			for (const record of earliest.values()) this.rememberResult(record, true);
		}
		this.enforceResidentBound();
		this.refreshHeadAnchor();
		return true;
	}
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
	/** Lines up from the newest; 0 is the live tail. */
	scroll: number;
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
	/** Deterministic harness/accounting signal for viewport work. */
	recordsVisited: number;
	/** Applied line offset within this bounded top-anchored record chunk. */
	oldestScroll?: number;
	oldestMaxScroll?: number;
	oldestRecordStart?: number;
	/** Next bounded record chunk when zero-line or rendered rows exhaust this one. */
	nextRecordStart?: number;
	/** The top-anchored walk reached the newest retained row. */
	atNewest?: boolean;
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
	resultGeneration: number;
	lines: string[];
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

type ResultsById = ReadonlyMap<string, NonNullable<SessionRecord["message"]>>;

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
	const message = record.message;
	if (!message) return [];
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
		if (result && Array.isArray(result.content)) component.updateResult(result as never);
		component.setExpanded(expanded);
		lines.push(...capToolLines(component.render(width), expanded, width, options.dim));
	}
	return lines;
}

/** One record's rendered lines, cached against everything that shapes them.
 * Every render is behind a catch: these are foreign components reading a file
 * another process writes, and an exception here reaches pi's uncaught handler,
 * which exits the user's session outright. */
function groupLines(record: SessionRecord, resultsByCallId: ResultsById, resultGeneration: number, width: number, options: ChatRenderOptions): string[] {
	const expanded = options.expandedFor ? options.expandedFor(record) : options.expandedTools;
	// `cwd` is baked into what the components draw (file links, relativised
	// paths), so it belongs in the key even though every selection currently
	// builds fresh records and cannot collide.
	const pending = unresolvedCalls(record, resultsByCallId);
	const cached = pending ? undefined : groupCache.get(record);
	if (cached && cached.width === width && cached.expanded === expanded && cached.cwd === options.cwd && cached.resultGeneration === resultGeneration) return cached.lines;
	let lines: string[];
	try {
		lines = renderRecord(record, resultsByCallId, width, options, expanded);
	} catch (error) {
		lines = [options.dim(`⚠ unreadable record: ${error instanceof Error ? error.message : String(error)}`)];
	}
	if (!pending) groupCache.set(record, { width, expanded, cwd: options.cwd, resultGeneration, lines });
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
	const resultsByCallId = tail.resultMap;
	const resultGeneration = tail.resultGeneration;

	const wanted = Math.max(1, options.viewHeight + Math.max(0, options.scroll));
	const walked: Array<{ record: SessionRecord; lines: string[] }> = [];
	let linesKnown = 0;
	let index = tail.records.length - 1;
	for (; index >= 0 && linesKnown < wanted; index--) {
		const record = tail.records[index]!;
		const lines = groupLines(record, resultsByCallId, resultGeneration, width, options);
		walked.push({ record, lines });
		linesKnown += lines.length;
	}
	const atOldest = index < 0;

	const all: string[] = [];
	const spans: Array<{ record: SessionRecord; start: number; end: number }> = [];
	for (let group = walked.length - 1; group >= 0; group--) {
		const { record, lines } = walked[group]!;
		spans.push({ record, start: all.length, end: all.length + lines.length });
		all.push(...lines);
	}
	if (atOldest) {
		while (all.length > 0 && !(all.at(-1) ?? "").trim()) all.pop();
		if (tail.truncatedHead) {
			all.unshift(options.dim("↑ earlier conversation omitted"));
			for (const span of spans) {
				span.start += 1;
				span.end += 1;
			}
		}
	}

	const scroll = Math.min(Math.max(0, options.scroll), Math.max(0, all.length - options.viewHeight));
	const end = all.length - scroll;
	const windowStart = Math.max(0, end - options.viewHeight);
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
	const window = all.slice(windowStart, end);
	// Pi's renderer throws on any row wider than the terminal, and these rows
	// come from components that were not told our width is a panel column.
	return { lines: window.map(line => truncateToWidth(line, width)), linesKnown: all.length, atOldest, groups, recordsVisited: walked.length };
}

/** Lines from the live tail up to and including `recordIndex`'s group — the
 * quantity a search jump turns into a scroll offset. Walks (cached) renders
 * down to the target, so a deep first jump costs what paging there would;
 * afterwards the cache answers. Returns undefined for an unknown index. */
export function bottomOffsetOfRecord(tail: SessionTail, recordIndex: number, width: number, options: ChatRenderOptions): number | undefined {
	if (recordIndex < 0 || recordIndex >= tail.records.length) return undefined;
	const resultsByCallId = tail.resultMap;
	let below = 0;
	for (let index = tail.records.length - 1; index >= recordIndex; index--) {
		below += groupLines(tail.records[index]!, resultsByCallId, tail.resultGeneration, width, options).length;
	}
	return below;
}

/** Render from the oldest loaded record without walking the resident tail.
 * Paging frames use this top anchor: one bounded read is followed by one
 * viewport-sized oldest-first walk, never a synthetic bottom offset. */
export function buildOldestChatWindow(tail: SessionTail, width: number, options: ChatRenderOptions, recordStart = 0): ChatWindow {
	const resultsByCallId = tail.resultMap;
	const walked: Array<{ record: SessionRecord; lines: string[] }> = [];
	let linesKnown = 0;
	const oldestRecordStart = Math.min(Math.max(0, recordStart), tail.records.length);
	let index = oldestRecordStart;
	const requestedScroll = Math.max(0, options.scroll);
	const wanted = Math.max(1, options.viewHeight + requestedScroll);
	// Malformed/standalone result records render no rows. Cap their scan too,
	// otherwise a viewport of zero-line records restores the whole-history walk.
	// The persistent recordStart advances through such chunks on later motions;
	// requested line offsets never enlarge one frame's record budget.
	const recordBudget = Math.max(64, options.viewHeight * 4);
	const recordEnd = Math.min(tail.records.length, oldestRecordStart + recordBudget);
	while (index < recordEnd && linesKnown < wanted) {
		const record = tail.records[index]!;
		const lines = groupLines(record, resultsByCallId, tail.resultGeneration, width, options);
		walked.push({ record, lines });
		linesKnown += lines.length;
		index++;
	}

	const all: string[] = [];
	const spans: Array<{ record: SessionRecord; start: number; end: number }> = [];
	for (const { record, lines } of walked) {
		spans.push({ record, start: all.length, end: all.length + lines.length });
		all.push(...lines);
	}
	const budgetExhausted = index >= recordEnd && index < tail.records.length;
	if (budgetExhausted && linesKnown < wanted) all.push(options.dim("… non-rendering records · scroll down for next chunk"));
	const fullyWalked = index >= tail.records.length;
	const atOldest = oldestRecordStart === 0 && !tail.truncatedHead && fullyWalked;
	if (atOldest) while (all.length > 0 && !(all.at(-1) ?? "").trim()) all.pop();

	const maxScroll = fullyWalked || budgetExhausted ? Math.max(0, all.length - options.viewHeight) : requestedScroll;
	const oldestScroll = Math.min(requestedScroll, maxScroll);
	const end = Math.min(oldestScroll + options.viewHeight, all.length);
	const groups: ChatGroupSpan[] = [];
	for (const span of spans) {
		if (span.start >= end || span.end <= oldestScroll) continue;
		groups.push({
			record: span.record,
			hasTools: hasToolCalls(span.record),
			start: Math.max(0, span.start - oldestScroll),
			end: Math.min(options.viewHeight, span.end - oldestScroll),
		});
	}
	return {
		lines: all.slice(oldestScroll, end).map(line => truncateToWidth(line, width)),
		linesKnown: all.length,
		atOldest,
		groups,
		recordsVisited: walked.length,
		oldestScroll,
		oldestMaxScroll: maxScroll,
		oldestRecordStart,
		...(budgetExhausted ? { nextRecordStart: index } : {}),
		atNewest: fullyWalked && oldestScroll >= maxScroll,
	};
}
