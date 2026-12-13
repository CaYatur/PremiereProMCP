/**
 * Pure planning for music ducking: speech regions -> volume keyframes.
 * Shared by workflow_duck_music_under_speech (#14) and the marker mode
 * workflow_duck_audio_under_markers, so both write the same ramp shape:
 *
 *   level  base ─┐                        ┌─ base
 *                 \ attack      release /
 *                  └── duck ─────── duck┘
 *               s-attack  s          e  e+release
 *
 * Regions closer than mergeGap (or so close that their ramps would
 * overlap) are merged first. Each music clip gets only the keyframes inside
 * its own span, plus a keyframe on its edge when a ramp or duck crosses it,
 * so a clip that starts or ends under speech starts or ends ducked.
 *
 * No Premiere access: unit-tested in scripts/test-duck-plan.mjs.
 */

export interface Region {
  start: bigint;
  end: bigint;
  /** Level outside this region's ramps; defaults to opts.baseDb. */
  baseDb?: number;
}

export interface Keyframe {
  ticks: bigint;
  db: number;
}

export interface CurveOptions {
  baseDb: number;
  reductionDb: number;
  attackTicks: bigint;
  releaseTicks: bigint;
}

const cmp = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0);
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Merge regions that overlap, touch, are closer than gapTicks, or whose
 * ramps would overlap (next.start - attack < prev.end + release). */
export function mergeRegions(regions: Region[], gapTicks: bigint, rampTicks = 0n): Region[] {
  const sorted = regions.filter((r) => r.end >= r.start).slice().sort((a, b) => cmp(a.start, b.start));
  const out: Region[] = [];
  for (const r of sorted) {
    const prev = out[out.length - 1];
    if (prev && r.start - prev.end <= (gapTicks > rampTicks ? gapTicks : rampTicks)) {
      if (r.end > prev.end) prev.end = r.end;
    } else {
      out.push({ ...r });
    }
  }
  return out;
}

/** Linear interpolation over keyframes (outside: first/last value). */
export function valueAt(kfs: Keyframe[], t: bigint, fallback: number): number {
  if (!kfs.length) return fallback;
  const s = kfs.slice().sort((a, b) => cmp(a.ticks, b.ticks));
  if (t <= s[0]!.ticks) return s[0]!.db;
  const last = s[s.length - 1]!;
  if (t >= last.ticks) return last.db;
  for (let i = 1; i < s.length; i++) {
    const a = s[i - 1]!;
    const b = s[i]!;
    if (t <= b.ticks) {
      if (b.ticks === a.ticks) return b.db;
      return a.db + ((b.db - a.db) * Number(t - a.ticks)) / Number(b.ticks - a.ticks);
    }
  }
  return last.db;
}

/** The whole ducking curve (all regions), as ordered points. Regions must
 * already be merged so ramps don't overlap; points at the same time keep
 * the ducked value. */
export function duckPoints(regions: Region[], opts: CurveOptions): Keyframe[] {
  const pts: Keyframe[] = [];
  for (const r of regions) {
    const base = r.baseDb ?? opts.baseDb;
    const duck = base - opts.reductionDb;
    pts.push({ ticks: r.start - opts.attackTicks, db: base });
    pts.push({ ticks: r.start, db: duck });
    pts.push({ ticks: r.end, db: duck });
    pts.push({ ticks: r.end + opts.releaseTicks, db: base });
  }
  pts.sort((a, b) => cmp(a.ticks, b.ticks));
  const out: Keyframe[] = [];
  for (const p of pts) {
    const prev = out[out.length - 1];
    if (prev && prev.ticks === p.ticks) {
      if (p.db < prev.db) prev.db = p.db;
      continue;
    }
    out.push({ ...p });
  }
  return out;
}

/** Keyframes for one music clip spanning [start, end]: the curve's points
 * inside the span, plus the curve's value on an edge that falls inside a
 * region's ramps (so the clip starts/ends at the right level). */
export function clipKeyframes(regions: Region[], opts: CurveOptions, span: { start: bigint; end: bigint }): Keyframe[] {
  if (!regions.length || span.end <= span.start) return [];
  const points = duckPoints(regions, opts);
  const inside = (t: bigint) => regions.some((r) => t > r.start - opts.attackTicks && t < r.end + opts.releaseTicks);
  const out: Keyframe[] = [];
  const edge = (t: bigint) => ({ ticks: t, db: round2(valueAt(points, t, opts.baseDb)) });
  if (inside(span.start)) out.push(edge(span.start));
  for (const p of points) if (p.ticks >= span.start && p.ticks <= span.end) out.push({ ticks: p.ticks, db: round2(p.db) });
  if (inside(span.end)) out.push(edge(span.end));
  return out.filter((k, i) => i === 0 || k.ticks !== out[i - 1]!.ticks);
}

/** Speech regions from the complement of silence inside each clip span. */
export function speechFromSilence(spans: Array<{ start: bigint; end: bigint }>, silence: Array<{ start: bigint; end: bigint }>): Region[] {
  const out: Region[] = [];
  for (const sp of spans) {
    const sil = silence
      .filter((s) => s.end > sp.start && s.start < sp.end)
      .map((s) => ({ start: s.start < sp.start ? sp.start : s.start, end: s.end > sp.end ? sp.end : s.end }))
      .sort((a, b) => cmp(a.start, b.start));
    let at = sp.start;
    for (const s of sil) {
      if (s.start > at) out.push({ start: at, end: s.start });
      if (s.end > at) at = s.end;
    }
    if (at < sp.end) out.push({ start: at, end: sp.end });
  }
  return out;
}
