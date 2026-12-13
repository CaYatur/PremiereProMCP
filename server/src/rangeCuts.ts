/**
 * Pure planning for "remove these sequence ranges" edits that come from more
 * than one detector (transcript fillers/stutters/retakes, transcript_edit,
 * silence). Every range is tied to the clip that holds it at plan time.
 *
 *  - clips whose speed isn't 100% are skipped (clip_split can't split them),
 *  - edges inside a clip are snapped INWARD to frame boundaries, so kept
 *    material is never shortened; edges at the clip's own head/tail stay,
 *  - ranges shorter than minCut are skipped,
 *  - overlapping or touching ranges in the same clip are merged, keeping
 *    every reason,
 *  - the result is ordered latest first, the order cutApply needs, and
 *    hashed into a plan token together with `tokenSeed`.
 *
 * No Premiere access: unit-tested in scripts/test-transcript-edit.mjs.
 */
import { createHash } from "node:crypto";
import type { PlacedClip } from "./silenceMapping.js";

export interface RangeIn {
  startTicks: string;
  endTicks: string;
  trackType?: string;
  trackIndex?: number;
  clipIndex: number;
  reason: string;
  text?: string;
}

export interface PlannedRange {
  startTicks: string;
  endTicks: string;
  durationTicks: string;
  trackType?: string;
  trackIndex?: number;
  clipIndex: number;
  reason: string;
  reasons: string[];
  text?: string;
}

export interface RangePlan {
  ranges: PlannedRange[];
  skipped: Array<{ startTicks: string; endTicks: string; reason: string; why: string; text?: string }>;
  totalRemovedTicks: string;
  token: string;
}

const big = (s: string | undefined) => BigInt(s ?? "0");
const cmpBig = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0);

export function findClip(clips: PlacedClip[], r: { trackType?: string; trackIndex?: number; clipIndex: number }): PlacedClip | undefined {
  return clips.find((c) => c.clipIndex === r.clipIndex && c.trackIndex === r.trackIndex && (c.trackType ?? "") === (r.trackType ?? ""));
}

export function planRangeCuts(
  input: RangeIn[],
  clips: PlacedClip[],
  opts: { minCutTicks: bigint; frameTicks?: bigint; tokenSeed: string },
): RangePlan {
  const skipped: RangePlan["skipped"] = [];
  const f = opts.frameTicks && opts.frameTicks > 0n ? opts.frameTicks : 0n;
  type Work = PlannedRange & { hostKey: string };
  const work: Work[] = [];
  for (const r of input) {
    const clip = findClip(clips, r);
    const speed = clip?.speed ?? 1;
    if (clip && Math.abs(speed - 1) > 1e-6) {
      skipped.push({ startTicks: r.startTicks, endTicks: r.endTicks, reason: r.reason, text: r.text, why: `clip speed ${speed} (only 100% clips can be split)` });
      continue;
    }
    const cs = clip?.startTicks !== undefined ? big(clip.startTicks) : undefined;
    const ce = clip?.endTicks !== undefined ? big(clip.endTicks) : undefined;
    let s = big(r.startTicks);
    let e = big(r.endTicks);
    if (cs !== undefined && s < cs) s = cs;
    if (ce !== undefined && e > ce) e = ce;
    if (f > 0n) {
      if (cs === undefined || s > cs) s = ((s + f - 1n) / f) * f;
      if (ce === undefined || e < ce) e = (e / f) * f;
    }
    if (e <= s || e - s < opts.minCutTicks) {
      skipped.push({ startTicks: r.startTicks, endTicks: r.endTicks, reason: r.reason, text: r.text, why: "shorter than minCut after frame snapping" });
      continue;
    }
    work.push({
      startTicks: String(s),
      endTicks: String(e),
      durationTicks: String(e - s),
      trackType: r.trackType,
      trackIndex: r.trackIndex,
      clipIndex: r.clipIndex,
      reason: r.reason,
      reasons: [r.reason],
      text: r.text,
      // Linked A/V halves of one placement share start/end, so ranges found
      // on the video half and on the audio half merge with each other.
      hostKey: clip ? `${clip.startTicks}:${clip.endTicks}` : `${r.trackType}:${r.trackIndex}:${r.clipIndex}`,
    });
  }
  work.sort((a, b) => cmpBig(big(a.startTicks), big(b.startTicks)));
  const merged: Work[] = [];
  for (const c of work) {
    const prev = merged.find((m) => m.hostKey === c.hostKey && big(c.startTicks) <= big(m.endTicks) && big(c.endTicks) >= big(m.startTicks));
    if (prev) {
      const s = cmpBig(big(c.startTicks), big(prev.startTicks)) < 0 ? big(c.startTicks) : big(prev.startTicks);
      const e = cmpBig(big(c.endTicks), big(prev.endTicks)) > 0 ? big(c.endTicks) : big(prev.endTicks);
      prev.startTicks = String(s);
      prev.endTicks = String(e);
      prev.durationTicks = String(e - s);
      for (const x of c.reasons) if (!prev.reasons.includes(x)) prev.reasons.push(x);
      if (c.text) prev.text = prev.text ? `${prev.text} … ${c.text}` : c.text;
    } else {
      merged.push({ ...c, reasons: [...c.reasons] });
    }
  }
  merged.sort((a, b) => cmpBig(big(b.startTicks), big(a.startTicks)));
  const ranges: PlannedRange[] = merged.map(({ hostKey: _h, ...r }) => r);
  const total = ranges.reduce((t, r) => t + big(r.durationTicks), 0n);
  const token = createHash("sha256")
    .update(JSON.stringify([opts.tokenSeed, ranges.map((r) => [r.trackType, r.trackIndex, r.startTicks, r.endTicks])]))
    .digest("hex")
    .slice(0, 16);
  return { ranges, skipped, totalRemovedTicks: String(total), token };
}

/** Clip layout fingerprint for plan tokens: any edit to the timeline changes it. */
export function layoutSeed(clips: PlacedClip[]): unknown[] {
  return clips
    .filter((c) => !!c.mediaFilePath)
    .map((c) => [c.trackType, c.trackIndex, c.startTicks, c.endTicks, c.inPointTicks, c.speed]);
}
