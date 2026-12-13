/**
 * The one place that turns a confirmed cut plan into timeline edits.
 * Shared by workflow_cut_silence, workflow_cut_fillers and transcript_edit
 * so there is exactly one split + ripple-delete path to keep correct.
 *
 * For each range, latest first: find the clip that covers it, split at the
 * range end and start (clip.split also splits the linked A/V halves), then
 * ripple-delete the isolated piece (clip.rippleDelete takes the linked half
 * with it), or lift it when no clip follows it on the track. Stops at the first failure: ranges earlier in time are still
 * valid, so the caller can re-plan and continue.
 *
 * Mutating relay calls are spaced by at least PPMCP_MIN_TOOL_MS (220 ms by
 * default), the same floor the server enforces between tools, because fast
 * sequential UXP edits are what crash Premiere.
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

type Listed = { clipIndex: number; startTicks?: string; endTicks?: string };

/** `ranges` must already be in apply order (latest first). */
export async function applyCutPlan(
  ctx: { relay: RelayClient },
  sequenceId: string | undefined,
  ranges: ApplyRange[],
  opts: { pace?: () => Promise<void>; onProgress?: (done: number, total: number) => void } = {},
): Promise<{ results: ApplyResult[]; done: number; removedSeconds: number }> {
  const pace = opts.pace ?? editPacer();
  const list = async (c: ApplyRange) =>
    ((await ctx.relay.call("clip.list", { sequenceId, trackType: c.trackType, trackIndex: c.trackIndex })) as Listed[]) ?? [];
  const results: ApplyResult[] = [];
  for (const c of ranges) {
    const a = BigInt(c.startTicks);
    const b = BigInt(c.endTicks);
    const ref = { sequenceId, trackType: c.trackType, trackIndex: c.trackIndex };
    let isolated = false;
    try {
      let items = await list(c);
      let host = items.find((i) => BigInt(i.startTicks ?? "-1") <= a && BigInt(i.endTicks ?? "-1") >= b);
      if (!host) throw new Error("no clip covers this range any more");
      if (b < BigInt(host.endTicks as string)) {
        await pace();
        await ctx.relay.call("clip.split", { ...ref, clipIndex: host.clipIndex, atTicks: String(b) });
        items = await list(c);
      }
      host = items.find((i) => BigInt(i.startTicks ?? "-1") <= a && BigInt(i.endTicks ?? "-1") >= b);
      if (host && a > BigInt(host.startTicks as string)) {
        await pace();
        await ctx.relay.call("clip.split", { ...ref, clipIndex: host.clipIndex, atTicks: String(a) });
        items = await list(c);
      }
      const piece = items.find((i) => BigInt(i.startTicks ?? "-1") === a && BigInt(i.endTicks ?? "-1") === b);
      if (!piece) throw new Error("could not isolate the range after splitting");
      isolated = true;
      await pace();
      // With nothing later on the track there is no gap to close, and rippling
      // would still drag clips on other tracks back (an overlay over a removed
      // tail jumped to 0s), so lift the piece instead.
      const followed = items.some((i) => BigInt(i.startTicks ?? "-1") >= b);
      await ctx.relay.call(followed ? "clip.rippleDelete" : "clip.lift", { ...ref, clipIndex: piece.clipIndex });
      results.push({ ok: true, startSeconds: sec(a), endSeconds: sec(b), ...(c.reason ? { reason: c.reason } : {}) });
      opts.onProgress?.(results.length, ranges.length);
    } catch (e) {
      results.push({
        ok: false,
        startSeconds: sec(a),
        endSeconds: sec(b),
        ...(c.reason ? { reason: c.reason } : {}),
        // Which advice applies depends on the step: undoing after a failed
        // delete would take back half of a finished split.
        error: `${e instanceof Error ? e.message : String(e)} ${
          isolated
            ? "This range was split but not removed; audio and video still line up. Run the dry run again for the rest."
            : "This range may be half split (audio and video out of step): use Edit > Undo until they line up, then run the dry run again."
        }`,
      });
      break; // later-in-time ranges are already done; earlier ones are still valid for a re-plan
    }
  }
  const ok = results.filter((r) => r.ok);
  return {
    results,
    done: ok.length,
    removedSeconds: round3(ok.reduce((t, r) => t + (r.endSeconds - r.startSeconds), 0)),
  };
}
