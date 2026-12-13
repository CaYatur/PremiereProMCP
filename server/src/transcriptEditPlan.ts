/**
 * Pure planning for transcript_edit: resolve text addresses (segment index,
 * phrase + occurrence, "from X until Y") against the words of ONE placed
 * instance of a clip, and turn remove / keep_only / reorder operations into
 * sequence ranges plus the transcript text the edit would leave.
 *
 * Errors are thrown with a [CODE] prefix (AMBIGUOUS_PHRASE, PHRASE_NOT_FOUND,
 * SEGMENT_NOT_FOUND, OVERLAPPING_OPS, UNSUPPORTED_OP) and never fall back to
 * a guess.
 *
 * No Premiere access: unit-tested in scripts/test-transcript-edit.mjs.
 */
import { normalizeToken, type PlacedText } from "./transcriptMapping.js";

export type EditOpName = "remove" | "keep_only" | "reorder";

export interface EditOp {
  op: EditOpName;
  segments?: number[];
  phrase?: string;
  occurrence?: number | "all";
  from?: string;
  to?: string;
  targetIndex?: number;
}

export interface Span {
  /** Inclusive word indexes in the instance's word list. */
  first: number;
  last: number;
  opIndex: number;
}

export interface EditRange {
  op: EditOpName;
  startTicks: string;
  endTicks: string;
  text: string;
}

export interface ReorderPlan {
  /** Block that moves: [blockStart, blockEnd). */
  blockStartTicks: string;
  blockEndTicks: string;
  /** Where it goes (a cut point outside the block). */
  destinationTicks: string;
  /** The two adjacent pieces to swap: [p0,p1) and [p1,p2). */
  p0: string;
  p1: string;
  p2: string;
  text: string;
}

export interface EditPlan {
  ranges: EditRange[];
  reorder?: ReorderPlan;
  resultingTranscript: string;
}

const big = (s: string) => BigInt(s);
const minB = (a: bigint, b: bigint) => (a < b ? a : b);
const maxB = (a: bigint, b: bigint) => (a > b ? a : b);
const err = (code: string, msg: string) => new Error(`[${code}] ${msg}`);
const secs = (t: bigint) => (Number(t) / 254016000000).toFixed(2);

function tokens(s: string): string[] {
  return s.split(/\s+/).map(normalizeToken).filter(Boolean);
}

/** All [first,last] word spans where `phrase` is spoken, in time order. */
export function phraseSpans(words: PlacedText[], phrase: string): Array<{ first: number; last: number }> {
  const target = tokens(phrase);
  if (target.length === 0) return [];
  const toks = words.map((w) => normalizeToken(w.text));
  const out: Array<{ first: number; last: number }> = [];
  for (let i = 0; i + target.length <= toks.length; i++) {
    let ok = true;
    for (let j = 0; j < target.length; j++) {
      if (toks[i + j] !== target[j]) {
        ok = false;
        break;
      }
    }
    if (ok) out.push({ first: i, last: i + target.length - 1 });
  }
  return out;
}

function pick<T extends { first: number; last: number }>(
  hits: T[],
  words: PlacedText[],
  phrase: string,
  occurrence: number | "all" | undefined,
): T[] {
  if (hits.length === 0) throw err("PHRASE_NOT_FOUND", `"${phrase}" is not in the transcript of this clip instance.`);
  if (occurrence === "all") return hits;
  if (occurrence === undefined) {
    if (hits.length === 1) return hits;
    const list = hits.map((h, k) => `${k + 1}: ${secs(big(words[h.first]!.sequenceStartTicks))}s`).join(", ");
    throw err("AMBIGUOUS_PHRASE", `"${phrase}" is spoken ${hits.length} times (${list}). Pass occurrence (1-based) or "all".`);
  }
  const h = hits[occurrence - 1];
  if (!h) throw err("PHRASE_NOT_FOUND", `"${phrase}" has only ${hits.length} occurrence(s); occurrence ${occurrence} does not exist.`);
  return [h];
}

/** Resolve one operation's address to word spans. */
export function resolveSpans(words: PlacedText[], op: EditOp, opIndex: number): Span[] {
  const kinds = [op.segments !== undefined, op.phrase !== undefined, op.from !== undefined || op.to !== undefined].filter(Boolean).length;
  if (kinds !== 1) throw err("UNSUPPORTED_OP", `operation ${opIndex + 1}: address it with exactly one of segments, phrase, or from+to.`);
  if (op.segments !== undefined) {
    if (op.segments.length === 0) throw err("UNSUPPORTED_OP", `operation ${opIndex + 1}: segments is empty.`);
    const spans: Span[] = [];
    for (const s of op.segments) {
      let first = -1;
      let last = -1;
      words.forEach((w, i) => {
        if (w.segmentIndex !== s) return;
        if (first < 0) first = i;
        last = i;
      });
      if (first < 0) throw err("SEGMENT_NOT_FOUND", `segment ${s} has no words in the visible part of this clip instance.`);
      spans.push({ first, last, opIndex });
    }
    return spans;
  }
  if (op.phrase !== undefined) {
    return pick(phraseSpans(words, op.phrase), words, op.phrase, op.occurrence).map((h) => ({ ...h, opIndex }));
  }
  if (op.from === undefined || op.to === undefined) throw err("UNSUPPORTED_OP", `operation ${opIndex + 1}: from and to go together.`);
  if (op.occurrence === "all") throw err("UNSUPPORTED_OP", `operation ${opIndex + 1}: occurrence "all" is not supported with from/to.`);
  const starts = pick(phraseSpans(words, op.from), words, op.from, op.occurrence);
  const start = starts[0]!;
  const end = phraseSpans(words, op.to).find((h) => h.first > start.last || (h.first >= start.first && h.last >= start.last && h.first !== start.first));
  if (!end) throw err("PHRASE_NOT_FOUND", `"${op.to}" does not follow "${op.from}" in this clip instance.`);
  return [{ first: start.first, last: end.last, opIndex }];
}

/** Sequence range a removed word span takes: the words plus the pause
 * around them (at most maxExtend per side), keeping padding next to the
 * words that stay. At the ends of the instance it runs to the clip edge. */
export function spanTicks(
  words: PlacedText[],
  first: number,
  last: number,
  bounds: { startTicks: bigint; endTicks: bigint },
  opts: { paddingTicks: bigint; maxExtendTicks: bigint },
): [bigint, bigint] {
  let s = big(words[first]!.sequenceStartTicks);
  let e = big(words[last]!.sequenceEndTicks);
  const prev = words[first - 1];
  const next = words[last + 1];
  s = prev ? minB(s, maxB(big(prev.sequenceEndTicks) + opts.paddingTicks, s - opts.maxExtendTicks)) : maxB(bounds.startTicks, s - opts.maxExtendTicks);
  e = next ? maxB(e, minB(big(next.sequenceStartTicks) - opts.paddingTicks, e + opts.maxExtendTicks)) : minB(bounds.endTicks, e + opts.maxExtendTicks);
  return [s, e];
}

/** Cut point between word i-1 and word i: the middle of the pause. */
export function cutPointBefore(words: PlacedText[], i: number, bounds: { startTicks: bigint; endTicks: bigint }, frameTicks?: bigint): bigint {
  let t: bigint;
  if (i <= 0) t = bounds.startTicks;
  else if (i >= words.length) t = bounds.endTicks;
  else t = (big(words[i - 1]!.sequenceEndTicks) + big(words[i]!.sequenceStartTicks)) / 2n;
  if (frameTicks && frameTicks > 0n && t !== bounds.startTicks && t !== bounds.endTicks) {
    t = ((t + frameTicks / 2n) / frameTicks) * frameTicks;
  }
  return t;
}

export function planTranscriptEdit(
  words: PlacedText[],
  ops: EditOp[],
  bounds: { startTicks: bigint; endTicks: bigint },
  opts: { paddingTicks: bigint; maxExtendTicks: bigint; frameTicks?: bigint },
): EditPlan {
  if (ops.length === 0) throw err("UNSUPPORTED_OP", "operations is empty.");
  const reorders = ops.filter((o) => o.op === "reorder");
  if (reorders.length > 0 && ops.length > 1) {
    throw err("UNSUPPORTED_OP", "reorder runs on its own: send one reorder operation per call (remove/keep_only go in a separate call), because each reorder changes the positions the others refer to.");
  }

  const spans = ops.flatMap((op, i) => resolveSpans(words, op, i));
  // Overlap check across all operations.
  const sorted = spans.slice().sort((a, b) => a.first - b.first);
  for (let k = 1; k < sorted.length; k++) {
    if (sorted[k]!.first <= sorted[k - 1]!.last) {
      const a = sorted[k - 1]!;
      const b = sorted[k]!;
      throw err(
        "OVERLAPPING_OPS",
        `operations ${a.opIndex + 1} and ${b.opIndex + 1} both cover "${words[b.first]!.text}" at ${secs(big(words[b.first]!.sequenceStartTicks))}s. Make the addresses disjoint.`,
      );
    }
  }
  const text = (a: number, b: number) => words.slice(a, b + 1).map((w) => w.text).join(" ");

  if (reorders.length === 1) {
    const op = reorders[0]!;
    if (spans.length !== 1) throw err("UNSUPPORTED_OP", "reorder moves one contiguous block: address a single segment, one phrase occurrence, or one from/to range.");
    if (op.targetIndex === undefined) throw err("UNSUPPORTED_OP", "reorder needs targetIndex: the segment the block goes in front of (or the segment count to move it to the end).");
    const sp = spans[0]!;
    const segIdx = [...new Set(words.map((w) => w.segmentIndex))].filter((x): x is number => x !== undefined).sort((a, b) => a - b);
    let destWord: number;
    if (op.targetIndex > (segIdx[segIdx.length - 1] ?? -1)) destWord = words.length;
    else {
      destWord = words.findIndex((w) => (w.segmentIndex ?? -1) >= op.targetIndex!);
      if (destWord < 0) destWord = words.length;
    }
    if (destWord > sp.first && destWord <= sp.last + 1) {
      throw err("UNSUPPORTED_OP", `targetIndex ${op.targetIndex} is inside or right after the block; nothing would move.`);
    }
    const bs = cutPointBefore(words, sp.first, bounds, opts.frameTicks);
    const be = cutPointBefore(words, sp.last + 1, bounds, opts.frameTicks);
    const d = cutPointBefore(words, destWord, bounds, opts.frameTicks);
    const [p0, p1, p2] = d < bs ? [d, bs, be] : [bs, be, d];
    if (!(p0 < p1 && p1 < p2)) throw err("UNSUPPORTED_OP", "the block or its destination is too short to cut on frame boundaries.");
    const order =
      destWord < sp.first
        ? [...words.slice(0, destWord), ...words.slice(sp.first, sp.last + 1), ...words.slice(destWord, sp.first), ...words.slice(sp.last + 1)]
        : [...words.slice(0, sp.first), ...words.slice(sp.last + 1, destWord), ...words.slice(sp.first, sp.last + 1), ...words.slice(destWord)];
    return {
      ranges: [],
      reorder: {
        blockStartTicks: String(bs),
        blockEndTicks: String(be),
        destinationTicks: String(d),
        p0: String(p0),
        p1: String(p1),
        p2: String(p2),
        text: text(sp.first, sp.last),
      },
      resultingTranscript: order.map((w) => w.text).join(" "),
    };
  }

  const ranges: EditRange[] = [];
  const removed = new Set<number>();
  // remove
  for (const sp of spans) {
    if (ops[sp.opIndex]!.op !== "remove") continue;
    const [s, e] = spanTicks(words, sp.first, sp.last, bounds, opts);
    ranges.push({ op: "remove", startTicks: String(s), endTicks: String(e), text: text(sp.first, sp.last) });
    for (let i = sp.first; i <= sp.last; i++) removed.add(i);
  }
  // keep_only: cut everything in the instance outside the kept spans.
  const kept = spans.filter((sp) => ops[sp.opIndex]!.op === "keep_only").sort((a, b) => a.first - b.first);
  if (kept.length) {
    const keepIdx = new Set<number>();
    for (const sp of kept) for (let i = sp.first; i <= sp.last; i++) keepIdx.add(i);
    let i = 0;
    while (i < words.length) {
      if (keepIdx.has(i) || removed.has(i)) {
        i++;
        continue;
      }
      let j = i;
      while (j + 1 < words.length && !keepIdx.has(j + 1) && !removed.has(j + 1)) j++;
      const prev = words[i - 1];
      const next = words[j + 1];
      // Cut right up to the kept words (minus padding), and to the clip edge at the ends.
      const s = prev ? big(prev.sequenceEndTicks) + opts.paddingTicks : bounds.startTicks;
      const e = next ? big(next.sequenceStartTicks) - opts.paddingTicks : bounds.endTicks;
      if (e > s) ranges.push({ op: "keep_only", startTicks: String(s), endTicks: String(e), text: text(i, j) });
      for (let k = i; k <= j; k++) removed.add(k);
      i = j + 1;
    }
    // Silence before the first / after the last kept word when no word is there.
    const firstKept = kept[0]!.first;
    const lastKept = kept[kept.length - 1]!.last;
    if (firstKept === 0) {
      const e = big(words[0]!.sequenceStartTicks) - opts.paddingTicks;
      if (e > bounds.startTicks) ranges.push({ op: "keep_only", startTicks: String(bounds.startTicks), endTicks: String(e), text: "" });
    }
    if (lastKept === words.length - 1) {
      const s = big(words[words.length - 1]!.sequenceEndTicks) + opts.paddingTicks;
      if (bounds.endTicks > s) ranges.push({ op: "keep_only", startTicks: String(s), endTicks: String(bounds.endTicks), text: "" });
    }
  }
  ranges.sort((a, b) => (big(a.startTicks) < big(b.startTicks) ? -1 : 1));
  return { ranges, resultingTranscript: words.filter((_, i) => !removed.has(i)).map((w) => w.text).join(" ") };
}
