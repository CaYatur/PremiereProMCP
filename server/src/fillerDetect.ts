/**
 * Pure detection of filler words, stutters and retakes in a word-level
 * transcript that is already mapped to sequence time
 * (transcriptMapping.mapTranscriptToSequence(..., "words")).
 *
 * Matching is on whole normalized tokens only (case, accents and punctuation
 * ignored), so "uhm" never matches inside "human". Each instance of the clip
 * is scanned on its own. A removed run of words becomes one range that also
 * takes the pause around it, up to `maxExtendTicks` per side, while keeping
 * `paddingTicks` of audio next to the words that stay.
 *
 * Premiere's own Speech to Text often leaves fillers out of the transcript
 * (Adobe lists this as a known issue on 26.2-27.0): what is not in the
 * transcript can't be found here. Words that Premiere tags as fillers are
 * picked up as well as the word list.
 *
 * No Premiere access: unit-tested in scripts/test-transcript-edit.mjs.
 */
import { normalizeToken, type PlacedText } from "./transcriptMapping.js";

export type CutReason = "filler" | "stutter" | "retake";

/** Hesitation sounds only. Real words that are often used as fillers ("like",
 * "yani", "şey") are left out on purpose: cutting them changes meaning. Pass
 * `words` to use your own list. */
export const DEFAULT_FILLERS: Record<string, string[]> = {
  en: ["um", "umm", "uh", "uhh", "uhm", "erm", "er", "ah", "ahh", "hmm", "hm", "mm", "mmm", "mhm"],
  tr: ["ıı", "ııı", "ıh", "ım", "ımm", "eee", "ee", "eh", "ehm", "hı", "hıı", "hmm", "hm", "aa", "aaa"],
};

/** Back-to-back repeats that are normal speech, not stutters. Turkish
 * reduplication ("yavaş yavaş") is long-word and is never flagged anyway;
 * these are the short ones. */
export const DEFAULT_STUTTER_EXCEPTIONS: Record<string, string[]> = {
  en: ["that", "had", "is", "very", "no", "bye", "so"],
  tr: ["ara", "yan", "tek", "bir", "iki", "üç", "dört", "beş", "sık", "az", "çok", "pek", "evet", "hayır", "tamam", "yok", "var"],
};

export function languageKey(lang: string | undefined): string {
  const k = (lang ?? "").toLowerCase().split(/[-_]/)[0] ?? "";
  return k || "en";
}

export interface DetectOptions {
  /** Phrases to treat as fillers; each may be several words. */
  fillers: string[];
  stutterExceptions: string[];
  includeFillers: boolean;
  includeStutters: boolean;
  includeRetakes: boolean;
  retakeWindowTicks: bigint;
  retakeMinWords: number;
  /** A retake must start at a segment start or after at least this pause. */
  restartPauseTicks: bigint;
  /** Max gap between two words for them to count as a stutter. */
  stutterGapTicks: bigint;
  paddingTicks: bigint;
  maxExtendTicks: bigint;
  /** Only words of this speaker (id) are candidates; others are kept. */
  speaker?: string;
}

export interface DetectedRange {
  instance: number;
  trackType?: string;
  trackIndex?: number;
  clipIndex: number;
  startTicks: string;
  endTicks: string;
  reason: CutReason;
  reasons: CutReason[];
  text: string;
}

const big = (s: string) => BigInt(s);
const maxB = (a: bigint, b: bigint) => (a > b ? a : b);
const minB = (a: bigint, b: bigint) => (a < b ? a : b);

function phraseTokens(p: string): string[] {
  return p.split(/\s+/).map(normalizeToken).filter(Boolean);
}

/** Validate a user word list: at most 200 phrases, 1-5 words, 40 chars each. */
export function validateWordList(list: string[] | undefined, what: string): string[] | undefined {
  if (list === undefined) return undefined;
  if (list.length > 200) throw new Error(`[INVALID_PARAMS] ${what}: at most 200 entries (got ${list.length}).`);
  const out: string[] = [];
  for (const raw of list) {
    const s = String(raw).trim();
    if (!s) continue;
    if (s.length > 40) throw new Error(`[INVALID_PARAMS] ${what}: "${s.slice(0, 20)}…" is longer than 40 characters.`);
    const n = phraseTokens(s).length;
    if (n === 0) continue;
    if (n > 5) throw new Error(`[INVALID_PARAMS] ${what}: "${s}" has more than 5 words.`);
    out.push(s);
  }
  return out;
}

export function detectCuts(words: PlacedText[], opts: DetectOptions): DetectedRange[] {
  const byInstance = new Map<number, PlacedText[]>();
  for (const w of words) {
    const l = byInstance.get(w.instance) ?? [];
    l.push(w);
    byInstance.set(w.instance, l);
  }
  const fillers = opts.fillers.map(phraseTokens).filter((t) => t.length > 0).sort((a, b) => b.length - a.length);
  const exceptions = new Set(opts.stutterExceptions.map(normalizeToken).filter(Boolean));
  const out: DetectedRange[] = [];

  for (const [instance, listRaw] of byInstance) {
    const list = listRaw.slice().sort((a, b) => (big(a.sequenceStartTicks) < big(b.sequenceStartTicks) ? -1 : 1));
    const toks = list.map((w) => normalizeToken(w.text));
    const n = list.length;
    const mark: Array<Set<CutReason>> = list.map(() => new Set<CutReason>());
    const eligible = (i: number) => !!toks[i] && (opts.speaker === undefined || list[i]!.speaker === opts.speaker);
    const gapBefore = (i: number) => (i === 0 ? null : big(list[i]!.sequenceStartTicks) - big(list[i - 1]!.sequenceEndTicks));

    if (opts.includeFillers) {
      for (let i = 0; i < n; i++) {
        if (!eligible(i)) continue;
        if ((list[i]!.tags ?? []).some((t) => /filler/i.test(t))) {
          mark[i]!.add("filler");
          continue;
        }
        for (const f of fillers) {
          if (i + f.length > n) continue;
          let ok = true;
          for (let j = 0; j < f.length; j++) {
            if (toks[i + j] !== f[j] || !eligible(i + j)) {
              ok = false;
              break;
            }
          }
          if (!ok) continue;
          for (let j = 0; j < f.length; j++) mark[i + j]!.add("filler");
          i += f.length - 1;
          break;
        }
      }
    }

    if (opts.includeStutters) {
      for (let i = 0; i + 1 < n; i++) {
        if (!eligible(i) || !eligible(i + 1)) continue;
        const gap = gapBefore(i + 1) ?? 0n;
        if (gap > opts.stutterGapTicks) continue;
        const a = toks[i]!;
        const b = toks[i + 1]!;
        const sameWord = a === b && !exceptions.has(a);
        // "th- the": a cut-off word written with a trailing dash.
        const cutOff = /[-‐‑–—]$/.test(list[i]!.text.trim()) && b.startsWith(a) && a.length < b.length;
        if (sameWord || cutOff) mark[i]!.add("stutter"); // the LAST repetition stays
      }
    }

    if (opts.includeRetakes) {
      const m = Math.max(2, opts.retakeMinWords);
      let i = 0;
      while (i + 2 * m <= n) {
        const isRestart = i === 0 || list[i]!.segmentIndex !== list[i - 1]!.segmentIndex || (gapBefore(i) ?? 0n) >= opts.restartPauseTicks;
        let found = -1;
        if (isRestart && eligible(i)) {
          for (let j = i + m; j + m <= n; j++) {
            if (big(list[j]!.sequenceStartTicks) - big(list[i]!.sequenceStartTicks) > opts.retakeWindowTicks) break;
            let ok = true;
            for (let k = 0; k < m; k++) {
              if (toks[i + k] !== toks[j + k] || !eligible(i + k) || !eligible(j + k)) {
                ok = false;
                break;
              }
            }
            if (ok) {
              found = j;
              break;
            }
          }
        }
        if (found > 0) {
          // Keep the later take: drop everything from the first take's start
          // up to where the repeat begins.
          for (let k = i; k < found; k++) if (eligible(k)) mark[k]!.add("retake");
          i = found;
        } else {
          i++;
        }
      }
    }

    // Contiguous marked words -> one range each.
    let k = 0;
    while (k < n) {
      if (mark[k]!.size === 0) {
        k++;
        continue;
      }
      let e = k;
      while (e + 1 < n && mark[e + 1]!.size > 0) e++;
      const reasons: CutReason[] = [];
      for (let x = k; x <= e; x++) for (const r of mark[x]!) if (!reasons.includes(r)) reasons.push(r);
      const first = list[k]!;
      const last = list[e]!;
      let s = big(first.sequenceStartTicks);
      let t = big(last.sequenceEndTicks);
      const prev = k > 0 ? list[k - 1] : undefined;
      const next = e + 1 < n ? list[e + 1] : undefined;
      if (prev) s = minB(s, maxB(big(prev.sequenceEndTicks) + opts.paddingTicks, s - opts.maxExtendTicks));
      if (next) t = maxB(t, minB(big(next.sequenceStartTicks) - opts.paddingTicks, t + opts.maxExtendTicks));
      out.push({
        instance,
        trackType: first.trackType,
        trackIndex: first.trackIndex,
        clipIndex: first.clipIndex,
        startTicks: String(s),
        endTicks: String(t),
        reason: reasons.includes("retake") ? "retake" : reasons.includes("stutter") ? "stutter" : "filler",
        reasons,
        text: list.slice(k, e + 1).map((w) => w.text).join(" "),
      });
      k = e + 1;
    }
  }
  out.sort((a, b) => (big(a.startTicks) < big(b.startTicks) ? -1 : 1));
  return out;
}
