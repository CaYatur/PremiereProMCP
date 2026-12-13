/**
 * Pure beat-grid estimation from an onset-strength envelope
 * (mediaAnalysis.onsetEnvelope). Steps:
 *
 *  1. Remove the local mean (0.5 s window) and keep the rises.
 *  2. Tempo: autocorrelation over the 60-200 BPM lag range, weighted by a
 *     broad prior around 120 BPM (settles half/double-tempo ties), with
 *     parabolic interpolation of the peak.
 *  3. Phase: the offset whose comb of beats collects the most onset energy.
 *  4. Refine: find the onset peak near each predicted beat and fit
 *     time = offset + k * period by weighted least squares (twice). Missing
 *     onsets are simply left out of the fit.
 *  5. Confidence: share of beats with an onset near them, timing jitter,
 *     and how steady the tempo is across ~8 s windows (tempo changes and
 *     free-time music score low).
 *  6. Downbeats: the beat position (of 4) with the strongest accent. This is
 *     a heuristic for 4/4 music and is reported as such.
 *
 * `bpm` and/or `offsetSeconds` override the estimate. All times are media
 * seconds; mapping to the sequence is done by the caller.
 *
 * No Premiere access: unit-tested in scripts/test-beat-grid.mjs.
 */

export interface BeatGridOptions {
  minBpm?: number;
  maxBpm?: number;
  bpm?: number;
  offsetSeconds?: number;
  /** Analyse only this media range (seconds). */
  fromSeconds?: number;
  toSeconds?: number;
}

export interface BeatGrid {
  bpm: number;
  periodSeconds: number;
  /** First beat at or after fromSeconds. */
  offsetSeconds: number;
  confidence: number;
  beats: number[];
  downbeats: number[];
  /** Which beat (0-3) of the first four is the downbeat. */
  downbeatIndex: number;
  source: "estimated" | "user-bpm" | "user-offset" | "user";
  details: { alignment: number; jitter: number; stability: number | null; matchedBeats: number; totalBeats: number; downbeatContrast: number };
}

const clamp = (x: number, a: number, b: number) => (x < a ? a : x > b ? b : x);

function prepare(env: ArrayLike<number>, hop: number): Float64Array {
  const n = env.length;
  const w = Math.max(1, Math.round(0.25 / hop));
  const pre = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) pre[i + 1] = pre[i]! + env[i]!;
  const out = new Float64Array(n);
  let max = 0;
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - w);
    const b = Math.min(n, i + w + 1);
    const mean = (pre[b]! - pre[a]!) / (b - a);
    const v = env[i]! - mean;
    out[i] = v > 0 ? v : 0;
    if (out[i]! > max) max = out[i]!;
  }
  if (max > 0) for (let i = 0; i < n; i++) out[i] = out[i]! / max;
  return out;
}

/** Autocorrelation peak lag (fractional, in frames) within [lo, hi] frames, prior-weighted. */
function tempoLag(e: Float64Array, lo: number, hi: number, hop: number, from = 0, to = e.length): { lag: number; strength: number } {
  const n = to - from;
  let r0 = 0;
  for (let i = from; i < to; i++) r0 += e[i]! * e[i]!;
  if (r0 <= 0 || n <= hi + 2) return { lag: 0, strength: 0 };
  const score = new Float64Array(hi + 2);
  for (let L = Math.max(1, lo - 1); L <= hi + 1; L++) {
    let s = 0;
    for (let i = from; i + L < to; i++) s += e[i]! * e[i + L]!;
    s /= n - L;
    const bpm = 60 / (L * hop);
    const prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 120) / 1.0, 2));
    score[L] = s * prior;
  }
  let best = lo;
  for (let L = lo; L <= hi; L++) if (score[L]! > score[best]!) best = L;
  // Parabolic interpolation.
  const a = score[best - 1] ?? score[best]!;
  const b = score[best]!;
  const c = score[best + 1] ?? score[best]!;
  const d = a - 2 * b + c;
  const off = d !== 0 ? clamp((0.5 * (a - c)) / d, -0.5, 0.5) : 0;
  return { lag: best + off, strength: b / (r0 / n) };
}

/** Value and fractional index of the strongest frame in [a, b]. */
function localPeak(e: Float64Array, a: number, b: number): { idx: number; v: number } {
  a = Math.max(0, Math.floor(a));
  b = Math.min(e.length - 1, Math.ceil(b));
  let best = -1;
  let bv = 0;
  for (let i = a; i <= b; i++) if (e[i]! > bv) {
    bv = e[i]!;
    best = i;
  }
  if (best < 0) return { idx: -1, v: 0 };
  const l = e[best - 1] ?? 0;
  const r = e[best + 1] ?? 0;
  const d = l - 2 * bv + r;
  const off = d !== 0 ? clamp((0.5 * (l - r)) / d, -0.5, 0.5) : 0;
  return { idx: best + off, v: bv };
}

export function estimateBeatGrid(env: ArrayLike<number>, hopSeconds: number, opts: BeatGridOptions = {}): BeatGrid {
  const hop = hopSeconds;
  const total = env.length * hop;
  const fromS = clamp(opts.fromSeconds ?? 0, 0, total);
  const toS = clamp(opts.toSeconds ?? total, fromS, total);
  const e = prepare(env, hop);
  const fromF = Math.floor(fromS / hop);
  const toF = Math.ceil(toS / hop);
  const minBpm = clamp(opts.minBpm ?? 60, 30, 300);
  const maxBpm = clamp(opts.maxBpm ?? 200, minBpm + 1, 320);
  const tOf = (frame: number) => (frame + 0.5) * hop;
  const fOf = (t: number) => t / hop - 0.5;

  // Is there anything rhythmic at all?
  let peaks = 0;
  for (let i = Math.max(1, fromF); i < Math.min(toF, e.length - 1); i++) if (e[i]! > 0.25 && e[i]! >= e[i - 1]! && e[i]! >= e[i + 1]!) peaks++;
  const userGrid = opts.bpm !== undefined && opts.offsetSeconds !== undefined;
  if (peaks < 4 && !userGrid) {
    throw new Error("[NO_ONSETS] No clear onsets in this audio (silence, speech-like or very soft material). Pass bpm and offsetSeconds to set the grid yourself.");
  }

  let period: number;
  let strength = 1;
  if (opts.bpm !== undefined) {
    period = 60 / clamp(opts.bpm, 20, 400);
  } else {
    const lo = Math.max(2, Math.floor(60 / maxBpm / hop));
    const hi = Math.ceil(60 / minBpm / hop);
    const t = tempoLag(e, lo, hi, hop, fromF, toF);
    if (!t.lag) throw new Error("[NO_ONSETS] The audio is too short to find a tempo (needs a few seconds of music).");
    period = t.lag * hop;
    strength = t.strength;
  }

  // Phase: comb sum over candidate offsets.
  let offset: number;
  if (opts.offsetSeconds !== undefined) {
    offset = opts.offsetSeconds;
  } else {
    let best = 0;
    let bestScore = -1;
    for (let phi = 0; phi < period; phi += hop) {
      let s = 0;
      for (let t = fromS + phi; t < toS; t += period) {
        const f = Math.round(fOf(t));
        s += Math.max(e[f] ?? 0, 0.5 * (e[f - 1] ?? 0), 0.5 * (e[f + 1] ?? 0));
      }
      if (s > bestScore) {
        bestScore = s;
        best = phi;
      }
    }
    offset = fromS + best;
  }

  // Refine with the onset peaks near each predicted beat.
  const win = () => Math.min(0.07, period * 0.2);
  const matches = (per: number, off: number) => {
    const out: Array<{ k: number; t: number; w: number }> = [];
    const k0 = Math.ceil((fromS - off) / per);
    for (let k = k0; off + k * per < toS; k++) {
      const t = off + k * per;
      const p = localPeak(e, fOf(t - win()), fOf(t + win()));
      if (p.idx >= 0 && p.v >= 0.2) out.push({ k, t: tOf(p.idx), w: p.v });
    }
    return out;
  };
  const fixedP = opts.bpm !== undefined;
  const fixedO = opts.offsetSeconds !== undefined;
  if (!(fixedP && fixedO)) {
    for (let iter = 0; iter < 3; iter++) {
      const m = matches(period, offset);
      if (m.length < 4) break;
      let sw = 0, sk = 0, st = 0, skk = 0, skt = 0;
      for (const x of m) {
        sw += x.w;
        sk += x.w * x.k;
        st += x.w * x.t;
        skk += x.w * x.k * x.k;
        skt += x.w * x.k * x.t;
      }
      if (!fixedP && !fixedO) {
        const den = sw * skk - sk * sk;
        if (den <= 0) break;
        const P = (sw * skt - sk * st) / den;
        const O = (st - P * sk) / sw;
        if (!(P > 0) || Math.abs(P - period) > period * 0.1) break;
        period = P;
        offset = O;
      } else if (fixedP) {
        offset = (st - period * sk) / sw;
      } else {
        // Offset fixed: slope through it.
        const P = (skt - offset * sk) / skk;
        if (P > 0 && Math.abs(P - period) <= period * 0.1) period = P;
      }
    }
  }

  // Grid over the analysed range, trimmed to where the music plays: no
  // beats in a silent intro or after the last hit (unless the user fixed
  // the grid completely).
  const m = matches(period, offset);
  let kFirst = Math.ceil((fromS - offset) / period - 1e-9);
  let kLast = Math.floor((toS - offset) / period + 1e-9);
  if (!(fixedP && fixedO) && m.length >= 2) {
    kFirst = Math.max(kFirst, m[0]!.k);
    kLast = Math.min(kLast, m[m.length - 1]!.k);
  }
  const beats: number[] = [];
  for (let k = kFirst; k <= kLast; k++) beats.push(Math.round((offset + k * period) * 1e6) / 1e6);

  // Confidence.
  const alignment = beats.length ? Math.min(1, m.length / beats.length) : 0;
  let jitter = 0;
  if (m.length) {
    let s = 0;
    for (const x of m) {
      const d = x.t - (offset + x.k * period);
      s += d * d;
    }
    jitter = Math.sqrt(s / m.length) / period;
  }
  let stability: number | null = null;
  const winF = Math.round(8 / hop);
  if (opts.bpm === undefined && toF - fromF >= 2 * winF) {
    let ok = 0;
    let n = 0;
    const lo = Math.max(2, Math.floor(60 / maxBpm / hop));
    const hi = Math.ceil(60 / minBpm / hop);
    for (let a = fromF; a + winF <= toF; a += Math.round(winF / 2)) {
      const t = tempoLag(e, lo, hi, hop, a, a + winF);
      if (!t.lag) continue;
      n++;
      const L = t.lag * hop;
      if ([period, period / 2, period * 2].some((p) => Math.abs(L - p) <= p * 0.04)) ok++;
    }
    stability = n ? ok / n : null;
  }
  const confidence = clamp(alignment * (1 - clamp(jitter * 4, 0, 1)) * (stability ?? 1) * clamp(strength * 4, 0.25, 1), 0, 1);

  // Downbeat heuristic: strongest accent among the 4 beat positions.
  const acc = [0, 0, 0, 0];
  const cnt = [0, 0, 0, 0];
  beats.forEach((t, i) => {
    const p = localPeak(e, fOf(t - win()), fOf(t + win()));
    acc[i % 4] = (acc[i % 4] ?? 0) + p.v;
    cnt[i % 4] = (cnt[i % 4] ?? 0) + 1;
  });
  const avg = acc.map((a, i) => (cnt[i] ? a / cnt[i]! : 0));
  let di = 0;
  for (let i = 1; i < 4; i++) if (avg[i]! > avg[di]!) di = i;
  const sorted = avg.slice().sort((a, b) => b - a);
  const downbeatContrast = sorted[0]! > 0 ? (sorted[0]! - sorted[1]!) / sorted[0]! : 0;
  const downbeats = beats.filter((_, i) => i % 4 === di);

  const r3 = (x: number) => Math.round(x * 1000) / 1000;
  return {
    bpm: Math.round((60 / period) * 100) / 100,
    periodSeconds: Math.round(period * 1e6) / 1e6,
    offsetSeconds: beats[0] ?? r3(offset),
    confidence: r3(fixedP && fixedO ? 1 : confidence),
    beats,
    downbeats,
    downbeatIndex: di,
    source: fixedP && fixedO ? "user" : fixedP ? "user-bpm" : fixedO ? "user-offset" : "estimated",
    details: { alignment: r3(alignment), jitter: r3(jitter), stability: stability === null ? null : r3(stability), matchedBeats: m.length, totalBeats: beats.length, downbeatContrast: r3(downbeatContrast) },
  };
}

/** Beats in [a, b] snapped to the nearest frame, in sequence ticks, for one
 * placed instance of the music: seq = start + (media - in) * timelineLen / sourceLen. */
export function beatsToSequence(
  beatsSeconds: number[],
  clip: { startTicks: string; endTicks: string; inPointTicks: string; outPointTicks?: string },
  frameTicks?: bigint,
): bigint[] {
  const TPS = 254016000000;
  const start = BigInt(clip.startTicks);
  const end = BigInt(clip.endTicks);
  const inP = BigInt(clip.inPointTicks);
  const outP = clip.outPointTicks ? BigInt(clip.outPointTicks) : inP + (end - start);
  const tl = end - start;
  const src = outP - inP;
  if (tl <= 0n || src <= 0n) return [];
  const out: bigint[] = [];
  for (const b of beatsSeconds) {
    const m = BigInt(Math.round(b * TPS));
    if (m < inP || m > outP) continue;
    let t = start + ((m - inP) * tl) / src;
    if (frameTicks && frameTicks > 0n) t = ((t + frameTicks / 2n) / frameTicks) * frameTicks;
    if (t < start || t > end) continue;
    if (out.length && out[out.length - 1] === t) continue;
    out.push(t);
  }
  return out;
}
