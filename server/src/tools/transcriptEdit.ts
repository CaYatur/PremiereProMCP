import { z } from "zod";
import { defineTool } from "../toolDefinition.js";
import type { RelayClient } from "../relayClient.js";
import { loadTranscript } from "./transcript.js";
import { listPlacedClips } from "./workflow.js";
import { mapTranscriptToSequence, type ParsedTranscript, type PlacedText } from "../transcriptMapping.js";
import { DEFAULT_FILLERS, DEFAULT_STUTTER_EXCEPTIONS, detectCuts, languageKey, validateWordList } from "../fillerDetect.js";
import { findClip, layoutSeed, planRangeCuts, type RangeIn, type RangePlan } from "../rangeCuts.js";
import { applyCutPlan, editPacer } from "../cutApply.js";
import { planTranscriptEdit, type EditOp, type ReorderPlan } from "../transcriptEditPlan.js";
import { detectSilenceInFile, findFfmpeg, secondsToTicks } from "../mediaAnalysis.js";
import { mapSourceRegionsToSequence, sameMediaPath, type PlacedClip } from "../silenceMapping.js";
import { planSilenceCuts } from "../silenceCut.js";
import { createHash } from "node:crypto";

// Text-based editing on Premiere's own transcript (UXP Transcript API):
// workflow_cut_fillers (#12) and transcript_edit (#13). Both are two-step:
// a dry run returns the plan and a planToken, and only a second call with
// confirm: true and the same token edits the timeline.

type Ctx = { relay: RelayClient };
const TICKS_PER_SECOND = 254016000000;
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const sec = (t: string | bigint) => round3(Number(BigInt(t)) / TICKS_PER_SECOND);
const ticks = (s: number) => BigInt(secondsToTicks(s));

const source = {
  sequenceId: z.string().optional(),
  mediaPath: z.string().optional().describe("Absolute path of the spoken media. Its clips in the sequence are found by path."),
  projectItemId: z.string().optional().describe("Project item id (project_list_items); alternative to mediaPath."),
  transcribe: z
    .boolean()
    .optional()
    .default(false)
    .describe("If the clip has no transcript yet, run Premiere's Speech to Text on it first (can take a while)."),
  language: z.string().optional().describe('Transcription language when transcribe is true, and the default word lists ("en", "tr", ...).'),
};

async function frameTicksOf(ctx: Ctx, sequenceId: string | undefined): Promise<bigint | undefined> {
  try {
    const st = (await ctx.relay.call("sequence.getSettings", sequenceId ? { sequenceId } : {})) as { timebaseTicksPerFrame?: string };
    return st?.timebaseTicksPerFrame ? BigInt(st.timebaseTicksPerFrame) : undefined;
  } catch {
    return undefined;
  }
}

/** loadTranscript with the documented error codes. */
async function loadOrExplain(ctx: Ctx, p: { sequenceId?: string; mediaPath?: string; projectItemId?: string; transcribe?: boolean; language?: string }) {
  if (!p.mediaPath && !p.projectItemId) throw new Error("[INVALID_PARAMS] Pass mediaPath or projectItemId.");
  try {
    return await loadTranscript(ctx, p);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/no transcript/i.test(msg)) {
      throw new Error(
        "[NO_TRANSCRIPT] This clip has no Premiere transcript yet. Transcribe it in Premiere's Text panel, or call again with transcribe: true.",
      );
    }
    if (/isn't in the sequence/i.test(msg)) throw new Error(`[CLIP_NOT_IN_SEQUENCE] ${msg}`);
    throw e;
  }
}

/** Cuts are planned from one half and applied to both, so a video and an
 * audio piece of the media that overlap must share start, end and in point.
 * Otherwise (a split that stopped halfway, or a J/L cut) cutting would push
 * them further apart. */
function requireAlignedHalves(clips: PlacedClip[]) {
  const key = (c: PlacedClip) => `${c.startTicks}:${c.endTicks}:${c.inPointTicks}`;
  for (const c of clips) {
    const others = clips.filter((o) => o.trackType !== c.trackType);
    if (others.some((o) => key(o) === key(c))) continue;
    const hit = others.find((o) => BigInt(o.startTicks ?? "0") < BigInt(c.endTicks ?? "0") && BigInt(o.endTicks ?? "0") > BigInt(c.startTicks ?? "0"));
    if (!hit) continue; // video-only or audio-only use of the media
    const at = (x: PlacedClip) => `${x.trackType} ${sec(x.startTicks ?? "0")}-${sec(x.endTicks ?? "0")}s`;
    throw new Error(`[AV_OUT_OF_SYNC] The video and audio of this media don't line up (${at(c)}, ${at(hit)}). Nothing was changed. Undo a half-finished cut, or line the two up, then run the dry run again.`);
  }
}

function wordsFor(transcript: ParsedTranscript, clips: PlacedClip[], mediaPath: string | undefined, projectItemId: string) {
  // Prefer the project item id: it also matches clips whose path can't be read.
  const own = clips.filter((c) => (c as PlacedClip & { projectItemId?: string }).projectItemId === projectItemId);
  const scope = own.length ? own : mediaPath ? clips.filter((c) => sameMediaPath(c.mediaFilePath, mediaPath)) : [];
  if (!scope.length) throw new Error("[CLIP_NOT_IN_SEQUENCE] No clip of this media is in the sequence.");
  requireAlignedHalves(scope);
  return { scope, mapped: mapTranscriptToSequence(transcript, scope, undefined, "words") };
}

function resolveSpeaker(transcript: ParsedTranscript, speaker: string | undefined): string | undefined {
  if (speaker === undefined) return undefined;
  const s = speaker.trim().toLowerCase();
  const hit = transcript.speakers.find((x) => x.id.toLowerCase() === s || (x.name ?? "").toLowerCase() === s);
  if (!hit) {
    const known = transcript.speakers.map((x) => (x.name ? `${x.id} (${x.name})` : x.id)).join(", ") || "none";
    throw new Error(`[INVALID_PARAMS] Speaker "${speaker}" is not in this transcript. Speakers: ${known}.`);
  }
  return hit.id;
}

function staleRefusal(planToken: string | undefined) {
  return new Error(
    `[STALE_PLAN] ${planToken ? "planToken does not match the current plan (the timeline, the transcript or the settings changed since the dry run, or the token is wrong)" : "planToken is missing"}. Nothing was changed. Run the dry run again with the same settings, review it, then confirm with the token it returns.`,
  );
}

/** "filler", "filler+stutter"... from merged reason lists. */
const reasonOf = (rs: string[]) => [...new Set(rs.flatMap((x) => x.split("+")))].sort().join("+");

function summarize(plan: RangePlan) {
  return plan.ranges
    .slice()
    .reverse()
    .map((r) => ({
      startSeconds: sec(r.startTicks),
      endSeconds: sec(r.endTicks),
      seconds: sec(r.durationTicks),
      reason: reasonOf(r.reasons),
      ...(r.text ? { text: r.text } : {}),
    }));
}

async function addPlanMarkers(ctx: Ctx, sequenceId: string | undefined, plan: RangePlan) {
  const pace = editPacer();
  let added = 0;
  const errors: string[] = [];
  for (const r of plan.ranges.slice().reverse()) {
    await pace();
    try {
      await ctx.relay.call("marker.add", {
        sequenceId,
        atTicks: r.startTicks,
        durationTicks: r.durationTicks,
        name: `PPMCP cut: ${reasonOf(r.reasons)}`,
        comments: (r.text ?? "").slice(0, 200),
      });
      added++;
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
      if (errors.length >= 3) break;
    }
  }
  return { added, errors };
}

const opSchema = z.object({
  op: z.enum(["remove", "keep_only", "reorder"]),
  segments: z.array(z.number().int().min(0)).max(500).optional().describe("Segment indexes (transcript_get, level segments)."),
  phrase: z.string().min(1).max(300).optional().describe("Words as spoken; case and punctuation are ignored."),
  occurrence: z.union([z.number().int().min(1), z.literal("all")]).optional().describe('Which occurrence of phrase/from (1-based), or "all". Required when the phrase is spoken more than once.'),
  from: z.string().min(1).max(300).optional().describe("Start of a from/to range (inclusive)."),
  to: z.string().min(1).max(300).optional().describe("End of a from/to range (inclusive); the first match after from."),
  targetIndex: z.number().int().min(0).optional().describe("reorder only: move the block in front of this segment index; a number past the last segment moves it to the end."),
});

/** Every placed item that is one of the linked halves of a piece. */
function piecesAt(clips: PlacedClip[], host: PlacedClip, s: bigint, e: bigint): PlacedClip[] {
  const pid = (host as PlacedClip & { projectItemId?: string }).projectItemId;
  return clips.filter(
    (c) =>
      c.startTicks !== undefined &&
      c.endTicks !== undefined &&
      BigInt(c.startTicks) === s &&
      BigInt(c.endTicks) === e &&
      (pid ? (c as PlacedClip & { projectItemId?: string }).projectItemId === pid : sameMediaPath(c.mediaFilePath, host.mediaFilePath)),
  );
}

const trackKey = (c: { trackType?: string; trackIndex?: number }) => `${c.trackType}:${c.trackIndex}`;

/** Swap two adjacent pieces [p0,p1) and [p1,p2) of one clip instance (and
 * its linked halves): split at the three points, copy the first piece to
 * empty space after the end of the sequence (overwrite clone, never
 * insert), lift the first piece, move the second piece left into the gap,
 * then move the copy into place. The layout is checked after every step and
 * the work stops at the first mismatch. */
async function applyReorder(ctx: Ctx, sequenceId: string | undefined, host: PlacedClip, r: ReorderPlan, frameTicks: bigint | undefined) {
  const pace = editPacer();
  const p0 = BigInt(r.p0);
  const p1 = BigInt(r.p1);
  const p2 = BigInt(r.p2);
  const lenA = p1 - p0;
  const lenB = p2 - p1;
  const steps: string[] = [];
  const fail = (step: string, why: string): never => {
    throw new Error(
      `[REORDER_FAILED] Stopped at "${step}": ${why}. Steps done: ${steps.join(", ") || "none"}. Use Edit > Undo in Premiere to go back (one or more undo steps per completed step).`,
    );
  };
  const hostTrack = { trackType: host.trackType, trackIndex: host.trackIndex };

  // 1. Splits, latest first, on the host track (clip.split splits linked halves too).
  for (const at of [p2, p1, p0]) {
    const list = (await ctx.relay.call("clip.list", { sequenceId, ...hostTrack })) as PlacedClip[];
    const c = list.find((x) => BigInt(x.startTicks ?? "0") < at && BigInt(x.endTicks ?? "0") > at);
    if (!c) continue; // already an edit point (clip head/tail)
    await pace();
    try {
      await ctx.relay.call("clip.split", { sequenceId, ...hostTrack, clipIndex: c.clipIndex, atTicks: String(at) });
    } catch (e) {
      fail(`split at ${sec(at)}s`, e instanceof Error ? e.message : String(e));
    }
    steps.push(`split at ${sec(at)}s`);
  }

  let all = await listPlacedClips(ctx, sequenceId);
  const hostA = all.find((c) => trackKey(c) === trackKey(hostTrack) && BigInt(c.startTicks ?? "-1") === p0 && BigInt(c.endTicks ?? "-1") === p1);
  const hostB = all.find((c) => trackKey(c) === trackKey(hostTrack) && BigInt(c.startTicks ?? "-1") === p1 && BigInt(c.endTicks ?? "-1") === p2);
  if (!hostA || !hostB) fail("check pieces", "the two pieces are not where the splits should have left them");
  const piecesA = piecesAt(all, hostA!, p0, p1);
  const piecesB = piecesAt(all, hostB!, p1, p2);
  const tracks = [...new Set([...piecesA, ...piecesB].map(trackKey))];
  if (piecesA.map(trackKey).sort().join() !== piecesB.map(trackKey).sort().join()) {
    fail("check pieces", "the linked audio/video halves of the two pieces are not on the same tracks");
  }

  // 2. Copy piece A past the end of everything.
  let tail = all.reduce((m, c) => (c.endTicks && BigInt(c.endTicks) > m ? BigInt(c.endTicks) : m), 0n);
  if (frameTicks && frameTicks > 0n) tail = ((tail + frameTicks - 1n) / frameTicks) * frameTicks;
  tail += frameTicks && frameTicks > 0n ? frameTicks * 10n : BigInt(TICKS_PER_SECOND);
  await pace();
  try {
    await ctx.relay.call("clip.clone", { sequenceId, ...hostTrack, clipIndex: hostA!.clipIndex, offsetTicks: String(tail - p0) });
  } catch (e) {
    fail("copy first piece", e instanceof Error ? e.message : String(e));
  }
  steps.push("copy first piece");
  all = await listPlacedClips(ctx, sequenceId);
  for (const k of tracks) {
    if (!all.some((c) => trackKey(c) === k && BigInt(c.startTicks ?? "-1") === tail && BigInt(c.endTicks ?? "-1") === tail + lenA)) {
      fail("copy first piece", `no copy found on ${k}`);
    }
  }

  // 3. Lift piece A (clip.lift takes the linked halves).
  const a = all.find((c) => trackKey(c) === trackKey(hostTrack) && BigInt(c.startTicks ?? "-1") === p0 && BigInt(c.endTicks ?? "-1") === p1);
  if (!a) fail("lift first piece", "first piece not found");
  await pace();
  try {
    await ctx.relay.call("clip.lift", { sequenceId, ...hostTrack, clipIndex: a!.clipIndex });
  } catch (e) {
    fail("lift first piece", e instanceof Error ? e.message : String(e));
  }
  steps.push("lift first piece");
  all = await listPlacedClips(ctx, sequenceId);
  for (const k of tracks) {
    if (all.some((c) => trackKey(c) === k && BigInt(c.startTicks ?? "-1") < p1 && BigInt(c.endTicks ?? "-1") > p0)) {
      fail("lift first piece", `${k} still has an item between ${sec(p0)}s and ${sec(p1)}s`);
    }
  }

  // 4./5. Move piece B left into the gap, then the copy after it. Each track's
  // item is moved only if it isn't already there, so this works whether or
  // not Premiere moves linked halves together.
  const moveAll = async (label: string, from: bigint, len: bigint, to: bigint) => {
    for (const k of tracks) {
      all = await listPlacedClips(ctx, sequenceId);
      if (all.some((c) => trackKey(c) === k && BigInt(c.startTicks ?? "-1") === to && BigInt(c.endTicks ?? "-1") === to + len)) continue;
      const it = all.find((c) => trackKey(c) === k && BigInt(c.startTicks ?? "-1") === from && BigInt(c.endTicks ?? "-1") === from + len);
      if (!it) fail(label, `item on ${k} not found at ${sec(from)}s`);
      await pace();
      try {
        await ctx.relay.call("clip.move", { sequenceId, trackType: it!.trackType, trackIndex: it!.trackIndex, clipIndex: it!.clipIndex, newStartTicks: String(to) });
      } catch (e) {
        fail(label, e instanceof Error ? e.message : String(e));
      }
    }
    all = await listPlacedClips(ctx, sequenceId);
    for (const k of tracks) {
      if (!all.some((c) => trackKey(c) === k && BigInt(c.startTicks ?? "-1") === to && BigInt(c.endTicks ?? "-1") === to + len)) {
        fail(label, `item on ${k} did not land at ${sec(to)}s`);
      }
    }
    steps.push(label);
  };
  await moveAll("move second piece", p1, lenB, p0);
  await moveAll("move copy into place", tail, lenA, p0 + lenB);
  return { steps, movedSeconds: sec(r.blockEndTicks) - sec(r.blockStartTicks) };
}

export const transcriptEditTools = [
  defineTool({
    name: "workflow_cut_fillers",
    title: "Cut filler words, stutters and retakes (dry run, then confirm)",
    description:
      "Remove hesitation sounds (um, uh, ıı, eee...), stutters (\"the the\", \"th- the\") and, if asked, retakes (a restarted sentence: the last take is kept) using Premiere's own word-level transcript. Step 1 (confirm omitted): returns the PLAN (every range with its reason and words, total seconds) and a planToken; nothing changes, and addMarkers: true marks each range on the timeline for review. Step 2: same settings plus confirm: true and the planToken; it re-plans, refuses if anything changed, then ripple-deletes each range from the end backward (the clip and its linked audio/video). Each range is all or nothing on both: if Premiere rejects an edit it is tried again for up to 5 minutes, then the range is put back and the run stops, so a confirm can take minutes. Premiere's ripple also moves later clips on other tracks earlier by the same time; a clip that spans a cut (a music bed) stays where it is. A range with nothing after it on the track is lifted, so other tracks don't move for it. Words are matched whole, so \"uhm\" never matches inside \"human\". Premiere's Speech to Text often leaves fillers out of the transcript; includeSilence: true also cuts the pauses (ffmpeg). Errors: [NO_TRANSCRIPT], [CLIP_NOT_IN_SEQUENCE], [AV_OUT_OF_SYNC], [STALE_PLAN].",
    inputSchema: {
      ...source,
      words: z.array(z.string()).max(200).optional().describe("Your own filler list (1-5 words each). Default: hesitation sounds for the language."),
      includeFillers: z.boolean().optional().default(true),
      includeStutters: z.boolean().optional().default(true),
      includeRetakes: z.boolean().optional().default(false).describe("Find restarted sentences and keep only the last take. Review the dry run: it can be wrong."),
      stutterExceptions: z.array(z.string()).max(200).optional().describe('Words whose doubling is normal speech (default list per language, e.g. "very very", "bir bir").'),
      retakeWindowSeconds: z.number().min(1).max(120).optional().default(20),
      retakeMinWords: z.number().int().min(2).max(10).optional().default(3),
      paddingSeconds: z.number().min(0).max(1).optional().default(0.04).describe("Audio kept next to the words that stay."),
      maxExtendSeconds: z.number().min(0).max(2).optional().default(0.3).describe("How far a cut may run into the pause on each side."),
      minCutSeconds: z.number().min(0).max(5).optional().default(0.08),
      speaker: z.string().optional().describe("Only cut this speaker's words (speaker id or name from the transcript)."),
      includeSilence: z.boolean().optional().default(false).describe("Also cut pauses found by ffmpeg (needs mediaPath and ffmpeg)."),
      silenceNoiseDb: z.number().optional().default(-30),
      silenceMinSeconds: z.number().min(0.1).optional().default(0.6),
      addMarkers: z.boolean().optional().default(false).describe("Dry run only: add a marker on each planned range."),
      maxRanges: z.number().int().min(1).max(2000).optional().default(500),
      confirm: z.boolean().optional().default(false),
      planToken: z.string().optional(),
    },
    handler: async (p, ctx) => {
      const lang = languageKey(p.language);
      const custom = validateWordList(p.words, "words");
      const exceptions = validateWordList(p.stutterExceptions, "stutterExceptions");
      const t = await loadOrExplain(ctx, p);
      const { mapped, scope } = wordsFor(t.transcript, t.clips, t.mediaPath, t.projectItemId);
      const speakerId = resolveSpeaker(t.transcript, p.speaker);
      const frameTicks = await frameTicksOf(ctx, p.sequenceId);
      const detected = detectCuts(mapped.items, {
        fillers: custom ?? DEFAULT_FILLERS[lang] ?? DEFAULT_FILLERS.en!,
        stutterExceptions: exceptions ?? DEFAULT_STUTTER_EXCEPTIONS[lang] ?? [],
        includeFillers: p.includeFillers,
        includeStutters: p.includeStutters,
        includeRetakes: p.includeRetakes,
        retakeWindowTicks: ticks(p.retakeWindowSeconds),
        retakeMinWords: p.retakeMinWords,
        restartPauseTicks: ticks(0.35),
        stutterGapTicks: ticks(0.6),
        paddingTicks: ticks(p.paddingSeconds),
        maxExtendTicks: ticks(p.maxExtendSeconds),
        speaker: speakerId,
      });
      const input: RangeIn[] = detected.map((d) => ({
        startTicks: d.startTicks,
        endTicks: d.endTicks,
        trackType: d.trackType,
        trackIndex: d.trackIndex,
        clipIndex: d.clipIndex,
        reason: d.reasons.slice().sort().join("+"),
        text: d.text,
      }));
      const notes: string[] = [];
      if (p.includeSilence) {
        if (!t.mediaPath || !findFfmpeg()) {
          notes.push("includeSilence skipped: it needs the media file path and ffmpeg.");
        } else {
          const det = detectSilenceInFile(t.mediaPath, { noiseDb: p.silenceNoiseDb, minDuration: p.silenceMinSeconds });
          const { mapped: regions } = mapSourceRegionsToSequence(det.regions, scope, t.mediaPath);
          const sil = planSilenceCuts(regions, scope, {
            frameTicks,
            paddingTicks: ticks(Math.max(p.paddingSeconds, 0.1)),
            minCutTicks: ticks(Math.max(p.minCutSeconds, 0.2)),
            tokenSeed: "",
          });
          for (const c of sil.cuts) input.push({ startTicks: c.startTicks, endTicks: c.endTicks, trackType: c.trackType, trackIndex: c.trackIndex, clipIndex: c.clipIndex, reason: "silence" });
        }
      }
      const plan = planRangeCuts(input, scope, {
        minCutTicks: ticks(p.minCutSeconds),
        frameTicks,
        tokenSeed: JSON.stringify([
          "fillers",
          p.sequenceId ?? "active",
          t.projectItemId,
          lang,
          custom,
          exceptions,
          p.includeFillers,
          p.includeStutters,
          p.includeRetakes,
          p.retakeWindowSeconds,
          p.retakeMinWords,
          p.paddingSeconds,
          p.maxExtendSeconds,
          p.minCutSeconds,
          speakerId,
          p.includeSilence,
          p.silenceNoiseDb,
          p.silenceMinSeconds,
          layoutSeed(t.clips),
        ]),
      });
      if (plan.ranges.length > p.maxRanges) {
        throw new Error(`[TOO_MANY_RANGES] The plan has ${plan.ranges.length} ranges (maxRanges ${p.maxRanges}). Narrow it (speaker, includeRetakes: false, a shorter word list) or raise maxRanges.`);
      }
      const total = sec(plan.totalRemovedTicks);
      const ranges = summarize(plan);
      const counts = plan.ranges.reduce<Record<string, number>>((m, r) => {
        for (const x of new Set(r.reasons.flatMap((y) => y.split("+")))) m[x] = (m[x] ?? 0) + 1;
        return m;
      }, {});
      if (!mapped.items.length) notes.push("The transcript has no words in the visible part of this media's clips.");
      if (p.includeFillers && !custom && !((counts.filler ?? 0) > 0)) {
        notes.push("No filler words were found. Premiere's Speech to Text often leaves them out of the transcript; includeSilence: true cuts the pauses instead.");
      }

      if (!p.confirm) {
        const markers = p.addMarkers && plan.ranges.length ? await addPlanMarkers(ctx, p.sequenceId, plan) : undefined;
        return {
          text: `Filler cut PLAN (nothing cut): ${plan.ranges.length} range(s), ${total}s in total (${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}).${markers ? ` ${markers.added} review marker(s) added.` : ""} To apply, call again with the same settings plus confirm: true and planToken "${plan.token}".`,
          data: { dryRun: true, planToken: plan.token, ranges, totalSecondsRemoved: total, counts, skipped: plan.skipped.length, transcribed: t.transcribed, notes, ...(markers ? { markers } : {}) },
        };
      }
      if (!p.planToken || p.planToken !== plan.token) throw staleRefusal(p.planToken);
      const { results, done, removedSeconds } = await applyCutPlan(
        ctx,
        p.sequenceId,
        plan.ranges.map((r) => ({ trackType: r.trackType, trackIndex: r.trackIndex, startTicks: r.startTicks, endTicks: r.endTicks, reason: reasonOf(r.reasons) })),
        { onProgress: (n, all) => console.error(`[ppmcp-server] workflow_cut_fillers: ${n}/${all} range(s) cut`) },
      );
      return {
        text: `Filler cut applied: ${done}/${plan.ranges.length} range(s) ripple-deleted, ~${removedSeconds}s removed.${done < plan.ranges.length ? " Stopped at the first failure; its error in results says what to do next." : ""} Undo with Edit > Undo (about 5 steps per cut).`,
        data: { applied: true, planToken: plan.token, appliedCuts: done, results, totalSecondsRemoved: removedSeconds, plannedSeconds: total, notes },
      };
    },
  }),

  defineTool({
    name: "transcript_edit",
    title: "Edit the timeline by editing the transcript (dry run, then confirm)",
    description:
      'Paper edit on Premiere\'s own transcript of one clip instance. Operations: remove (cut these words), keep_only (cut everything else in that instance), reorder (move one block in front of another segment; send it as the only operation). Address text by segments (indexes from transcript_get level "segments"), phrase (+ occurrence when it is spoken more than once), or from + to (inclusive). Step 1 (confirm omitted) returns the ranges, the resultingTranscript text and a planToken; nothing changes. Step 2: same operations plus confirm: true and the planToken; it re-plans and refuses if anything changed. remove/keep_only ripple-delete from the end backward (clip + linked audio/video). reorder splits at the block edges, copies the first piece to empty space after the end of the sequence (overwrite copy, never insert), lifts it, moves the second piece left and moves the copy into place, checking the layout after each step; other tracks (titles, music) don\'t move. Errors: [AMBIGUOUS_PHRASE] (lists the times), [PHRASE_NOT_FOUND], [SEGMENT_NOT_FOUND], [OVERLAPPING_OPS], [UNSUPPORTED_OP], [NO_TRANSCRIPT], [AV_OUT_OF_SYNC], [STALE_PLAN], [REORDER_FAILED].',
    inputSchema: {
      ...source,
      instance: z.number().int().min(0).optional().describe("Which placement of the media (0-based, timeline order). Required when the media is in the sequence more than once."),
      operations: z.array(opSchema).min(1).max(50),
      paddingSeconds: z.number().min(0).max(1).optional().default(0.04),
      maxExtendSeconds: z.number().min(0).max(2).optional().default(0.3),
      minCutSeconds: z.number().min(0).max(5).optional().default(0.05),
      confirm: z.boolean().optional().default(false),
      planToken: z.string().optional(),
    },
    handler: async (p, ctx) => {
      const t = await loadOrExplain(ctx, p);
      const { mapped, scope } = wordsFor(t.transcript, t.clips, t.mediaPath, t.projectItemId);
      if (mapped.instances > 1 && p.instance === undefined) {
        throw new Error(`[INVALID_PARAMS] This media is in the sequence ${mapped.instances} times. Pass instance (0 to ${mapped.instances - 1}, timeline order).`);
      }
      const inst = p.instance ?? 0;
      const words: PlacedText[] = mapped.items.filter((w) => w.instance === inst);
      if (!words.length) throw new Error(`[PHRASE_NOT_FOUND] Instance ${inst} has no transcript words in its visible part.`);
      const host = findClip(scope, words[0]!);
      if (!host?.startTicks || !host.endTicks) throw new Error("[CLIP_NOT_IN_SEQUENCE] Could not read the clip that holds these words.");
      if (Math.abs((host.speed ?? 1) - 1) > 1e-6) throw new Error(`[UNSUPPORTED_OP] The clip runs at speed ${host.speed}; only 100% clips can be edited by text.`);
      const frameTicks = await frameTicksOf(ctx, p.sequenceId);
      const bounds = { startTicks: BigInt(host.startTicks), endTicks: BigInt(host.endTicks) };
      const plan = planTranscriptEdit(words, p.operations as EditOp[], bounds, {
        paddingTicks: ticks(p.paddingSeconds),
        maxExtendTicks: ticks(p.maxExtendSeconds),
        frameTicks,
      });
      const seed = JSON.stringify(["transcript_edit", p.sequenceId ?? "active", t.projectItemId, inst, p.operations, p.paddingSeconds, p.maxExtendSeconds, p.minCutSeconds, layoutSeed(t.clips)]);

      if (plan.reorder) {
        const r = plan.reorder;
        const token = createHash("sha256").update(JSON.stringify([seed, r.p0, r.p1, r.p2])).digest("hex").slice(0, 16);
        const summary = {
          block: { startSeconds: sec(r.blockStartTicks), endSeconds: sec(r.blockEndTicks), text: r.text },
          destinationSeconds: sec(r.destinationTicks),
        };
        if (!p.confirm) {
          return {
            text: `Reorder PLAN (nothing changed): move ${summary.block.endSeconds - summary.block.startSeconds > 0 ? round3(summary.block.endSeconds - summary.block.startSeconds) : 0}s block to ${summary.destinationSeconds}s. To apply, call again with the same operations plus confirm: true and planToken "${token}".`,
            data: { dryRun: true, planToken: token, reorder: summary, resultingTranscript: plan.resultingTranscript },
          };
        }
        if (!p.planToken || p.planToken !== token) throw staleRefusal(p.planToken);
        const res = await applyReorder(ctx, p.sequenceId, host, r, frameTicks);
        return {
          text: `Reorder applied: the block now plays at its new place (${res.steps.length} steps). Undo with Edit > Undo.`,
          data: { applied: true, planToken: token, reorder: summary, steps: res.steps, resultingTranscript: plan.resultingTranscript },
        };
      }

      const rp = planRangeCuts(
        plan.ranges.map((r) => ({ startTicks: r.startTicks, endTicks: r.endTicks, trackType: host.trackType, trackIndex: host.trackIndex, clipIndex: host.clipIndex, reason: r.op, text: r.text || undefined })),
        scope,
        { minCutTicks: ticks(p.minCutSeconds), frameTicks, tokenSeed: seed },
      );
      const total = sec(rp.totalRemovedTicks);
      if (!p.confirm) {
        return {
          text: `Transcript edit PLAN (nothing cut): ${rp.ranges.length} range(s), ${total}s removed. To apply, call again with the same operations plus confirm: true and planToken "${rp.token}".`,
          data: { dryRun: true, planToken: rp.token, ranges: summarize(rp), totalSecondsRemoved: total, skipped: rp.skipped.length, resultingTranscript: plan.resultingTranscript },
        };
      }
      if (!p.planToken || p.planToken !== rp.token) throw staleRefusal(p.planToken);
      const { results, done, removedSeconds } = await applyCutPlan(
        ctx,
        p.sequenceId,
        rp.ranges.map((r) => ({ trackType: r.trackType, trackIndex: r.trackIndex, startTicks: r.startTicks, endTicks: r.endTicks, reason: reasonOf(r.reasons) })),
        { onProgress: (n, all) => console.error(`[ppmcp-server] transcript_edit: ${n}/${all} range(s) cut`) },
      );
      return {
        text: `Transcript edit applied: ${done}/${rp.ranges.length} range(s) ripple-deleted, ~${removedSeconds}s removed.${done < rp.ranges.length ? " Stopped at the first failure; its error in results says what to do next." : ""} Undo with Edit > Undo.`,
        data: { applied: true, planToken: rp.token, appliedCuts: done, results, totalSecondsRemoved: removedSeconds, resultingTranscript: plan.resultingTranscript },
      };
    },
  }),
];
