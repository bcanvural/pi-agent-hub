# Upstream feature request for nicobailon/pi-subagents

> Status: **filed 2026-08-20** as
> [nicobailon/pi-subagents#1285](https://github.com/nicobailon/pi-subagents/issues/1285).
> All file/line references are against pi-subagents **0.46.0** (the installed
> version this was read from); pi-core behavior verified on **0.84.1 and
> 0.84.2**. Related prior issue: #1019 (transcript feed drops `details`).
> This file is the local record; the issue is the live copy.

---

**Title:** Broadcast child session events (including streaming deltas) on the RPC bridge

## Motivation

`pi-agent-hub` consumes your `subagents:rpc:v1:*` bridge as a remote viewer
and controller for the fleet: it tails each child's pi session file and
renders the conversation through pi's own message components. That works —
but the session file only ever contains **completed records**, so a watcher
sees an assistant turn as one whole message when it finishes, never as it
streams. The cadence is turn-sized pops separated by generation-length
silences, which is the single biggest fidelity gap between watching a child
through the hub and sitting in its session.

The data to close that gap already flows through your extension today — it
is parsed and then discarded.

## What the source already does (0.46.0)

1. Children are spawned as `pi --mode json -p`
   (`src/runs/foreground/execution.ts:313`).
2. pi's JSON stdout protocol forwards **every** session event as one JSONL
   line — including `message_start`, `message_update` (carrying
   `assistantMessageEvent`: `text_delta` / `thinking_delta` /
   `toolcall_delta`), `message_end`, `tool_execution_start|update|end` —
   with cumulative message snapshots stripped from the wire
   (`pi/modes/json-event.ts`) and stdout backpressure handled
   (`pi/modes/print-mode.js`).
3. The parent parses **every** line (`execution.ts:834-844`,
   `processLine`)…
4. …and forwards only `message_end`, `tool_result_end`,
   `tool_execution_start`, `tool_execution_end` to the transcript feed
   (`src/shared/child-transcript.ts:221-247`). The `message_update` deltas
   are dropped on the floor.
5. A verbatim tee of the raw child stdout exists —
   `createJsonlWriter(shared.jsonlPath, proc.stdout)` at `execution.ts:473`,
   writing `<artifactsDir>/<runId>_<agent>_<index>.jsonl` — but it is gated
   on an `artifactsDir` that real async runs do not get by default (the same
   gating that leaves `transcriptPath` null on real runs).

So this is not a request to build a streaming pipeline. The pipeline exists;
the ask is to let bus consumers subscribe to what `processLine` already
holds in its hands.

## Proposal

Rebroadcast parsed child events on `pi.events`, subscription-gated so the
bus stays quiet when nobody is watching:

- **New RPC methods** (protocol v1 additions):
  - `streamSubscribe { id | runId | dir, types?: string[], ttlMs?: number }`
    → `{ subscriptionId, event: "subagent:child-event" }`
  - `streamUnsubscribe { subscriptionId }`
  - Subscriptions expire after `ttlMs` (default e.g. 60s) unless renewed, so
    a crashed consumer cannot leave the firehose running.
- **Broadcast envelope**, emitted only while ≥1 live subscription matches
  the run:

  ```json
  {
    "version": 1,
    "subscriptionId": "…",
    "runId": "…",
    "agent": "…",
    "childIndex": 0,
    "seq": 42,
    "event": { "type": "message_update", "assistantMessageEvent": { "type": "text_delta", "…": "…" } }
  }
  ```

  `event` is the already-parsed `JsonAgentSessionEvent`, passed through
  unmodified; `types` filters at the source (a viewer typically wants
  `message_start`, `message_update`, `message_end`,
  `tool_execution_start|update|end`). `seq` is per-subscription and
  monotonic so consumers can detect gaps and fall back to the session file,
  which remains the authoritative record.
- **Capability manifest entry** in the `ready` broadcast (e.g.
  `childEventStream: { version: 1 }`) so consumers gate on it the same way
  as every other affordance and degrade cleanly on older versions.

## Scope and non-goals

- **Attached (parent-hosted) runs only** for v1 — the emitter lives where
  `processLine` runs, which shares the event bus with subscribers in the
  same pi session. That is also the common case: runs you spawned from the
  session you are watching.
- Detached runners (`subagent-runner.ts`) are a separate process with no bus
  access; relaying their deltas (file tail or socket) is explicitly a
  follow-up, not this request.
- Foreign-session runs are already unreachable for control and stay
  record-cadence; no change.
- Not asking for persistence: deltas are ephemeral by design. (Though if you
  would rather wire `artifactsDir` for async runs so the existing
  `execution.ts:473` raw tee lights up, that is an acceptable
  alternative — pull instead of push — at the cost of unbounded delta files
  on disk.)

## Cost to users who never subscribe

Runtime: effectively zero. The hot path adds one branch per parsed stdout
line (`if (noLiveSubscription) skip` — `processLine` already JSON-parses
every line today), an empty subscriptions map, two dormant RPC methods, and
one manifest key. No disk writes (unlike the `artifactsDir` tee
alternative), no emissions, no new timers when the map is empty. TTL expiry
can piggyback on the subscribe/emit path itself, needing no idle timer.

Maintenance: not zero, but bounded. The envelope
(`runId`/`agent`/`childIndex`/`seq` + subscription lifecycle) becomes a
versioned contract you own; the `event` payload does **not** — it is
declared pass-through of pi's `--mode json` protocol, which pi already
publishes as a stable interface, so this adds no schema ownership beyond
the envelope. Trust surface is unchanged: bus consumers are co-resident
extensions running as the same user, who can already read the child's
session file from disk and already hold `steer`/`stop` through this bridge.

Under active subscriptions the cost lands on the subscriber's session:
per-line `emit` at model-chunk frequency. If that is a concern, the emitter
may coalesce `message_update` events per flush tick (e.g. ≤ every 50ms,
latest-wins per message) — the consumer renders a ghost turn, so
intermediate deltas are droppable by design; `seq` still marks the gaps.

## What the consumer will do with it

The hub renders the in-flight assistant turn from deltas between the last
`message_end` and the next, then discards the ghost when the authoritative
record lands in the session file. Absent the capability, nothing changes:
the current record-cadence tailing is the fallback, not a failure mode.
