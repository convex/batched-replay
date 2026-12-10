/// <reference types="vite/client" />
/*
 * This oracle owns batched-replay's end-to-end promise that what a sender
 * pushes comes back out of every player once each, in the order it was
 * pushed, checked on what `onSample` fires in the live `Player`, a
 * `fromStart` replay and `HistoryPlayer`, and on what `append` and `history`
 * return. It owns `src/client/sender.ts`, `src/client/player.ts`,
 * `src/client/history.ts` and `src/component/batches.ts`.
 *
 * ```ts
 * sender.push(v0); sender.push(v1)  // later, through any network delays and outages
 *   // → every player's onSample gives v0 before v1, for the same stream
 *   // → append accepts every batch the Sender builds
 * player.loadHistory(history)       // → every stored batch's samples, once each
 * player.ingest(stream, latest)     // late, skipped or doubled updates
 *   // → every batch from the first one played to the newest seen, once each, never ahead of the playhead
 * history(after: next) page by page // → every stored batch in the room, once each
 * ```
 *
 * Why can one slow upload put a stream out of order? The server places each
 * batch by when it arrived. The batch collected while the slow one was stuck
 * arrives soon after it but is longer, so placing it by arrival alone puts
 * it before the slow one, and the room history (sorted by start) lists it
 * first. `append` must place it after, and catch the stream up by playing it
 * faster, not earlier.
 *
 * Three parts carry the promises. The push order is the order the Sender
 * took values in; each value is its push index, so order is a comparison of
 * numbers. The stored batches are what `append` committed, read straight
 * from the component's table in seq order. The readers are the three
 * players and the history pager, each fed the way the hooks feed them.
 *
 * For every history of one or two senders (flush 50 or 250 ms, thinning on
 * or off), upload delays with spikes up to 2.5 s, an outage of up to 45 s,
 * and a live viewer whose updates come late, are skipped or come twice: each
 * stream's values reach onSample in push order in all three players
 * (README.md:215 "fires for every sample, in order"; player.ts and
 * history.ts "in time order"); a fromStart replay and a HistoryPlayer
 * timelapse each play every stored batch's samples exactly once (README.md:225
 * "Replay the whole stored history ... nothing twice"); when the Sender drops
 * nothing on purpose, every pushed value is stored exactly once, in push
 * order (README.md "A failed send keeps its samples and retries"); the live player plays every batch from the first one it
 * played to the newest one it was given exactly once (DESIGN.md "Gaps are
 * filled by seq"); `append` accepts every batch the Sender sends
 * (sender.ts:19 "a long outage can't build a batch it would reject"); paging
 * `history` with its `next` cursor returns every stored batch exactly once
 * (DESIGN.md "Must not skip batches that share a start"); and the live
 * player never fires a sample later than its playhead (DESIGN.md "fired once
 * per sample as the playhead passes it").
 *
 * The driver runs the real component in convex-test on fake time, in 16 ms
 * frames. Each send waits its upload delay, calls `append`, then waits a
 * reply delay; a send that starts during the outage fails without reaching
 * the server. After each commit the driver takes `latest` (count 1, as
 * usePlayback does) and hands it to the live player later, never, or twice,
 * so updates can arrive out of order. Gap fill calls the stream's `history`
 * the way usePlayback does. The laws are relations between the stored
 * batches and what each reader returned, so the model only names the
 * streams and their push counts.
 *
 * Limits: one room, no clears, no snapshots and no reconnects. The live
 * player's gap wait (2 s) is never exceeded, so the oracle does not judge
 * which batches it may skip after a long gap. Values the Sender drops on
 * purpose (thinned by sampleMs, over a minute old, or past its 2,000 cap)
 * are not judged: the nothing-lost law skips those histories, and the other
 * laws compare readers with what was stored.
 */

import fc from "fast-check";
import { vi } from "vitest";
import {
  oracleProperty,
  pass,
  violation,
  type Observation,
  type Verdict,
} from "@tanstack/oracles";
import { api } from "./component/_generated/api.js";
import { initConvexTest } from "./component/setup.test.js";
import { Sender } from "./client/sender.js";
import { Player, type PlayerBatch } from "./client/player.js";
import { HistoryPlayer } from "./client/history.js";

// ── Histories ──────────────────────────────────────────────────────────────

type StreamPlan = { intervalMs: number; count: number; startAt: number };
type Delivery = { mode: "now" | "skip" | "twice"; delayMs: number };
type History = {
  flushMs: number;
  sampleMs: number;
  streams: StreamPlan[];
  // Upload delay of each send, by send number, cycled.
  ups: number[];
  downMs: number;
  outage: { from: number; ms: number } | null;
  // What happens to the live update after each commit, cycled.
  deliveries: Delivery[];
  fetchDelayMs: number;
  pageLimit: number;
};

// Most histories are short; a few are long enough for an outage to fill the
// Sender's 2,000-sample buffer.
const countArb = fc.oneof(
  { weight: 19, arbitrary: fc.integer({ min: 1, max: 250 }) },
  { weight: 1, arbitrary: fc.integer({ min: 3000, max: 6000 }) },
);
const streamArb = fc.record({
  intervalMs: fc.constantFrom(8, 16, 40),
  count: countArb,
  startAt: fc.integer({ min: 0, max: 300 }),
});
// Mostly ordinary uploads, sometimes a spike past the server's 1 s clamp.
const upArb = fc.oneof(
  { weight: 9, arbitrary: fc.integer({ min: 0, max: 200 }) },
  { weight: 1, arbitrary: fc.integer({ min: 1000, max: 2500 }) },
);
const historyArb: fc.Arbitrary<History> = fc.record({
  flushMs: fc.constantFrom(50, 250),
  sampleMs: fc.constantFrom(0, 16),
  streams: fc.array(streamArb, { minLength: 1, maxLength: 2 }),
  ups: fc.array(upArb, { minLength: 1, maxLength: 12 }),
  downMs: fc.integer({ min: 0, max: 300 }),
  outage: fc.option(
    fc.record({
      from: fc.integer({ min: 0, max: 3000 }),
      ms: fc.integer({ min: 100, max: 45_000 }),
    }),
    { nil: null },
  ),
  deliveries: fc.array(
    fc.record({
      mode: fc.constantFrom("now" as const, "skip" as const, "twice" as const),
      delayMs: fc.integer({ min: 0, max: 800 }),
    }),
    { minLength: 1, maxLength: 8 },
  ),
  fetchDelayMs: fc.integer({ min: 0, max: 1500 }),
  pageLimit: fc.integer({ min: 1, max: 5 }),
});

const steady = (over: Partial<History> = {}): History => ({
  flushMs: 250,
  sampleMs: 0,
  streams: [{ intervalMs: 16, count: 120, startAt: 0 }],
  ups: [60],
  downMs: 50,
  outage: null,
  deliveries: [{ mode: "now", delayMs: 80 }],
  fetchDelayMs: 100,
  pageLimit: 5,
  ...over,
});

// ── Model ──────────────────────────────────────────────────────────────────

const streamKey = (i: number) => `s${i}`;
type Expected = { streams: { key: string; pushed: number }[] };

// The push order needs no computing: stream i's values are 0..count-1, in
// that order. Everything else is a relation between stored and played.
function model(h: History): Expected {
  return {
    streams: h.streams.map((s, i) => ({ key: streamKey(i), pushed: s.count })),
  };
}

// ── Driver ─────────────────────────────────────────────────────────────────

const ROOM = "r";
const T0 = 1_000_000;
const FRAME_MS = 16;
const SETTLE_MS = 15_000; // backoff (≤ 5 s) and retries after the outage
const DRAIN_MS = 6_000; // playback delay (≤ 2 s) plus a gap wait (2 s)

type Played = { stream: string; v: number };
type LivePlayed = Played & { time: number; playhead: number | null };
type Ingest = { stream: string; seqs: number[]; fill?: boolean };
type SendRecord = {
  stream: string;
  size: number;
  upMs: number;
  verdict: string;
};
type Stored = {
  stream: string;
  seq: number;
  start: number;
  end: number;
  id: string;
  values: number[];
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// convex-test loads the component's modules on first use, on the real clock.
// Doing that once before any fake time keeps the first history the same as
// every later run of it.
let warmed: Promise<void> | undefined;
function warmUp() {
  warmed ??= (async () => {
    const t = initConvexTest();
    await t.mutation(api.batches.append, {
      room: ROOM,
      stream: "warm",
      samples: [{ t: 0, v: 0 }],
      duration: 0,
    });
    await t.query(api.batches.latest, { room: ROOM, stream: "warm" });
    await t.query(api.batches.history, { room: ROOM, limit: 1 });
    await t.run(async (ctx) => ctx.db.query("batches").collect());
  })();
  return warmed;
}

async function drive(h: History, observe: (c: string, v: unknown) => void) {
  await warmUp();
  vi.useFakeTimers({ now: T0 });
  try {
    const t = initConvexTest();
    const sends: SendRecord[] = [];
    const ingests: Ingest[] = [];
    const live: LivePlayed[] = [];
    let sendNo = 0;
    let commits = 0;
    let fetches = 0;
    let pending = 0;

    const player: Player<number> = new Player<number>({
      now: () => Date.now(),
      onSample: (stream, v, time) =>
        live.push({ stream, v, time, playhead: player.playhead() ?? null }),
      fetchAfter: async (stream, seq) => {
        fetches++;
        await sleep(h.fetchDelayMs);
        const page = await t.query(api.batches.history, {
          room: ROOM,
          stream,
          after: { seq, start: 0, creationTime: 0 },
          limit: 50,
        });
        // A gap fill hands the player batches too, often newer than any
        // live update so far.
        ingests.push({
          stream,
          seqs: page.batches.map((b) => b.seq),
          fill: true,
        });
        return page.batches as PlayerBatch<number>[];
      },
    });
    // The viewer is watching before anyone sends, so every update is live.
    h.streams.forEach((_, i) => player.ingest(streamKey(i), []));
    const ticker = setInterval(() => player.tick(), FRAME_MS);

    const outageFrom = h.outage ? T0 + h.outage.from : Infinity;
    const outageTo = h.outage ? outageFrom + h.outage.ms : -Infinity;
    const senders = h.streams.map((_, i) => {
      const stream = streamKey(i);
      return new Sender<number>({
        flushMs: h.flushMs,
        sampleMs: h.sampleMs,
        now: () => Date.now(),
        onError: () => {},
        send: async (batch) => {
          pending++;
          const upMs = h.ups[sendNo++ % h.ups.length];
          const record: SendRecord = {
            stream,
            size: batch.samples.length,
            upMs,
            verdict: "ok",
          };
          sends.push(record);
          try {
            const startedAt = Date.now();
            await sleep(upMs);
            if (startedAt >= outageFrom && startedAt < outageTo) {
              record.verdict = "offline";
              throw new Error("offline");
            }
            try {
              await t.mutation(api.batches.append, {
                room: ROOM,
                stream,
                ...batch,
              });
            } catch (error) {
              record.verdict = `rejected: ${(error as Error).message}`;
              throw error;
            }
            const snap = (await t.query(api.batches.latest, {
              room: ROOM,
              stream,
            })) as PlayerBatch<number>[];
            const d = h.deliveries[commits++ % h.deliveries.length];
            const deliver = () => {
              ingests.push({ stream, seqs: snap.map((b) => b.seq) });
              player.ingest(stream, snap);
            };
            if (d.mode !== "skip") setTimeout(deliver, d.delayMs);
            if (d.mode === "twice") setTimeout(deliver, d.delayMs + 50);
            await sleep(h.downMs);
          } finally {
            pending--;
          }
        },
      });
    });
    h.streams.forEach((s, i) => {
      for (let k = 0; k < s.count; k++) {
        setTimeout(() => senders[i].push(k), s.startAt + k * s.intervalMs);
      }
    });

    const lastPush = Math.max(
      ...h.streams.map((s) => s.startAt + s.count * s.intervalMs),
    );
    const end =
      Math.max(lastPush, h.outage ? h.outage.from + h.outage.ms : 0) +
      SETTLE_MS +
      DRAIN_MS;
    for (let at = 0; at < end; at += FRAME_MS)
      await vi.advanceTimersByTimeAsync(FRAME_MS);
    clearInterval(ticker);
    senders.forEach((s) => s.dispose());
    if (pending > 0)
      throw new Error(
        `driver bound: ${pending} send(s) still pending after ${end} ms`,
      );

    const stored: Stored[] = (
      await t.run(async (ctx) => ctx.db.query("batches").collect())
    )
      .map((b) => ({
        stream: b.stream,
        seq: b.seq,
        start: b.start,
        end: b.end,
        id: b._id as string,
        values: b.samples.map((s) => s.v as number),
      }))
      .sort((a, b) =>
        a.stream < b.stream ? -1 : a.stream > b.stream ? 1 : a.seq - b.seq,
      );

    // The history pager, page by page with its own cursor.
    type Cursor = { start: number; creationTime: number; seq: number };
    const load = (after: Cursor | undefined) =>
      t.query(api.batches.history, { room: ROOM, after, limit: h.pageLimit });
    const paged: string[] = [];
    for (let after: Cursor | undefined, guard = 0; ; guard++) {
      if (guard === 10_000)
        throw new Error("driver bound: history paging did not end");
      const page = await load(after);
      paged.push(...page.batches.map((b) => b._id as string));
      if (page.next === null) break;
      after = page.next;
    }

    // "History, then live" replay, as usePlayback({ fromStart }) runs it.
    const fromStart: Played[] = [];
    const replay = new Player<number>({
      fromStart: true,
      now: () => Date.now(),
      onSample: (stream, v) => fromStart.push({ stream, v }),
    });
    await replay.loadHistory(async (after: Cursor | undefined) => {
      const page = await load(after);
      return {
        batches: page.batches as (PlayerBatch<number> & { stream: string })[],
        next: page.next,
      };
    });

    // useHistory at speed Infinity: everything as fast as it loads.
    const timelapse: Played[] = [];
    const hp = new HistoryPlayer<number, Cursor>({
      load: async (after) => {
        const page = await load(after);
        return {
          batches: page.batches as {
            stream: string;
            start: number;
            samples: { t: number; v: number }[];
          }[],
          next: page.next,
        };
      },
      speed: Infinity,
      now: () => Date.now(),
      onSample: (stream, v) => timelapse.push({ stream, v }),
    });
    hp.play();
    for (let guard = 0; !hp.isFinished() && guard < 2_000; guard++) {
      await vi.advanceTimersByTimeAsync(FRAME_MS);
      hp.tick();
    }
    if (!hp.isFinished())
      throw new Error("driver bound: HistoryPlayer did not finish");

    observe("sends", sends);
    observe("stored", stored);
    observe("ingests", ingests);
    observe("fetches", fetches);
    observe("live", live);
    observe("fromStart", fromStart);
    observe("timelapse", timelapse);
    observe("paged", paged);
  } finally {
    vi.useRealTimers();
  }
}

const read = <T>(trace: ReadonlyArray<Observation>, c: string) =>
  trace.find((o) => o.checkpoint === c)?.value as T;

const valuesOf = (played: Played[], stream: string) =>
  played.filter((p) => p.stream === stream).map((p) => p.v);

// Equal as multisets: same values, each the same number of times.
function sameOnce(got: number[], want: number[]): string | null {
  const a = [...got].sort((x, y) => x - y);
  const b = [...want].sort((x, y) => x - y);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) {
      const missing = b.filter((x) => !got.includes(x));
      const extra = got.filter(
        (x, j) => got.indexOf(x) !== j || !want.includes(x),
      );
      return `missing [${missing.slice(0, 20).join(",")}] extra [${extra.slice(0, 20).join(",")}] (${got.length} played, ${want.length} owed)`;
    }
  }
  return null;
}

// ── Reach ──────────────────────────────────────────────────────────────────

// Nothing thinned and the buffer never full: the Sender should drop nothing.
// (A full buffer always shows as a 2,000-sample send.)
function keepsEverything(h: History, sends: SendRecord[]) {
  return h.sampleMs === 0 && !sends.some((s) => s.size >= 2000);
}

function reached(h: History, trace: ReadonlyArray<Observation>): string[] {
  const r: string[] = [];
  const stored = read<Stored[]>(trace, "stored") ?? [];
  const sends = read<SendRecord[]>(trace, "sends") ?? [];
  // A batch stuck in upload for over a second, then another one from the
  // same stream: the next batch was collected while the first was stuck.
  sends.forEach((s, i) => {
    if (
      s.verdict === "ok" &&
      s.upMs >= 1000 &&
      sends
        .slice(i + 1)
        .some((n) => n.stream === s.stream && n.verdict === "ok")
    )
      r.push("slow-upload-spike");
  });
  if (sends.some((s) => s.size >= 2000)) r.push("full-buffer-send");
  if (keepsEverything(h, sends)) r.push("keeps-everything");
  if (sends.some((s) => s.verdict === "offline")) r.push("retry-after-outage");
  if ((read<number>(trace, "fetches") ?? 0) > 0) r.push("gap-filled");
  const ingests = read<Ingest[]>(trace, "ingests") ?? [];
  const seen = new Set<string>();
  for (const g of ingests.filter((g) => !g.fill)) {
    const k = `${g.stream}:${g.seqs.join(",")}`;
    if (seen.has(k)) r.push("duplicate-update");
    seen.add(k);
  }
  const starts = new Set<number>();
  for (const s of stored) {
    if (starts.has(s.start)) r.push("shared-start");
    starts.add(s.start);
  }
  if (stored.length > h.pageLimit) r.push("several-pages");
  return r;
}

// ── Constructed histories ──────────────────────────────────────────────────

const SPIKE = {
  name: "one 1.5 s upload spike",
  enters: ["slow-upload-spike"],
  // Pushing goes on for 10 s, well past the spike, so several batches follow
  // the squeezed one while the stream catches up.
  build: (): History =>
    steady({
      streams: [{ intervalMs: 40, count: 250, startAt: 0 }],
      ups: [60, 60, 60, 60, 60, 1500, 60, 60, 60, 60, 60, 60],
    }),
};
const OUTAGE = {
  name: "40 s offline at 120 Hz with thinning",
  enters: ["full-buffer-send", "retry-after-outage"],
  build: (): History =>
    steady({
      sampleMs: 16,
      streams: [{ intervalMs: 8, count: 5500, startAt: 0 }],
      outage: { from: 0, ms: 40_000 },
    }),
};
const ROUGH_UPDATES = {
  name: "skipped, late and doubled live updates",
  enters: ["gap-filled", "duplicate-update"],
  build: (): History =>
    steady({
      deliveries: [
        { mode: "now", delayMs: 40 },
        { mode: "skip", delayMs: 0 },
        { mode: "twice", delayMs: 300 },
        { mode: "now", delayMs: 0 },
      ],
      fetchDelayMs: 400,
    }),
};
const SHORT_OUTAGE = {
  name: "2 s offline",
  enters: ["retry-after-outage", "keeps-everything"],
  build: (): History => steady({ outage: { from: 500, ms: 2_000 } }),
};
const LOCKSTEP = {
  name: "two streams in lockstep, one batch a page",
  enters: ["shared-start", "several-pages"],
  build: (): History =>
    steady({
      streams: [
        { intervalMs: 16, count: 60, startAt: 0 },
        { intervalMs: 16, count: 60, startAt: 0 },
      ],
      pageLimit: 1,
    }),
};

const RUNS = 25;
const FIXED_SEEDS = [20261208];
const OWNS = [
  "src/client/sender.ts",
  "src/client/player.ts",
  "src/client/history.ts",
  "src/component/batches.ts",
] as const;
const generated = (wanted: string[], constructed: (typeof SPIKE)[]) => {
  const states = [
    ...new Set([...wanted, ...constructed.flatMap((c) => c.enters)]),
  ];
  return {
    arbitrary: historyArb,
    runs: RUNS,
    fixedSeeds: FIXED_SEEDS,
    states,
    constructed,
    measured: [
      "slow-upload-spike",
      "full-buffer-send",
      "retry-after-outage",
      "gap-filled",
      "duplicate-update",
      "shared-start",
      "several-pages",
      "keeps-everything",
    ].filter((s) => !states.includes(s)),
  };
};
const TIMEOUT = 600_000;

// ── L1: push order ─────────────────────────────────────────────────────────

const ORDER = "push order";

oracleProperty({
  id: "batched-replay.push-order",
  owns: OWNS,
  law: {
    statement:
      "For every history, each stream's values reach onSample in the order the Sender pushed them, in the live Player, a fromStart replay and HistoryPlayer.",
    authority:
      'README.md:215 ("onSample(stream, value, time) fires for every sample, in order"); src/client/player.ts:28 and src/client/history.ts:18 ("in time order"). Approved by Mike Cann (GitHub mikecann), 2026-12-08.',
    limits:
      "Order between different streams is not judged. Values the Sender drops on purpose are not judged.",
  },
  histories: generated(
    ["slow-upload-spike", "several-pages"],
    [SPIKE, LOCKSTEP],
  ),
  model,
  reached,
  driver: drive,
  check: (_h, trace, e): Verdict => {
    for (const reader of ["live", "fromStart", "timelapse"] as const) {
      const played = read<Played[]>(trace, reader);
      for (const { key } of e.streams) {
        const vs = valuesOf(played, key);
        const i = vs.findIndex((v, j) => j > 0 && v <= vs[j - 1]);
        if (i !== -1)
          return violation(
            `${reader} ${key}`,
            `value ${vs[i]} came after ${vs[i - 1]} (around: ${vs.slice(Math.max(0, i - 3), i + 3).join(",")})`,
            ORDER,
          );
      }
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects a live player that swaps two values",
      law: ORDER,
      history: { constructed: LOCKSTEP.name },
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "live") return o;
          const live = [...(o.value as LivePlayed[])];
          const [a, b] = live
            .flatMap((p, j) => (p.stream === "s0" ? [j] : []))
            .slice(0, 2);
          [live[a], live[b]] = [live[b], live[a]];
          return { ...o, value: live };
        }),
    },
  ],
  timeout: TIMEOUT,
});

// ── L2: a fromStart replay plays every stored batch once ───────────────────

const FULL = "full replay";

oracleProperty({
  id: "batched-replay.full-replay",
  owns: OWNS,
  law: {
    statement:
      "For every history, a fromStart replay (Player.loadHistory over the room's history) and a HistoryPlayer timelapse each play every stored batch's samples exactly once.",
    authority:
      'README.md:225 ("Replay the whole stored history through onSample first, instantly and in order, then carry on live with no gap and nothing twice"); src/client/history.ts ("Fired once per sample as the position passes it"). Approved by Mike Cann (GitHub mikecann), 2026-12-08; HistoryPlayer added 2026-12-09.',
    limits:
      "The replay runs once, after every send; history loading while live batches arrive is not varied.",
  },
  histories: generated(
    ["slow-upload-spike", "several-pages"],
    [SPIKE, LOCKSTEP],
  ),
  model,
  reached,
  driver: drive,
  check: (_h, trace, e): Verdict => {
    const stored = read<Stored[]>(trace, "stored");
    for (const reader of ["fromStart", "timelapse"] as const) {
      const played = read<Played[]>(trace, reader);
      for (const { key } of e.streams) {
        const want = stored
          .filter((s) => s.stream === key)
          .flatMap((s) => s.values);
        const diff = sameOnce(valuesOf(played, key), want);
        if (diff) return violation(`${reader} ${key}`, diff, FULL);
      }
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects a replay that misses one sample",
      law: FULL,
      history: { constructed: LOCKSTEP.name },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "fromStart"
            ? { ...o, value: (o.value as Played[]).slice(1) }
            : o,
        ),
    },
    {
      name: "rejects a timelapse that plays nothing",
      law: FULL,
      history: { constructed: LOCKSTEP.name },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "timelapse" ? { ...o, value: [] } : o,
        ),
    },
  ],
  timeout: TIMEOUT,
});

// ── L3: the live player loses and repeats nothing ──────────────────────────

const LIVE = "live, nothing lost";

oracleProperty({
  id: "batched-replay.live-complete",
  owns: OWNS,
  law: {
    statement:
      "For every history of late, skipped or doubled live updates (with gap fill answering within its 2 s wait), the live Player plays every stored batch from the first one it played to the newest one it was given exactly once.",
    authority:
      'DESIGN.md, fix round 2026-10-19 ("Gaps are filled by seq ... Dedupe is by seq"); README.md:217 ("Missed batches are fetched from history and played in order"). Approved by Mike Cann (GitHub mikecann), 2026-12-08.',
    limits:
      "Gap fill always answers within the 2 s wait, so skipping after a timed-out gap is not judged.",
  },
  histories: generated(["gap-filled", "duplicate-update"], [ROUGH_UPDATES]),
  model,
  reached,
  driver: drive,
  check: (_h, trace, e): Verdict => {
    const stored = read<Stored[]>(trace, "stored");
    const ingests = read<Ingest[]>(trace, "ingests");
    const played = read<LivePlayed[]>(trace, "live");
    for (const { key } of e.streams) {
      // Live updates and gap fills both hand the player batches; it starts
      // from the first live one.
      const given = ingests.filter(
        (g) => g.stream === key && g.seqs.length > 0,
      );
      const firstLive = given.find((g) => !g.fill);
      if (!firstLive) continue;
      const first = Math.min(...firstLive.seqs);
      const newest = Math.max(...given.flatMap((g) => g.seqs));
      const want = stored
        .filter((s) => s.stream === key && s.seq >= first && s.seq <= newest)
        .flatMap((s) => s.values);
      const diff = sameOnce(valuesOf(played, key), want);
      if (diff) return violation(`live ${key}`, diff, LIVE);
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects a live player that plays one sample twice",
      law: LIVE,
      history: { constructed: ROUGH_UPDATES.name },
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "live") return o;
          const live = o.value as LivePlayed[];
          return { ...o, value: [...live, live[live.length - 1]] };
        }),
    },
  ],
  timeout: TIMEOUT,
});

// ── L4: the server accepts every batch the Sender builds ───────────────────

const ACCEPTED = "sender stays in limits";

oracleProperty({
  id: "batched-replay.sender-in-limits",
  owns: OWNS,
  law: {
    statement:
      "For every history of pushes, thinning, upload delays and outages, append accepts every batch the Sender sends that reaches the server.",
    authority:
      'src/client/sender.ts:19 ("Matches the component\'s limits, so a long outage can\'t build a batch it would reject"); README.md "Send" ("Samples over a minute old are dropped, since the server won\'t take a batch longer than that"). Approved by Mike Cann (GitHub mikecann), 2026-12-08.',
    limits:
      "The Sender's clock is the fake monotonic clock; a clock that steps backwards is not varied.",
  },
  histories: generated(
    ["full-buffer-send", "retry-after-outage"],
    [OUTAGE, SHORT_OUTAGE],
  ),
  model,
  reached,
  driver: drive,
  check: (_h, trace): Verdict => {
    const sends = read<SendRecord[]>(trace, "sends");
    const bad = sends.find((s) => s.verdict.startsWith("rejected"));
    return bad
      ? violation(
          `send of ${bad.size} samples on ${bad.stream}`,
          bad.verdict,
          ACCEPTED,
        )
      : pass;
  },
  calibrations: [
    {
      name: "rejects a send the server refused",
      law: ACCEPTED,
      history: { constructed: SHORT_OUTAGE.name },
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "sends") return o;
          const sends = (o.value as SendRecord[]).map((s) => ({ ...s }));
          const last = sends[sends.length - 1];
          last.verdict = "rejected: a batch needs 1 to 2000 samples";
          return { ...o, value: sends };
        }),
    },
  ],
  timeout: TIMEOUT,
});

// ── L5: paging history returns every batch once ────────────────────────────

const PAGING = "history paging";

oracleProperty({
  id: "batched-replay.history-paging",
  owns: OWNS,
  law: {
    statement:
      "For every history and page size, following history's next cursor from the start returns every stored batch in the room exactly once.",
    authority:
      'DESIGN.md, Component functions ("Must not skip batches that share a start"); DESIGN.md, Decided while building ("The cursor is { start, creationTime, seq }, so batches that share a start aren\'t skipped"). Approved by Mike Cann (GitHub mikecann), 2026-12-08.',
    limits:
      "Pages are read after every write has finished; paging while appends arrive is not varied.",
  },
  histories: generated(["shared-start", "several-pages"], [LOCKSTEP]),
  model,
  reached,
  driver: drive,
  check: (_h, trace): Verdict => {
    const stored = read<Stored[]>(trace, "stored")
      .map((s) => s.id)
      .sort();
    const paged = [...read<string[]>(trace, "paged")].sort();
    const same =
      stored.length === paged.length &&
      stored.every((id, i) => id === paged[i]);
    return same
      ? pass
      : violation(
          "paged",
          `${paged.length} batches paged, ${stored.length} stored, or not the same ones`,
          PAGING,
        );
  },
  calibrations: [
    {
      name: "rejects paging that skips a batch",
      law: PAGING,
      history: { constructed: LOCKSTEP.name },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "paged"
            ? { ...o, value: (o.value as string[]).slice(1) }
            : o,
        ),
    },
  ],
  timeout: TIMEOUT,
});

// ── L6: never ahead of the playhead ────────────────────────────────────────

const BEHIND = "never ahead";

oracleProperty({
  id: "batched-replay.never-ahead",
  owns: OWNS,
  law: {
    statement:
      "For every history, the live Player (not fromStart) fires onSample only for samples at or behind its playhead at that moment.",
    authority:
      'src/client/player.ts:28 ("Fired once per sample as the playhead passes it"); DESIGN.md, Player ("Samples are placed at batch.start + sample.t and emitted in order"). Approved by Mike Cann (GitHub mikecann), 2026-12-08.',
    limits:
      "A fromStart player before its first live batch plays everything at once by design, and is not judged here.",
  },
  histories: generated(
    ["slow-upload-spike", "gap-filled"],
    [SPIKE, ROUGH_UPDATES],
  ),
  model,
  reached,
  driver: drive,
  check: (_h, trace): Verdict => {
    const live = read<LivePlayed[]>(trace, "live");
    const ahead = live.find((p) => p.playhead === null || p.time > p.playhead);
    return ahead
      ? violation(
          `live ${ahead.stream}`,
          `value ${ahead.v} at ${ahead.time - T0} fired with the playhead at ${ahead.playhead === null ? "none" : ahead.playhead - T0}`,
          BEHIND,
        )
      : pass;
  },
  calibrations: [
    {
      name: "rejects a sample fired ahead of the playhead",
      law: BEHIND,
      history: { constructed: ROUGH_UPDATES.name },
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "live") return o;
          const live = (o.value as LivePlayed[]).map((p) => ({ ...p }));
          live[0].time = (live[0].playhead ?? 0) + 1;
          return { ...o, value: live };
        }),
    },
  ],
  timeout: TIMEOUT,
});

// ── L7: nothing pushed goes missing before it's stored ─────────────────────

const KEPT = "nothing lost";

oracleProperty({
  id: "batched-replay.nothing-lost",
  owns: OWNS,
  law: {
    statement:
      "For every history where the Sender drops nothing on purpose (no sampleMs thinning, its buffer never full), the stored batches hold every pushed value exactly once, in push order.",
    authority:
      'README.md "Send" ("A failed send keeps its samples and retries after flushMs, doubling up to 5 s"); src/client/sender.ts ("samples from a failed send are retried with the next"). Approved by Mike Cann (GitHub mikecann), 2026-12-09.',
    limits:
      "Histories with thinning or a full buffer pass without a judgement. Outages stay under 45 s, so the one-minute age cut never applies.",
  },
  histories: generated(
    ["keeps-everything", "retry-after-outage"],
    [SHORT_OUTAGE, SPIKE],
  ),
  model,
  reached,
  driver: drive,
  check: (h, trace, e): Verdict => {
    if (!keepsEverything(h, read<SendRecord[]>(trace, "sends"))) return pass;
    const stored = read<Stored[]>(trace, "stored");
    for (const { key, pushed } of e.streams) {
      const got = stored
        .filter((s) => s.stream === key)
        .flatMap((s) => s.values);
      const want = Array.from({ length: pushed }, (_, i) => i);
      const i = want.findIndex((v, j) => got[j] !== v);
      if (i !== -1 || got.length !== want.length)
        return violation(
          `stored ${key}`,
          `${got.length} of ${pushed} values stored; first difference at index ${i === -1 ? want.length : i} (got ${got[i === -1 ? want.length : i]})`,
          KEPT,
        );
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects a stored stream missing one value",
      law: KEPT,
      history: { constructed: SHORT_OUTAGE.name },
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "stored") return o;
          const stored = (o.value as Stored[]).map((s) => ({ ...s }));
          stored[0] = { ...stored[0], values: stored[0].values.slice(1) };
          return { ...o, value: stored };
        }),
    },
  ],
  timeout: TIMEOUT,
});
