/**
 * Pure planning for beat-synced edits (#15):
 *
 *  - planSnap: for each straight cut on one track (two adjacent clips), the
 *    roll that moves it onto the nearest beat within a tolerance. A roll
 *    moves only the edit point (the earlier clip's out and the later clip's
 *    in together), so nothing else on the timeline moves and the sequence
 *    keeps its length. Linked audio/video halves that cut at the same point
 *    are rolled with it so the cut stays straight.
 *  - planMontage: consecutive beat slots for a list of clips, N beats each
 *    (or a repeating pattern), with skip/loop handling for clips shorter
 *    than their slot.
 *
 * Beats are sequence times (ticks), already snapped to frames by the
 * caller. No Premiere access: unit-tested in scripts/test-beat-grid.mjs.
 */
import type { PlacedClip } from "./silenceMapping.js";

export type BeatClip = PlacedClip & { projectItemId?: string };

const TICKS_PER_SECOND = 254016000000;
const round3 = (n: number) => Math.round(n * 1000) / 1000;
export const sec = (t: bigint) => round3(Number(t) / TICKS_PER_SECOND);
const abs = (x: bigint) => (x < 0n ? -x : x);
const big = (s: string | undefined) => BigInt(s ?? "0");
const unitSpeed = (c: BeatClip) => c.speed === undefined || !Number.isFinite(c.speed) || Math.abs(c.speed - 1) < 1e-6;

/** Nearest beat to t (beats sorted ascending), or undefined for none. */
export function nearestBeat(beats: bigint[], t: bigint): bigint | undefined {
  if (!beats.length) return undefined;
  let lo = 0;
  let hi = beats.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (beats[mid]! < t) lo = mid + 1;
    else hi = mid;
  }
  const cand = [beats[lo - 1], beats[lo]].filter((x): x is bigint => x !== undefined);
  return cand.reduce((a, b) => (abs(b - t) < abs(a - t) ? b : a));
}

export interface SnapRoll {
  trackType?: string;
  trackIndex?: number;
  /** The earlier of the two clips; clip.roll takes this index. */
  clipIndex: number;
}

export interface SnapEdit extends SnapRoll {
  cutTicks: string;
  targetTicks: string;
  deltaTicks: string;
  /** Linked halves that cut at the same point and roll along. */
  linked: SnapRoll[];
  /** False when the earlier clip's media length was unknown, so its tail handle couldn't be checked here. */
  handleChecked: boolean;
}

export interface SnapPlan {
  edits: SnapEdit[];
  alreadyOnBeat: Array<{ atSeconds: number; clipIndex: number }>;
  skipped: Array<{ atSeconds: number; clipIndex: number; reason: string }>;
  notes: string[];
}

export function planSnap(
  host: BeatClip[],
  all: BeatClip[],
  beats: bigint[],
  opts: {
    toleranceTicks: bigint;
    frameTicks?: bigint;
    includeLinked: boolean;
    /** Full media length in ticks for a project item, when known. */
    mediaLength?: (projectItemId: string | undefined) => bigint | undefined;
    /** Tracks that must not be rolled (the music). */
    protectedTracks?: Array<{ trackType?: string; trackIndex?: number }>;
  },
): SnapPlan {
  const frame = opts.frameTicks && opts.frameTicks > 0n ? opts.frameTicks : 1n;
  const clips = host.filter((c) => c.startTicks && c.endTicks).sort((a, b) => (big(a.startTicks) < big(b.startTicks) ? -1 : 1));
  const plan: SnapPlan = { edits: [], alreadyOnBeat: [], skipped: [], notes: [] };
  const isProtected = (c: BeatClip) => (opts.protectedTracks ?? []).some((p) => p.trackType === c.trackType && p.trackIndex === c.trackIndex);
  const nextOnTrack = (c: BeatClip) =>
    all.find((x) => x.trackType === c.trackType && x.trackIndex === c.trackIndex && x.startTicks === c.endTicks && x !== c);
  let splitCuts = 0;

  for (let i = 0; i + 1 < clips.length; i++) {
    const a = clips[i]!;
    const b = clips[i + 1]!;
    const aEnd = big(a.endTicks);
    if (aEnd !== big(b.startTicks)) {
      plan.skipped.push({ atSeconds: sec(aEnd), clipIndex: a.clipIndex, reason: "gap after this clip (not a cut between two clips)" });
      continue;
    }
    const cut = aEnd;
    const beat = nearestBeat(beats, cut);
    if (beat === undefined || abs(beat - cut) > opts.toleranceTicks) {
      const away = beat === undefined ? "" : ` (nearest beat ${sec(abs(beat - cut))}s away)`;
      plan.skipped.push({ atSeconds: sec(cut), clipIndex: a.clipIndex, reason: `no beat within tolerance${away}` });
      continue;
    }
    if (abs(beat - cut) < frame) {
      plan.alreadyOnBeat.push({ atSeconds: sec(cut), clipIndex: a.clipIndex });
      continue;
    }
    if (!unitSpeed(a) || !unitSpeed(b)) {
      plan.skipped.push({ atSeconds: sec(cut), clipIndex: a.clipIndex, reason: "speed-changed clip (roll handles can't be checked)" });
      continue;
    }
    const delta = beat - cut;
    if (beat - big(a.startTicks) < frame || big(b.endTicks) - beat < frame) {
      plan.skipped.push({ atSeconds: sec(cut), clipIndex: a.clipIndex, reason: "the beat is past the other edge of one of the two clips" });
      continue;
    }
    // Handles: the later clip needs source before its in-point when the cut
    // moves earlier; the earlier clip needs source after its out-point when
    // the cut moves later.
    const shortOf = (c: BeatClip, d: bigint): string | undefined => {
      if (d < 0n && c === b && b.inPointTicks !== undefined && big(b.inPointTicks) + d < 0n) {
        return `needs ${sec(-d)}s of handle before the next clip's in-point, which has ${sec(big(b.inPointTicks))}s`;
      }
      if (d > 0n && c === a) {
        const len = opts.mediaLength?.(a.projectItemId);
        const out = a.outPointTicks !== undefined ? big(a.outPointTicks) : undefined;
        if (len !== undefined && out !== undefined && out + d > len) return `needs ${sec(d)}s of handle after this clip's out-point, which has ${sec(len - out)}s`;
      }
      return undefined;
    };
    const handleIssue = shortOf(b, delta) ?? shortOf(a, delta);
    if (handleIssue) {
      plan.skipped.push({ atSeconds: sec(cut), clipIndex: a.clipIndex, reason: handleIssue });
      continue;
    }
    const handleChecked = delta < 0n ? b.inPointTicks !== undefined : opts.mediaLength?.(a.projectItemId) !== undefined && a.outPointTicks !== undefined;

    const linked: SnapRoll[] = [];
    let blocked: string | undefined;
    if (opts.includeLinked) {
      // Linked halves: same media on the other kind of track, overlapping the
      // clip. A half that ends at this cut rolls with it when the next
      // clip's half starts there too; a half that ends elsewhere is a J/L
      // cut and stays.
      const overlaps = (x: BeatClip, c: BeatClip) =>
        x.trackType !== c.trackType && !!x.projectItemId && x.projectItemId === c.projectItemId && big(x.startTicks) < big(c.endTicks) && big(x.endTicks) > big(c.startTicks);
      for (const pa of all.filter((x) => overlaps(x, a))) {
        const pb = big(pa.endTicks) === cut ? nextOnTrack(pa) : undefined;
        if (!pb || !overlaps(pb, b)) {
          splitCuts++;
          continue;
        }
        if (isProtected(pa)) {
          blocked = "the linked half is on the music track";
          break;
        }
        linked.push({ trackType: pa.trackType, trackIndex: pa.trackIndex, clipIndex: pa.clipIndex });
      }
    }
    if (blocked) {
      plan.skipped.push({ atSeconds: sec(cut), clipIndex: a.clipIndex, reason: blocked });
      continue;
    }
    plan.edits.push({
      trackType: a.trackType,
      trackIndex: a.trackIndex,
      clipIndex: a.clipIndex,
      cutTicks: String(cut),
      targetTicks: String(beat),
      deltaTicks: String(delta),
      linked,
      handleChecked,
    });
  }
  if (splitCuts) plan.notes.push(`${splitCuts} linked half/halves don't cut at the same point (J/L cuts); only the cut on this track moves there.`);
  return plan;
}

export interface MontageClipIn {
  projectItemId: string;
  /** Media length in ticks, when known. */
  durationTicks?: bigint;
}

export interface MontagePiece {
  startTicks: string;
  endTicks: string;
}

export interface MontageSlot {
  projectItemId: string;
  beats: number;
  startTicks: string;
  endTicks: string;
  /** One piece normally; more when a short clip is looped. */
  pieces: MontagePiece[];
  looped: boolean;
}

export interface MontagePlan {
  slots: MontageSlot[];
  skipped: Array<{ projectItemId: string; reason: string }>;
  /** Set when the music's beats ran out before every clip had a slot. */
  ranOutOfBeats: boolean;
}

export function planMontage(
  beats: bigint[],
  clips: MontageClipIn[],
  opts: { beatsPerClip: number | number[]; startIndex: number; shortClip: "skip" | "loop"; frameTicks?: bigint },
): MontagePlan {
  const frame = opts.frameTicks && opts.frameTicks > 0n ? opts.frameTicks : 1n;
  const pattern = Array.isArray(opts.beatsPerClip) ? opts.beatsPerClip : [opts.beatsPerClip];
  const plan: MontagePlan = { slots: [], skipped: [], ranOutOfBeats: false };
  let k = Math.max(0, opts.startIndex);
  let n = 0;
  for (const c of clips) {
    const want = Math.max(1, Math.floor(pattern[n % pattern.length] ?? 1));
    if (k + want >= beats.length) {
      plan.ranOutOfBeats = true;
      plan.skipped.push({ projectItemId: c.projectItemId, reason: "the music has no more beats for this clip" });
      continue;
    }
    const start = beats[k]!;
    const end = beats[k + want]!;
    const slot = end - start;
    const len = c.durationTicks;
    if (len !== undefined && len < slot) {
      // Whole frames only, so every piece edge sits on a frame like the beats.
      const step = (len / frame) * frame;
      if (opts.shortClip === "skip" || step < frame) {
        plan.skipped.push({ projectItemId: c.projectItemId, reason: `CLIP_TOO_SHORT: ${sec(len)}s is shorter than its ${want}-beat slot (${sec(slot)}s)` });
        continue;
      }
      const pieces: MontagePiece[] = [];
      for (let t = start; t < end; t += step) pieces.push({ startTicks: String(t), endTicks: String(t + step < end ? t + step : end) });
      plan.slots.push({ projectItemId: c.projectItemId, beats: want, startTicks: String(start), endTicks: String(end), pieces, looped: true });
    } else {
      plan.slots.push({
        projectItemId: c.projectItemId,
        beats: want,
        startTicks: String(start),
        endTicks: String(end),
        pieces: [{ startTicks: String(start), endTicks: String(end) }],
        looped: false,
      });
    }
    k += want;
    n++;
  }
  return plan;
}
