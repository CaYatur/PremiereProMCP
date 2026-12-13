import fs from "node:fs";
import { createHash } from "node:crypto";
import { z } from "zod";
import { defineTool } from "../toolDefinition.js";
import type { RelayClient } from "../relayClient.js";
import { listPlacedClips } from "./workflow.js";
import { findFfmpeg, onsetEnvelopeOfFile, secondsToTicks } from "../mediaAnalysis.js";
import { sameMediaPath } from "../silenceMapping.js";
import { beatsToSequence, estimateBeatGrid, type BeatGrid } from "../beatGrid.js";
import { planMontage, planSnap, sec, type BeatClip, type SnapEdit } from "../beatEdit.js";
import { editPacer } from "../cutApply.js";

// Beat-synced editing (#15): analyze_beat_grid, workflow_snap_cuts_to_beats,
// workflow_beat_montage. Tempo and phase come from the onset envelope of the
// music (mediaAnalysis.onsetEnvelope, the same ffmpeg decode as
// analyze_detect_onsets) and are mapped through each placed instance of the
// music (position, in point, speed) to sequence time.

type Ctx = { relay: RelayClient };
const ticks = (s: number) => BigInt(secondsToTicks(s));
const LOW_CONFIDENCE = 0.5;

const gridParams = {
  bpm: z.number().min(20).max(400).optional().describe("Known tempo; skips tempo estimation."),
  offsetSeconds: z.number().min(0).optional().describe("Time of any beat in the music file (media seconds); with bpm it fixes the grid completely."),
  minBpm: z.number().min(30).max(300).optional().default(60),
  maxBpm: z.number().min(40).max(320).optional().default(200),
};

function requireFfmpeg() {
  if (!findFfmpeg()) throw new Error("[FFMPEG_NOT_FOUND] Beat analysis needs ffmpeg. Install it and put it on PATH, or set FFMPEG_PATH.");
}

async function frameTicksOf(ctx: Ctx, sequenceId: string | undefined): Promise<bigint | undefined> {
  try {
    const st = (await ctx.relay.call("sequence.getSettings", sequenceId ? { sequenceId } : {})) as { timebaseTicksPerFrame?: string };
    return st?.timebaseTicksPerFrame ? BigInt(st.timebaseTicksPerFrame) : undefined;
  } catch {
    return undefined;
  }
}

interface MediaInfo {
  mediaFilePath?: string;
  durationTicks?: string;
}

async function mediaInfo(ctx: Ctx, projectItemId: string, cache: Map<string, MediaInfo | null>): Promise<MediaInfo | undefined> {
  if (cache.has(projectItemId)) return cache.get(projectItemId) ?? undefined;
  try {
    const info = (await ctx.relay.call("media.getInfo", { projectItemId })) as MediaInfo;
    cache.set(projectItemId, info ?? null);
    return info ?? undefined;
  } catch {
    cache.set(projectItemId, null);
    return undefined;
  }
}

async function resolveMusicPath(ctx: Ctx, p: { mediaPath?: string; projectItemId?: string }, cache: Map<string, MediaInfo | null>): Promise<string> {
  if (p.mediaPath) return p.mediaPath;
  if (!p.projectItemId) throw new Error("[INVALID_PARAMS] Pass the music as mediaPath or projectItemId.");
  const info = await mediaInfo(ctx, p.projectItemId, cache);
  if (!info) throw new Error(`[INVALID_PARAMS] Project item ${p.projectItemId} was not found.`);
  if (!info.mediaFilePath) throw new Error(`[INVALID_PARAMS] Project item ${p.projectItemId} has no media file on disk (a sequence or a graphic?). Pass mediaPath instead.`);
  return info.mediaFilePath;
}

// Decoding a 4-minute song takes a moment; a dry run followed by the real
// run reuses the analysis while the file is unchanged.
const gridCache = new Map<string, BeatGrid>();
function analyzeMusic(mediaPath: string, o: { bpm?: number; offsetSeconds?: number; minBpm?: number; maxBpm?: number }): BeatGrid {
  if (!fs.existsSync(mediaPath) || !fs.statSync(mediaPath).isFile()) throw new Error(`[INVALID_PARAMS] Music file not found: ${mediaPath}`);
  const st = fs.statSync(mediaPath);
  const key = JSON.stringify([mediaPath, st.size, st.mtimeMs, o.bpm, o.offsetSeconds, o.minBpm, o.maxBpm]);
  const hit = gridCache.get(key);
  if (hit) return hit;
  const env = onsetEnvelopeOfFile(mediaPath);
  const grid = estimateBeatGrid(env.envelope, env.hopSeconds, { bpm: o.bpm, offsetSeconds: o.offsetSeconds, minBpm: o.minBpm, maxBpm: o.maxBpm });
  if (gridCache.size >= 8) gridCache.delete(gridCache.keys().next().value as string);
  gridCache.set(key, grid);
  return grid;
}

/** Placed instances of the music: audio clips first (that's what's heard), any track otherwise. */
function musicInstances(placed: BeatClip[], src: { projectItemId?: string; mediaPath?: string }): BeatClip[] {
  const match = (c: BeatClip) =>
    !!c.startTicks && !!c.endTicks && ((!!src.projectItemId && c.projectItemId === src.projectItemId) || (!!src.mediaPath && sameMediaPath(c.mediaFilePath, src.mediaPath)));
  const audio = placed.filter((c) => c.trackType === "audio" && match(c));
  return audio.length ? audio : placed.filter(match);
}

function sequenceBeats(seconds: number[], instances: BeatClip[], frame: bigint | undefined, warnings: string[]): bigint[] {
  const set = new Set<bigint>();
  for (const c of instances) {
    if (c.speed !== undefined && Number.isFinite(c.speed) && c.speed < 0) {
      warnings.push(`Skipped the reversed music clip at ${sec(BigInt(c.startTicks!))}s.`);
      continue;
    }
    if (!c.inPointTicks) {
      warnings.push(`Music clip at ${sec(BigInt(c.startTicks!))}s reports no in-point; skipped.`);
      continue;
    }
    for (const t of beatsToSequence(seconds, { startTicks: c.startTicks!, endTicks: c.endTicks!, inPointTicks: c.inPointTicks, outPointTicks: c.outPointTicks }, frame)) set.add(t);
  }
  return [...set].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function confidenceWarning(g: BeatGrid): string | undefined {
  if (g.source === "user" || g.confidence >= LOW_CONFIDENCE) return undefined;
  return `Low tempo confidence (${g.confidence}): the tempo may change or the music may be in free time. Check the grid (addMarkers) or pass bpm and offsetSeconds.`;
}

const token = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex").slice(0, 16);

function staleError(given: string | undefined): Error {
  return new Error(
    `[STALE_PLAN] ${given ? "planToken does not match the current plan (the timeline, the music or the settings changed since the dry run)" : "planToken is missing"}. Nothing was changed. Run the dry run again and confirm with the token it returns.`,
  );
}

async function trackList(ctx: Ctx, sequenceId: string | undefined) {
  return ((await ctx.relay.call("track.list", sequenceId ? { sequenceId } : {})) ?? []) as Array<{ trackType: string; trackIndex: number }>;
}

async function trackClips(ctx: Ctx, sequenceId: string | undefined, trackType: string, trackIndex: number): Promise<BeatClip[]> {
  const list = ((await ctx.relay.call("clip.list", { sequenceId, trackType, trackIndex })) ?? []) as BeatClip[];
  return list.map((c) => ({ ...c, trackType, trackIndex }));
}

const musicSource = {
  musicProjectItemId: z.string().optional().describe("The music's project item (project_list_items)."),
  musicMediaPath: z.string().optional().describe("The music's file path; alternative to musicProjectItemId."),
};

export const beatTools = [
  defineTool({
    name: "analyze_beat_grid",
    title: "Beat grid of a music file",
    description:
      "Estimate the tempo (BPM), beat positions and downbeats of a music file from its onsets (ffmpeg; autocorrelation, robust to missing hits), with a confidence value 0-1. Low confidence (tempo changes, free-time music) is reported as a warning. bpm/offsetSeconds override the estimate. When the music is placed in the sequence (sequenceId given, or addMarkers), beats are returned in sequence seconds, mapped through each placed instance's position, in point and speed; otherwise in media seconds. addMarkers: true adds a marker every everyNBeats beats, counted from the first downbeat (4 = one per bar in 4/4). Errors: [NO_ONSETS], [FFMPEG_NOT_FOUND], [MUSIC_NOT_IN_SEQUENCE].",
    inputSchema: {
      mediaPath: z.string().optional(),
      projectItemId: z.string().optional(),
      sequenceId: z.string().optional(),
      ...gridParams,
      addMarkers: z.boolean().optional().default(false),
      everyNBeats: z.number().int().min(1).max(64).optional().default(1),
      maxMarkers: z.number().int().min(1).max(2000).optional().default(500),
      maxBeatsReturned: z.number().int().min(1).max(10000).optional().default(2000),
    },
    handler: async (p, ctx) => {
      requireFfmpeg();
      const cache = new Map<string, MediaInfo | null>();
      const path = await resolveMusicPath(ctx, p, cache);
      const grid = analyzeMusic(path, p);
      const warnings: string[] = [];
      const cw = confidenceWarning(grid);
      if (cw) warnings.push(cw);

      let timeBase: "media" | "sequence" = "media";
      let beatsOut: number[] = grid.beats;
      let downOut: number[] = grid.downbeats;
      const markers: Array<{ ok: boolean; atSeconds: number; error?: string }> = [];
      if (p.sequenceId || p.addMarkers) {
        const placed = (await listPlacedClips(ctx, p.sequenceId)) as BeatClip[];
        const inst = musicInstances(placed, { projectItemId: p.projectItemId, mediaPath: p.mediaPath ?? path });
        if (!inst.length) {
          if (p.addMarkers) throw new Error("[MUSIC_NOT_IN_SEQUENCE] The music isn't placed in this sequence, so there is nowhere to put beat markers. Place it first, or call without addMarkers for media-time beats.");
          warnings.push("The music isn't placed in this sequence; beats are in media seconds.");
        } else {
          const frame = await frameTicksOf(ctx, p.sequenceId);
          const sb = sequenceBeats(grid.beats, inst, frame, warnings);
          const downSet = new Set(sequenceBeats(grid.downbeats, inst, frame, []).map(String));
          timeBase = "sequence";
          beatsOut = sb.map(sec);
          downOut = sb.filter((t) => downSet.has(String(t))).map(sec);
          if (p.addMarkers) {
            const firstDown = Math.max(0, sb.findIndex((t) => downSet.has(String(t))));
            const picks = sb.filter((_, i) => i >= firstDown && (i - firstDown) % p.everyNBeats === 0);
            // Beats before the first downbeat (a pickup) still count when marking every beat.
            if (p.everyNBeats === 1) picks.unshift(...sb.slice(0, firstDown));
            if (picks.length > p.maxMarkers) warnings.push(`Only the first ${p.maxMarkers} of ${picks.length} beat markers were added (maxMarkers).`);
            const pace = editPacer();
            let bar = 0;
            for (const t of picks.slice(0, p.maxMarkers)) {
              const isDown = downSet.has(String(t));
              if (isDown) bar++;
              await pace();
              try {
                await ctx.relay.call("marker.add", { sequenceId: p.sequenceId, atTicks: String(t), name: isDown ? `Bar ${bar}` : "Beat", comment: `${grid.bpm} BPM` });
                markers.push({ ok: true, atSeconds: sec(t) });
              } catch (e) {
                markers.push({ ok: false, atSeconds: sec(t), error: e instanceof Error ? e.message : String(e) });
              }
            }
          }
        }
      }
      const truncated = beatsOut.length > p.maxBeatsReturned;
      return {
        text: `${grid.bpm} BPM, confidence ${grid.confidence}, ${grid.beats.length} beat(s)${markers.length ? `, ${markers.filter((m) => m.ok).length} marker(s) added` : ""}.${warnings.length ? ` ${warnings.join(" ")}` : ""}`,
        data: {
          bpm: grid.bpm,
          periodSeconds: grid.periodSeconds,
          confidence: grid.confidence,
          offsetSeconds: grid.offsetSeconds,
          source: grid.source,
          timeBase,
          beats: beatsOut.slice(0, p.maxBeatsReturned),
          downbeats: downOut,
          beatsTruncated: truncated || undefined,
          beatCount: beatsOut.length,
          downbeatGuess: "strongest accent of every 4 beats (4/4 assumption)",
          details: grid.details,
          markers: markers.length ? markers : undefined,
          warnings,
        },
      };
    },
  }),

  defineTool({
    name: "workflow_snap_cuts_to_beats",
    title: "Snap cuts to the beat",
    description:
      "Move each cut on one track onto the nearest beat of the music (within toleranceSeconds) with roll edits: the earlier clip's out and the next clip's in move together, so nothing else moves and the sequence keeps its length. Linked audio/video halves that cut at the same point roll along (includeLinked). Only cuts between two touching clips are moved; gaps, speed-changed clips and cuts without enough handle are skipped and listed with the reason. Refuses with [LOW_TEMPO_CONFIDENCE] when the beat grid is unreliable (tempo changes, free time) unless bpm and offsetSeconds are given. dryRun: true returns the plan and a planToken; pass the planToken to the real run to make sure it applies exactly that plan. Errors: [LOW_TEMPO_CONFIDENCE], [NO_ONSETS], [MUSIC_NOT_IN_SEQUENCE], [TRACK_NOT_FOUND], [STALE_PLAN], [TOO_MANY_EDITS].",
    inputSchema: {
      sequenceId: z.string().optional(),
      trackType: z.enum(["video", "audio"]).optional().default("video"),
      trackIndex: z.number().int().min(0).optional().default(0),
      ...musicSource,
      ...gridParams,
      snapTo: z.enum(["beat", "downbeat"]).optional().default("beat"),
      toleranceSeconds: z.number().min(0.01).max(2).optional().default(0.25),
      includeLinked: z.boolean().optional().default(true),
      minConfidence: z.number().min(0).max(1).optional().default(LOW_CONFIDENCE),
      maxEdits: z.number().int().min(1).max(1000).optional().default(300),
      dryRun: z.boolean().optional().default(false),
      planToken: z.string().optional(),
    },
    handler: async (p, ctx) => {
      requireFfmpeg();
      const cache = new Map<string, MediaInfo | null>();
      const src = { projectItemId: p.musicProjectItemId, mediaPath: p.musicMediaPath };
      const tracks = await trackList(ctx, p.sequenceId);
      if (!tracks.some((t) => t.trackType === p.trackType && t.trackIndex === p.trackIndex)) {
        throw new Error(`[TRACK_NOT_FOUND] There is no ${p.trackType} track ${p.trackIndex} (${p.trackType === "video" ? "V" : "A"}${p.trackIndex + 1}).`);
      }
      const path = await resolveMusicPath(ctx, src, cache);
      const placed = (await listPlacedClips(ctx, p.sequenceId)) as BeatClip[];
      const inst = musicInstances(placed, { projectItemId: src.projectItemId, mediaPath: src.mediaPath ?? path });
      if (!inst.length) throw new Error("[MUSIC_NOT_IN_SEQUENCE] The music isn't placed in this sequence.");
      if (inst.some((c) => c.trackType === p.trackType && c.trackIndex === p.trackIndex)) {
        throw new Error("[INVALID_PARAMS] That track holds the music itself; pick the track whose cuts should move.");
      }
      const grid = analyzeMusic(path, p);
      const userGrid = p.bpm !== undefined && p.offsetSeconds !== undefined;
      if (!userGrid && grid.confidence < p.minConfidence) {
        throw new Error(
          `[LOW_TEMPO_CONFIDENCE] The beat grid is unreliable (confidence ${grid.confidence} < ${p.minConfidence}, ${grid.bpm} BPM guess): the tempo may change or the music may be in free time. Nothing was moved. Check it with analyze_beat_grid addMarkers, then pass bpm and offsetSeconds, or lower minConfidence.`,
        );
      }
      const warnings: string[] = [];
      const frame = await frameTicksOf(ctx, p.sequenceId);
      const beats = sequenceBeats(p.snapTo === "downbeat" ? grid.downbeats : grid.beats, inst, frame, warnings);

      const host = placed.filter((c) => c.trackType === p.trackType && c.trackIndex === p.trackIndex);
      for (const id of new Set(host.map((c) => c.projectItemId).filter((x): x is string => !!x))) await mediaInfo(ctx, id, cache);
      const lengthOf = (id: string | undefined) => {
        const d = id ? cache.get(id)?.durationTicks : undefined;
        return d ? BigInt(d) : undefined;
      };
      const plan = planSnap(host, placed, beats, {
        toleranceTicks: ticks(p.toleranceSeconds),
        frameTicks: frame,
        includeLinked: p.includeLinked,
        mediaLength: lengthOf,
        protectedTracks: inst.map((c) => ({ trackType: c.trackType, trackIndex: c.trackIndex })),
      });
      warnings.push(...plan.notes);
      if (plan.edits.length > p.maxEdits) throw new Error(`[TOO_MANY_EDITS] ${plan.edits.length} cuts would move (maxEdits ${p.maxEdits}). Raise maxEdits or snap one part at a time.`);
      const planToken = token([p.sequenceId, p.trackType, p.trackIndex, grid.bpm, grid.offsetSeconds, plan.edits]);
      const describe = (e: SnapEdit) => ({
        clipIndex: e.clipIndex,
        fromSeconds: sec(BigInt(e.cutTicks)),
        toSeconds: sec(BigInt(e.targetTicks)),
        shiftSeconds: sec(BigInt(e.deltaTicks)),
        shiftFrames: frame ? Number(BigInt(e.deltaTicks) / frame) : undefined,
        linkedTracks: e.linked.map((l) => `${l.trackType === "video" ? "V" : "A"}${(l.trackIndex ?? 0) + 1}`),
      });
      const base = {
        bpm: grid.bpm,
        confidence: grid.confidence,
        snapTo: p.snapTo,
        alreadyOnBeat: plan.alreadyOnBeat,
        skipped: plan.skipped,
      };
      if (p.dryRun) {
        return {
          text: `Plan: ${plan.edits.length} cut(s) to roll onto the beat, ${plan.alreadyOnBeat.length} already on it, ${plan.skipped.length} skipped. Nothing changed.${warnings.length ? ` ${warnings.join(" ")}` : ""}`,
          data: { dryRun: true, planToken, moved: plan.edits.map(describe), ...base, warnings },
        };
      }
      if (p.planToken !== undefined && p.planToken !== planToken) throw staleError(p.planToken);

      const pace = editPacer();
      const sequenceEndBefore = placed.reduce((m, c) => (c.endTicks && BigInt(c.endTicks) > m ? BigInt(c.endTicks) : m), 0n);
      const moved: ReturnType<typeof describe>[] = [];
      const failed: Array<{ atSeconds: number; error: string; rolledBack?: boolean }> = [];
      let n = 0;
      for (const e of plan.edits) {
        const delta = BigInt(e.deltaTicks);
        const done: Array<{ trackType?: string; trackIndex?: number; clipIndex: number }> = [];
        try {
          for (const r of [e, ...e.linked]) {
            await pace();
            await ctx.relay.call("clip.roll", { sequenceId: p.sequenceId, trackType: r.trackType, trackIndex: r.trackIndex, clipIndex: r.clipIndex, deltaTicks: String(delta) });
            done.push(r);
          }
          moved.push(describe(e));
        } catch (err) {
          // Keep the cut straight: put back what already rolled.
          let rolledBack = true;
          for (const r of done.reverse()) {
            try {
              await pace();
              await ctx.relay.call("clip.roll", { sequenceId: p.sequenceId, trackType: r.trackType, trackIndex: r.trackIndex, clipIndex: r.clipIndex, deltaTicks: String(-delta) });
            } catch {
              rolledBack = false;
            }
          }
          failed.push({
            atSeconds: sec(BigInt(e.cutTicks)),
            error: (err instanceof Error ? err.message : String(err)).slice(0, 300),
            rolledBack: done.length ? rolledBack : undefined,
          });
          if (!rolledBack) warnings.push(`A partly rolled cut at ${sec(BigInt(e.cutTicks))}s couldn't be put back; use Edit > Undo in Premiere if it looks wrong.`);
        }
        n++;
        if (n % 10 === 0) console.error(`[ppmcp-server] workflow_snap_cuts_to_beats: ${n}/${plan.edits.length} cut(s)`);
      }

      // Check the result on the timeline itself.
      const after = (await listPlacedClips(ctx, p.sequenceId)) as BeatClip[];
      const mismatches: Array<{ atSeconds: number; expectedSeconds: number; actualSeconds?: number }> = [];
      for (const e of plan.edits) {
        if (!moved.some((m) => m.clipIndex === e.clipIndex)) continue;
        for (const r of [e, ...e.linked]) {
          const c = after.find((x) => x.trackType === r.trackType && x.trackIndex === r.trackIndex && x.clipIndex === r.clipIndex);
          if (!c || c.endTicks !== e.targetTicks) {
            mismatches.push({ atSeconds: sec(BigInt(e.cutTicks)), expectedSeconds: sec(BigInt(e.targetTicks)), actualSeconds: c?.endTicks ? sec(BigInt(c.endTicks)) : undefined });
          }
        }
      }
      const sequenceEndAfter = after.reduce((m, c) => (c.endTicks && BigInt(c.endTicks) > m ? BigInt(c.endTicks) : m), 0n);
      if (sequenceEndAfter !== sequenceEndBefore) warnings.push(`The sequence end moved from ${sec(sequenceEndBefore)}s to ${sec(sequenceEndAfter)}s; check the timeline.`);
      return {
        text: `Rolled ${moved.length} of ${plan.edits.length} cut(s) onto the beat${failed.length ? `, ${failed.length} failed` : ""}${mismatches.length ? `, ${mismatches.length} not where expected` : ""}.${warnings.length ? ` ${warnings.join(" ")}` : ""}`,
        data: {
          dryRun: false,
          moved,
          failed,
          verified: mismatches.length === 0,
          mismatches,
          sequenceLengthUnchanged: sequenceEndAfter === sequenceEndBefore,
          ...base,
          warnings,
        },
      };
    },
  }),

  defineTool({
    name: "workflow_beat_montage",
    title: "Build a montage on the beat",
    description:
      "Place a list of clips one after another on the beat of a music clip that is already in the sequence: each clip lasts beatsPerClip beats (a number, or a pattern such as [4,2,2] that repeats), starting at the first downbeat at or after beat startAtBeat. Clips are placed from their in point with overwrite edits on video track trackIndex and audio track trackIndex only, then their ends are trimmed to the beat. Clips shorter than their slot are skipped (shortClip skip) or repeated to fill it (loop); every skip is listed. The target range must be empty and must not be the music's track. dryRun: true returns the slots and a planToken; nothing is placed. Errors: [MUSIC_NOT_IN_SEQUENCE], [TRACK_NOT_FOUND], [CONFLICT], [CLIP_TOO_SHORT], [LOW_TEMPO_CONFIDENCE], [NO_ONSETS], [STALE_PLAN], [MONTAGE_FAILED].",
    inputSchema: {
      sequenceId: z.string().optional(),
      ...musicSource,
      clips: z.array(z.string()).min(1).max(200).describe("Project item ids, in order."),
      beatsPerClip: z.union([z.number().int().min(1).max(64), z.array(z.number().int().min(1).max(64)).min(1).max(32)]).optional().default(4),
      trackIndex: z.number().int().min(0).optional().default(0).describe("Video track for the clips; their audio goes to the audio track with the same index."),
      startAtBeat: z.number().int().min(0).optional().default(0).describe("Index of the beat (in the sequence, from the start of the music) to begin at."),
      startOnDownbeat: z.boolean().optional().default(true),
      shortClip: z.enum(["skip", "loop"]).optional().default("skip"),
      ...gridParams,
      minConfidence: z.number().min(0).max(1).optional().default(LOW_CONFIDENCE),
      dryRun: z.boolean().optional().default(false),
      planToken: z.string().optional(),
    },
    handler: async (p, ctx) => {
      requireFfmpeg();
      const cache = new Map<string, MediaInfo | null>();
      const src = { projectItemId: p.musicProjectItemId, mediaPath: p.musicMediaPath };
      const tracks = await trackList(ctx, p.sequenceId);
      const has = (type: string, i: number) => tracks.some((t) => t.trackType === type && t.trackIndex === i);
      if (!has("video", p.trackIndex)) throw new Error(`[TRACK_NOT_FOUND] There is no video track ${p.trackIndex} (V${p.trackIndex + 1}).`);
      if (!has("audio", p.trackIndex)) throw new Error(`[TRACK_NOT_FOUND] There is no audio track ${p.trackIndex} (A${p.trackIndex + 1}) for the clips' sound. Add one, or pick a trackIndex that has both.`);
      const path = await resolveMusicPath(ctx, src, cache);
      const placed = (await listPlacedClips(ctx, p.sequenceId)) as BeatClip[];
      const inst = musicInstances(placed, { projectItemId: src.projectItemId, mediaPath: src.mediaPath ?? path });
      if (!inst.length) throw new Error("[MUSIC_NOT_IN_SEQUENCE] Place the music in the sequence first; the montage follows its beats.");
      if (inst.some((c) => c.trackType === "audio" && c.trackIndex === p.trackIndex)) {
        throw new Error(`[INVALID_PARAMS] The music is on A${p.trackIndex + 1}, where the clips' audio would go. Pick another trackIndex, or move the music.`);
      }
      const grid = analyzeMusic(path, p);
      const userGrid = p.bpm !== undefined && p.offsetSeconds !== undefined;
      if (!userGrid && grid.confidence < p.minConfidence) {
        throw new Error(
          `[LOW_TEMPO_CONFIDENCE] The beat grid is unreliable (confidence ${grid.confidence} < ${p.minConfidence}, ${grid.bpm} BPM guess). Nothing was placed. Check it with analyze_beat_grid addMarkers, then pass bpm and offsetSeconds, or lower minConfidence.`,
        );
      }
      const warnings: string[] = [];
      const frame = await frameTicksOf(ctx, p.sequenceId);
      const beats = sequenceBeats(grid.beats, inst, frame, warnings);
      const downSet = new Set(sequenceBeats(grid.downbeats, inst, frame, []).map(String));
      let startIndex = Math.min(p.startAtBeat, Math.max(0, beats.length - 1));
      if (p.startOnDownbeat) {
        const d = beats.findIndex((t, i) => i >= startIndex && downSet.has(String(t)));
        if (d >= 0) startIndex = d;
      }
      const clipIn = [];
      for (const id of p.clips) {
        const info = await mediaInfo(ctx, id, cache);
        if (!info) throw new Error(`[INVALID_PARAMS] Project item ${id} was not found.`);
        clipIn.push({ projectItemId: id, durationTicks: info.durationTicks ? BigInt(info.durationTicks) : undefined });
      }
      const plan = planMontage(beats, clipIn, { beatsPerClip: p.beatsPerClip, startIndex, shortClip: p.shortClip, frameTicks: frame });
      if (!plan.slots.length) {
        const short = plan.skipped.filter((s) => s.reason.startsWith("CLIP_TOO_SHORT"));
        if (short.length === p.clips.length) throw new Error(`[CLIP_TOO_SHORT] Every clip is shorter than its beat slot. Use fewer beatsPerClip or shortClip: "loop". ${short.map((s) => s.reason).join("; ").slice(0, 400)}`);
        throw new Error("[NOT_ENOUGH_BEATS] The music has no beats left after the start point for even one clip.");
      }
      if (plan.ranOutOfBeats) warnings.push("The music ran out of beats before every clip had a slot; the rest are listed as skipped.");

      // The montage must not overwrite anything: the range on Vn and An has
      // to be empty up to the furthest a placed clip can reach before its
      // end is trimmed (its full length), or to the end of the tracks when
      // a length is unknown.
      const lenOf = new Map(clipIn.map((c) => [c.projectItemId, c.durationTicks]));
      const from = BigInt(plan.slots[0]!.startTicks);
      let reach = 0n;
      let unknown = false;
      for (const s of plan.slots) {
        for (const pc of s.pieces) {
          const len = lenOf.get(s.projectItemId);
          if (len === undefined) unknown = true;
          else if (BigInt(pc.startTicks) + len > reach) reach = BigInt(pc.startTicks) + len;
          if (BigInt(pc.endTicks) > reach) reach = BigInt(pc.endTicks);
        }
      }
      const blockers = placed.filter(
        (c) =>
          c.trackIndex === p.trackIndex &&
          (c.trackType === "video" || c.trackType === "audio") &&
          c.startTicks &&
          c.endTicks &&
          BigInt(c.endTicks) > from &&
          (unknown || BigInt(c.startTicks) < reach),
      );
      if (blockers.length) {
        const b = blockers[0]!;
        throw new Error(
          `[CONFLICT] ${b.trackType === "video" ? "V" : "A"}${p.trackIndex + 1} has a clip at ${sec(BigInt(b.startTicks!))}s-${sec(BigInt(b.endTicks!))}s inside the montage range (${sec(from)}s-${sec(reach)}s${unknown ? " or later" : ""}). Nothing was placed. Use an empty track, or a later startAtBeat.`,
        );
      }

      const describe = plan.slots.map((s) => ({
        projectItemId: s.projectItemId,
        beats: s.beats,
        startSeconds: sec(BigInt(s.startTicks)),
        endSeconds: sec(BigInt(s.endTicks)),
        looped: s.looped || undefined,
      }));
      const planToken = token([p.sequenceId, p.trackIndex, grid.bpm, grid.offsetSeconds, plan.slots]);
      const base = { bpm: grid.bpm, confidence: grid.confidence, skipped: plan.skipped };
      if (p.dryRun) {
        return {
          text: `Plan: ${plan.slots.length} clip(s) on the beat from ${describe[0]!.startSeconds}s to ${describe[describe.length - 1]!.endSeconds}s, ${plan.skipped.length} skipped. Nothing placed.${warnings.length ? ` ${warnings.join(" ")}` : ""}`,
          data: { dryRun: true, planToken, placed: describe, ...base, warnings },
        };
      }
      if (p.planToken !== undefined && p.planToken !== planToken) throw staleError(p.planToken);

      const pace = editPacer();
      const placedOut: typeof describe = [];
      const pieceCount = plan.slots.reduce((n, s) => n + s.pieces.length, 0);
      let pieceDone = 0;
      const fail = (slot: (typeof plan.slots)[number], why: string): never => {
        throw new Error(
          `[MONTAGE_FAILED] ${why} Placed ${placedOut.length} of ${plan.slots.length} clip(s) before stopping (up to ${placedOut.length ? placedOut[placedOut.length - 1]!.endSeconds : sec(BigInt(slot.startTicks))}s); they stay on the timeline. Use Edit > Undo in Premiere to remove them, or continue with a later startAtBeat.`,
        );
      };
      for (const slot of plan.slots) {
        for (const pc of slot.pieces) {
          const start = BigInt(pc.startTicks);
          const end = BigInt(pc.endTicks);
          await pace();
          let res: { audioTrackIndex?: number } | undefined;
          try {
            res = (await ctx.relay.call("clip.overwrite", {
              sequenceId: p.sequenceId,
              trackType: "video",
              trackIndex: p.trackIndex,
              projectItemId: slot.projectItemId,
              atTicks: pc.startTicks,
              strictAudioTrack: true,
            })) as { audioTrackIndex?: number };
          } catch (e) {
            fail(slot, `Placing ${slot.projectItemId} at ${sec(start)}s failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}.`);
          }
          if (res && typeof res.audioTrackIndex === "number" && res.audioTrackIndex !== p.trackIndex) {
            fail(slot, `The clip's audio went to track ${res.audioTrackIndex} instead of A${p.trackIndex + 1}; the PPMCP panel in Premiere is older than this server. Update the panel.`);
          }
          // Trim each placed half (video and audio) to the beat, then check it.
          const halves: BeatClip[] = [];
          for (const type of ["video", "audio"] as const) {
            const list = await trackClips(ctx, p.sequenceId, type, p.trackIndex);
            const c = list.find((x) => x.startTicks === pc.startTicks);
            if (c) halves.push(c);
          }
          if (!halves.length) fail(slot, `Premiere placed ${slot.projectItemId} somewhere other than ${sec(start)}s (it snaps to frames; the sequence frame rate may differ from the one read).`);
          for (const h of halves) {
            if (BigInt(h.endTicks!) > end) {
              await pace();
              try {
                await ctx.relay.call("clip.trim", { sequenceId: p.sequenceId, trackType: h.trackType, trackIndex: h.trackIndex, clipIndex: h.clipIndex, edge: "out", newTicks: pc.endTicks });
              } catch (e) {
                fail(slot, `Trimming ${slot.projectItemId} to the beat at ${sec(end)}s failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}.`);
              }
            }
          }
          for (const h of halves) {
            const list = await trackClips(ctx, p.sequenceId, h.trackType!, h.trackIndex!);
            const c = list.find((x) => x.startTicks === pc.startTicks);
            if (!c || BigInt(c.endTicks!) > end) fail(slot, `${h.trackType === "video" ? "V" : "A"}${p.trackIndex + 1}: ${slot.projectItemId} doesn't end on the beat at ${sec(end)}s after trimming.`);
            if (c && BigInt(c.endTicks!) < end) warnings.push(`${slot.projectItemId} ends at ${sec(BigInt(c.endTicks!))}s, before its beat at ${sec(end)}s (its in/out marks make it shorter than the media).`);
          }
          pieceDone++;
          if (pieceDone % 5 === 0) console.error(`[ppmcp-server] workflow_beat_montage: ${pieceDone}/${pieceCount} placement(s)`);
        }
        placedOut.push(describe[plan.slots.indexOf(slot)]!);
      }
      return {
        text: `Placed ${placedOut.length} clip(s) on the beat from ${placedOut[0]!.startSeconds}s to ${placedOut[placedOut.length - 1]!.endSeconds}s${plan.skipped.length ? `, ${plan.skipped.length} skipped` : ""}.${warnings.length ? ` ${warnings.join(" ")}` : ""}`,
        data: { dryRun: false, placed: placedOut, ...base, warnings: [...new Set(warnings)] },
      };
    },
  }),
];

