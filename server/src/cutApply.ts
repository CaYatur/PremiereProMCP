/**
 * The one place that turns a confirmed cut plan into timeline edits.
 * Shared by workflow_cut_silence, workflow_cut_fillers and transcript_edit.
 *
 * Each range is all or nothing, on every track the clip is on (video and its
 * linked audio). Premiere 27.0 can reject an edit for seconds to minutes
 * ("The script object is no longer valid"), has no undo API, and can't edit a
 * copy in the transaction that makes it, so a range is a short series of
 * transactions (timeline.batch), each covering every track, where only the
 * removal changes what plays:
 *
 *   1. copy the clip past the end of the sequence (a backup and the pieces)
 *   2. trim the pieces
 *   3. overwrite them back in place: the clip is now split at both edges
 *   4. ripple-delete the range (lift it when no clip follows)
 *   5. remove the copies
 *
 * Every step is judged by reading the timeline, not by whether the call
 * reported an error, so it can be repeated on fresh objects until Premiere
 * takes it. A transaction is not trusted to be atomic: each step asks only for
 * the edits still missing, and the delete and the put-back refuse a timeline
 * where the tracks disagree. A range that runs out of time before step 4 is
 * put back with one overwrite from the backup. Stops at the first range that fails: ranges
 * later in time are applied, the failed one and earlier ones are unchanged.
 */
import type { RelayClient } from "./relayClient.js";
import { MIN_TOOL_MS } from "./rateLimit.js";

const TICKS_PER_SECOND = 254016000000;
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const sec = (t: bigint) => round3(Number(t) / TICKS_PER_SECOND);

export interface ApplyRange {
  trackType?: string;
  trackIndex?: number;
  startTicks: string;
  endTicks: string;
  /** Carried through to the result (e.g. "filler", "silence"). */
  reason?: string;
}

export interface ApplyResult {
  ok: boolean;
  startSeconds: number;
  endSeconds: number;
  reason?: string;
  error?: string;
  /** Edits Premiere rejected and that were tried again. */
  retries?: number;
  warning?: string;
}

/** Waits so consecutive mutating calls are at least `gapMs` apart. */
export function editPacer(gapMs: number = MIN_TOOL_MS): () => Promise<void> {
  let last = 0;
  return async () => {
    const wait = last + gapMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    last = Date.now();
  };
}

export interface Clock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}
const realClock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

export interface ApplyOptions {
  pace?: () => Promise<void>;
  onProgress?: (done: number, total: number) => void;
  clock?: Clock;
  /** How long to keep trying one range before putting it back. */
  maxWaitMs?: number;
  /** How long to keep trying to put it back, or to remove the copies. */
  maxRestoreMs?: number;
}

const envSeconds = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 && process.env[name] ? n : fallback;
};
const BACKOFF_MS = [1000, 2000, 4000, 8000, 10000];
/** Errors after which the same edit may work later. */
const TRANSIENT = /no longer valid|TIMEOUT|No response|No (video|audio) item starts at/i;

type Ctx = { relay: RelayClient };
interface Track {
  trackType: string;
  trackIndex: number;
}
interface Item extends Track {
  start: bigint;
  end: bigint;
  in: bigint;
  out: bigint;
  pid?: string;
}
type Ref = Track & { startTicks: string };
type Op =
  | { op: "clone"; item: Ref; toTicks: string }
  | { op: "setStart" | "setEnd"; item: Ref; ticks: string }
  | { op: "remove"; items: Ref[]; ripple: boolean };

/** Items on `only`, or on every track. A full read is one call per track, so
 * the checks after the first read ask just for the clip's own tracks. */
async function readTimeline(ctx: Ctx, sequenceId: string | undefined, only?: Track[]): Promise<Item[]> {
  const tracks = only ?? ((await ctx.relay.call("track.list", { sequenceId })) as Track[]) ?? [];
  const items: Item[] = [];
  for (const { trackType, trackIndex } of tracks) {
    const list = ((await ctx.relay.call("clip.list", { sequenceId, trackType, trackIndex })) as Array<Record<string, string | undefined>>) ?? [];
    for (const c of list) {
      items.push({
        trackType,
        trackIndex,
        start: BigInt(c.startTicks ?? "0"),
        end: BigInt(c.endTicks ?? "0"),
        in: BigInt(c.inPointTicks ?? "0"),
        out: BigInt(c.outPointTicks ?? "0"),
        pid: c.projectItemId,
      });
    }
  }
  return items;
}

const sameTrack = (a: Track, b: Track) => a.trackType === b.trackType && a.trackIndex === b.trackIndex;
/** A clip's place: timeline start and end, and source in point. */
type Span = [start: bigint, end: bigint, inPoint: bigint];
const has = (items: Item[], k: Track, [s, e, i]: Span) => items.some((c) => sameTrack(c, k) && c.start === s && c.end === e && c.in === i);
const allHave = (items: Item[], tracks: Track[], spans: Span[]) => tracks.every((k) => spans.every((p) => has(items, k, p)));
const ref = (k: Track, start: bigint): Ref => ({ trackType: k.trackType, trackIndex: k.trackIndex, startTicks: String(start) });

interface RangeContext {
  ctx: Ctx;
  sequenceId: string | undefined;
  pace: () => Promise<void>;
  clock: Clock;
  retries: number;
}

/** Repeat one transaction until the timeline shows it, or `deadline`. `ops`
 * gets the timeline as it is and returns only what is still missing. */
async function step(r: RangeContext, tracks: Track[], what: string, done: (now: Item[]) => boolean, ops: (now: Item[]) => Op[], deadline: number): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    let failure: unknown;
    try {
      const current = await readTimeline(r.ctx, r.sequenceId, tracks);
      if (done(current)) return;
      const edits = ops(current);
      await r.pace();
      await r.ctx.relay.call("timeline.batch", { sequenceId: r.sequenceId, ops: edits }, 60000);
    } catch (e) {
      failure = e;
    }
    // A call that reported an error (a timeout) may still have gone through.
    let now: Item[] | undefined;
    try {
      now = await readTimeline(r.ctx, r.sequenceId, tracks);
    } catch (e) {
      failure ??= e;
    }
    if (now && done(now)) return;
    const message = failure instanceof Error ? failure.message : failure ? String(failure) : "the timeline is not as expected";
    // An unreadable timeline says nothing about the edit: look again.
    const again = !now || (!!failure && TRANSIENT.test(message));
    if (!again || r.clock.now() >= deadline) throw new Error(`${what}: ${message}`);
    r.retries++;
    await r.clock.sleep(BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]!);
  }
}

/** The clip's tracks as they are now, waiting for Premiere if need be. */
async function readPatiently(r: RangeContext, tracks: Track[], deadline: number): Promise<Item[] | undefined> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await readTimeline(r.ctx, r.sequenceId, tracks);
    } catch {
      if (r.clock.now() >= deadline) return undefined;
      await r.clock.sleep(BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]!);
    }
  }
}

interface Limits {
  maxWaitMs: number;
  maxRestoreMs: number;
}

/** Remove one range, or throw leaving the timeline as it was. */
async function cutRange(r: RangeContext, range: ApplyRange, frame: bigint, limits: Limits): Promise<{ warning?: string }> {
  const before = await readTimeline(r.ctx, r.sequenceId);
  const snap = (t: bigint) => ((t + frame / 2n) / frame) * frame;
  const rawA = BigInt(range.startTicks);
  const rawB = BigInt(range.endTicks);
  const host = before.find(
    (c) => c.trackType === (range.trackType ?? c.trackType) && c.trackIndex === (range.trackIndex ?? c.trackIndex) && c.start <= rawA && c.end >= rawB,
  );
  if (!host) throw new Error("no clip covers this range any more");
  const hs = host.start;
  const he = host.end;
  const hin = host.in;
  const a = rawA === hs ? hs : snap(rawA);
  const b = rawB === he ? he : snap(rawB);
  if (a < hs || b > he || b <= a) throw new Error("the range is empty or outside its clip after snapping to frames");
  const linked = before.filter((c) => c.start === hs && c.end === he && c.pid === host.pid);
  if (linked.some((c) => c.in !== hin || c.out - c.in !== he - hs)) {
    throw new Error("only 100% speed clips whose video and audio share the same in point can be cut");
  }
  const tracks: Track[] = linked.map(({ trackType, trackIndex }) => ({ trackType, trackIndex }));
  // With nothing later on the track there is no gap to close, and rippling
  // would still drag clips on other tracks back (an overlay over a removed
  // tail jumped to 0s), so the range is lifted instead.
  const ripple = b < he || before.some((c) => sameTrack(c, host) && c.start >= he);
  const target: Span = [a, b, hin + (a - hs)];
  // A lift moves nothing, so it can be finished on the tracks still holding the
  // range. A second ripple on one track would move the others again.
  const removal = (now: Item[]): Op[] => {
    const cut = tracks.filter((k) => !has(now, k, target));
    if (cut.length && ripple) {
      throw new Error(`only some tracks were cut at ${sec(a)}s (${cut.map((k) => `${k.trackType} ${k.trackIndex + 1}`).join(", ")}); nothing more was changed there`);
    }
    return [{ op: "remove", ripple, items: tracks.filter((k) => !cut.includes(k)).map((k) => ref(k, a)) }];
  };
  const removed = (now: Item[]) => tracks.every((k) => !has(now, k, target));
  const deadline = r.clock.now() + limits.maxWaitMs;

  if (a === hs && b === he) {
    await step(r, tracks, "delete", removed, removal, deadline);
    return {};
  }

  // Free space past everything on the timeline for the copies.
  const second = BigInt(TICKS_PER_SECOND);
  const maxEnd = before.reduce((m, c) => (c.end > m ? c.end : m), 0n);
  const base = ((maxEnd + second + frame - 1n) / frame) * frame;
  const len = he - hs;
  const stride = ((len + second + frame - 1n) / frame) * frame;
  const backup = base;
  // The piece right of the range (Y) and the range itself (Z).
  const yAt = b < he ? base + stride : undefined;
  const zAt = a > hs ? base + 2n * stride : undefined;
  const slots = [backup, yAt, zAt].filter((x): x is bigint => x !== undefined);
  const copies: Span[] = slots.map((s) => [s, s + len, hin]);
  const yTrim: Span | undefined = yAt === undefined ? undefined : [yAt + (b - hs), yAt + len, hin + (b - hs)];
  const zTrim: Span | undefined = zAt === undefined ? undefined : [zAt + (a - hs), zAt + (b - hs), hin + (a - hs)];
  const trimmed = [yTrim, zTrim].filter((x): x is Span => x !== undefined);
  const pieces: Span[] = [];
  if (a > hs) pieces.push([hs, a, hin]);
  pieces.push(target);
  if (b < he) pieces.push([b, he, hin + (b - hs)]);

  // Copies sit past everything that was there. Once the range has rippled out
  // they (and the clips before them) are `b - a` earlier; until then the lower
  // limit must not be used, or a clip near the old end would count as a copy.
  let shift = 0n;
  const isCopy = (c: Item) => c.pid === host.pid && tracks.some((k) => sameTrack(c, k)) && c.start >= base - shift;
  const cleanUp = () =>
    step(
      r,
      tracks,
      "remove the copies",
      (now) => !now.some(isCopy),
      (now) => [{ op: "remove", ripple: false, items: now.filter(isCopy).map((c) => ref(c, c.start)) }],
      r.clock.now() + limits.maxRestoreMs,
    );
  let split = false;

  try {
    await step(
      r,
      tracks,
      "copy the clip",
      (now) => allHave(now, tracks, copies),
      (now) => tracks.flatMap((k) => copies.filter((c) => !has(now, k, c)).map((c): Op => ({ op: "clone", item: ref(k, hs), toTicks: String(c[0]) }))),
      deadline,
    );
    await step(
      r,
      tracks,
      "trim the copies",
      (now) => allHave(now, tracks, trimmed),
      (now) =>
        tracks.flatMap((k) => {
          const ops: Op[] = [];
          for (const [at, want] of [[yAt, yTrim], [zAt, zTrim]] as const) {
            if (at === undefined || !want) continue;
            const copy = now.find((c) => sameTrack(c, k) && c.pid === host.pid && c.start >= at && c.start < at + len);
            if (!copy) throw new Error(`the working copy at ${sec(at)}s is gone`);
            if (copy.start !== want[0]) ops.push({ op: "setStart", item: ref(k, copy.start), ticks: String(want[0]) });
            if (copy.end !== want[1]) ops.push({ op: "setEnd", item: ref(k, copy.start), ticks: String(want[1]) });
          }
          return ops;
        }),
      deadline,
    );
    await step(
      r,
      tracks,
      "split",
      (now) => allHave(now, tracks, pieces),
      (now) =>
        tracks.flatMap((k) => {
          const ops: Op[] = [];
          if (zTrim && !has(now, k, target)) ops.push({ op: "clone", item: ref(k, zTrim[0]), toTicks: String(a) });
          if (yTrim && !has(now, k, [b, he, hin + (b - hs)])) ops.push({ op: "clone", item: ref(k, yTrim[0]), toTicks: String(b) });
          return ops;
        }),
      deadline,
    );
    split = true;
    await step(r, tracks, "delete", removed, removal, deadline);
  } catch (e) {
    let gone = false;
    if (split) {
      // The delete can have gone through even though reading it back failed.
      // Only the timeline can tell, so no further edit until it can be read.
      const now = await readPatiently(r, tracks, r.clock.now() + limits.maxRestoreMs);
      if (!now) throw new Error(`${e instanceof Error ? e.message : String(e)}. The timeline could not be read, so nothing more was changed: check ${sec(hs)}-${sec(he)}s and what is after ${sec(maxEnd)}s.`);
      gone = removed(now);
    }
    if (!gone) await putBack(e);
  }

  if (ripple) shift = b - a;
  try {
    await cleanUp();
  } catch (e) {
    return { warning: `Cut applied, but its working copies could not be removed (${e instanceof Error ? e.message : String(e)}). Delete the clips after ${sec(maxEnd - shift)}s.` };
  }
  return {};

  async function putBack(e: unknown): Promise<never> {
    const why = (e instanceof Error ? e.message : String(e)).replace(/\.+$/, "");
    try {
      const whole: Span = [hs, he, hin];
      await step(
        r,
        tracks,
        "put the clip back",
        (now) => allHave(now, tracks, [whole]),
        (now) =>
          tracks
            .filter((k) => !has(now, k, whole))
            .map((k): Op => {
              // A copy that moved means this track has already rippled.
              if (!has(now, k, copies[0]!)) throw new Error(`the backup on ${k.trackType} ${k.trackIndex + 1} is not where it was made`);
              return { op: "clone", item: ref(k, backup), toTicks: String(hs) };
            }),
        r.clock.now() + limits.maxRestoreMs,
      );
      await cleanUp();
    } catch (again) {
      throw new Error(
        `${why}. Putting it back failed too (${again instanceof Error ? again.message : String(again)}): use Edit > Undo, or delete what is after ${sec(maxEnd)}s and check ${sec(hs)}-${sec(he)}s.`,
      );
    }
    throw new Error(`${why}. This range was left as it was; run the dry run again.`);
  }
}

/** `ranges` must already be in apply order (latest first). */
export async function applyCutPlan(
  ctx: Ctx,
  sequenceId: string | undefined,
  ranges: ApplyRange[],
  opts: ApplyOptions = {},
): Promise<{ results: ApplyResult[]; done: number; removedSeconds: number }> {
  const pace = opts.pace ?? editPacer();
  const clock = opts.clock ?? realClock;
  const limits: Limits = {
    maxWaitMs: opts.maxWaitMs ?? envSeconds("PPMCP_CUT_WAIT_SECONDS", 300) * 1000,
    maxRestoreMs: opts.maxRestoreMs ?? envSeconds("PPMCP_CUT_RESTORE_SECONDS", 600) * 1000,
  };
  let frame = 1n;
  try {
    const settings = (await ctx.relay.call("sequence.getSettings", sequenceId ? { sequenceId } : {})) as { timebaseTicksPerFrame?: string };
    if (settings?.timebaseTicksPerFrame) frame = BigInt(settings.timebaseTicksPerFrame);
  } catch {
    /* ranges are already frame-snapped by the planners */
  }
  const results: ApplyResult[] = [];
  for (const c of ranges) {
    const r: RangeContext = { ctx, sequenceId, pace, clock, retries: 0 };
    const base = { startSeconds: sec(BigInt(c.startTicks)), endSeconds: sec(BigInt(c.endTicks)), ...(c.reason ? { reason: c.reason } : {}) };
    try {
      const out = await cutRange(r, c, frame, limits);
      results.push({ ok: true, ...base, ...(r.retries ? { retries: r.retries } : {}), ...out });
      opts.onProgress?.(results.length, ranges.length);
      if (out.warning) break;
    } catch (e) {
      results.push({ ok: false, ...base, ...(r.retries ? { retries: r.retries } : {}), error: e instanceof Error ? e.message : String(e) });
      break;
    }
  }
  const ok = results.filter((x) => x.ok);
  return {
    results,
    done: ok.length,
    removedSeconds: round3(ok.reduce((t, x) => t + (x.endSeconds - x.startSeconds), 0)),
  };
}
