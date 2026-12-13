import { z } from "zod";
import { defineTool } from "../toolDefinition.js";
import type { RelayClient } from "../relayClient.js";
import { listPlacedClips } from "./workflow.js";
import { loadTranscript } from "./transcript.js";
import { mapTranscriptToSequence } from "../transcriptMapping.js";
import { detectSilenceInFile, findFfmpeg, secondsToTicks } from "../mediaAnalysis.js";
import { mapSourceRegionsToSequence, sameMediaPath, type PlacedClip } from "../silenceMapping.js";
import { clipKeyframes, mergeRegions, speechFromSilence, valueAt, type Keyframe, type Region } from "../ducking.js";
import { editPacer } from "../cutApply.js";

// workflow_duck_music_under_speech (#14): volume keyframes on a music track
// wherever speech is heard, from Premiere's transcript or from the gaps in
// ffmpeg's silence detection. Same ramp shape as the marker mode (ducking.ts).

type Ctx = { relay: RelayClient };
type Placed = PlacedClip & { projectItemId?: string };
const TICKS_PER_SECOND = 254016000000;
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const sec = (t: bigint) => round3(Number(t) / TICKS_PER_SECOND);
const ticks = (s: number) => BigInt(secondsToTicks(s));
/** Premiere's Level param floor/ceiling as the plugin clamps it. */
const MIN_DB = -48;
const MAX_DB = 15;

interface VolumeState {
  timeVarying: boolean;
  keyframes: Array<{ sequenceTicks: string; decibels?: number }>;
  startDecibels?: number;
}

async function speechRegions(
  ctx: Ctx,
  p: { sequenceId?: string; method: "transcript" | "silence"; silenceNoiseDb: number; silenceMinSeconds: number },
  groups: Map<string, Placed[]>,
  warnings: string[],
): Promise<{ regions: Region[]; used: Set<string> }> {
  const regions: Region[] = [];
  const used = new Set<string>();
  for (const [key, clips] of groups) {
    const pid = clips.find((c) => c.projectItemId)?.projectItemId;
    const path = clips.find((c) => c.mediaFilePath)?.mediaFilePath;
    const label = path ?? pid ?? key;
    let done = false;
    if (p.method === "transcript") {
      try {
        const t = await loadTranscript(ctx, { sequenceId: p.sequenceId, projectItemId: pid, mediaPath: path });
        const words = mapTranscriptToSequence(t.transcript, clips, undefined, "words").items;
        for (const w of words) regions.push({ start: BigInt(w.sequenceStartTicks), end: BigInt(w.sequenceEndTicks) });
        used.add("transcript");
        done = true;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        warnings.push(`No transcript for ${label} (${/no transcript/i.test(msg) ? "not transcribed" : msg.slice(0, 120)}); used silence detection instead.`);
      }
    }
    if (!done) {
      if (!path || !findFfmpeg()) {
        warnings.push(`Can't detect speech in ${label}: silence detection needs the media file path and ffmpeg.`);
        continue;
      }
      const det = detectSilenceInFile(path, { noiseDb: p.silenceNoiseDb, minDuration: p.silenceMinSeconds });
      const { mapped } = mapSourceRegionsToSequence(det.regions, clips, path);
      const spans = new Map<string, { start: bigint; end: bigint }>();
      for (const c of clips) if (c.startTicks && c.endTicks) spans.set(`${c.startTicks}:${c.endTicks}`, { start: BigInt(c.startTicks), end: BigInt(c.endTicks) });
      const silence = mapped.map((m) => ({ start: BigInt(m.sequenceStartTicks), end: BigInt(m.sequenceEndTicks) }));
      regions.push(...speechFromSilence([...spans.values()], silence));
      used.add("silence");
    }
  }
  return { regions, used };
}

export const speechDuckTools = [
  defineTool({
    name: "workflow_duck_music_under_speech",
    title: "Duck music under speech",
    description:
      "Lower a music track wherever speech is heard, with smooth ramps, and bring it back to its own level in the gaps. Speech comes from Premiere's word-level transcript of the speech clips (method transcript, the default) or from the gaps in ffmpeg silence detection (method silence; also the fallback when a clip has no transcript). Regions closer than mergeGapSeconds are joined so the music doesn't pump. Works on every clip on musicTrackIndex, each from its own current level. Existing volume keyframes under a region are left alone and that region is skipped with a warning (mode skip, default), or removed first (mode replace). dryRun: true returns the regions and keyframes without writing. Errors: [TRACK_NOT_FOUND], [NO_MUSIC_CLIPS], [NO_SPEECH_FOUND], [TOO_MANY_REGIONS].",
    inputSchema: {
      sequenceId: z.string().optional(),
      musicTrackIndex: z.number().int().min(0).describe("Audio track index (0 = A1) of the music bed."),
      speechSource: z
        .object({
          projectItemId: z.string().optional(),
          mediaPath: z.string().optional(),
          trackIndex: z.number().int().min(0).optional().describe("Audio track index of the dialogue."),
        })
        .describe("Which clips carry the speech: a project item, a media path, an audio track, or a combination (all must match)."),
      method: z.enum(["transcript", "silence"]).optional().default("transcript"),
      reductionDb: z.number().min(0).max(40).optional().default(12),
      attackSeconds: z.number().min(0).max(2).optional().default(0.3).describe("Ramp down before speech."),
      releaseSeconds: z.number().min(0).max(2).optional().default(0.6).describe("Ramp back up after speech."),
      mergeGapSeconds: z.number().min(0).max(10).optional().default(1.2).describe("Join speech regions closer than this."),
      minRegionSeconds: z.number().min(0).max(5).optional().default(0.3).describe("Ignore speech shorter than this (after merging)."),
      mode: z.enum(["skip", "replace"]).optional().default("skip"),
      silenceNoiseDb: z.number().optional().default(-30),
      silenceMinSeconds: z.number().min(0.1).optional().default(0.5),
      maxRegions: z.number().int().min(1).max(1000).optional().default(200),
      dryRun: z.boolean().optional().default(false),
    },
    handler: async (p, ctx) => {
      const src = p.speechSource ?? {};
      if (!src.projectItemId && !src.mediaPath && src.trackIndex === undefined) {
        throw new Error("[INVALID_PARAMS] speechSource needs projectItemId, mediaPath or trackIndex.");
      }
      if (src.trackIndex === p.musicTrackIndex) throw new Error("[INVALID_PARAMS] The speech track and the music track are the same.");
      const tracks = (await ctx.relay.call("track.list", p.sequenceId ? { sequenceId: p.sequenceId } : {})) as Array<{ trackType: string; trackIndex: number }>;
      const hasAudio = (i: number) => (tracks ?? []).some((t) => t.trackType === "audio" && t.trackIndex === i);
      if (!hasAudio(p.musicTrackIndex)) throw new Error(`[TRACK_NOT_FOUND] There is no audio track ${p.musicTrackIndex} (A${p.musicTrackIndex + 1}).`);
      if (src.trackIndex !== undefined && !hasAudio(src.trackIndex)) throw new Error(`[TRACK_NOT_FOUND] There is no audio track ${src.trackIndex} (A${src.trackIndex + 1}) for speech.`);

      const placed = (await listPlacedClips(ctx, p.sequenceId)) as Placed[];
      const music = placed.filter((c) => c.trackType === "audio" && c.trackIndex === p.musicTrackIndex && c.startTicks && c.endTicks);
      if (!music.length) throw new Error(`[NO_MUSIC_CLIPS] Audio track ${p.musicTrackIndex} (A${p.musicTrackIndex + 1}) has no clips.`);
      const speechClips = placed.filter(
        (c) =>
          !(c.trackType === "audio" && c.trackIndex === p.musicTrackIndex) &&
          (src.trackIndex === undefined || (c.trackType === "audio" && c.trackIndex === src.trackIndex)) &&
          (!src.projectItemId || c.projectItemId === src.projectItemId) &&
          (!src.mediaPath || sameMediaPath(c.mediaFilePath, src.mediaPath)) &&
          (c.projectItemId || c.mediaFilePath),
      );
      if (!speechClips.length) throw new Error("[NO_SPEECH_FOUND] No clip in the sequence matches speechSource.");
      const groups = new Map<string, Placed[]>();
      for (const c of speechClips) {
        const k = c.projectItemId ?? c.mediaFilePath!;
        groups.set(k, [...(groups.get(k) ?? []), c]);
      }

      const warnings: string[] = [];
      const { regions: raw, used } = await speechRegions(ctx, p, groups, warnings);
      let frame: bigint | undefined;
      try {
        const st = (await ctx.relay.call("sequence.getSettings", p.sequenceId ? { sequenceId: p.sequenceId } : {})) as { timebaseTicksPerFrame?: string };
        if (st?.timebaseTicksPerFrame) frame = BigInt(st.timebaseTicksPerFrame);
      } catch {
        /* keep the 10 ms floor */
      }
      const minRamp = frame && frame > 0n ? frame : ticks(0.01);
      const attack = ticks(p.attackSeconds) > minRamp ? ticks(p.attackSeconds) : minRamp;
      const release = ticks(p.releaseSeconds) > minRamp ? ticks(p.releaseSeconds) : minRamp;
      const regions = mergeRegions(raw, ticks(p.mergeGapSeconds), attack + release).filter((r) => r.end - r.start >= ticks(p.minRegionSeconds));
      if (!regions.length) {
        throw new Error(`[NO_SPEECH_FOUND] No speech was found in the speech clips.${warnings.length ? ` ${warnings.join(" ")}` : ""}`);
      }
      if (regions.length > p.maxRegions) {
        throw new Error(`[TOO_MANY_REGIONS] ${regions.length} speech regions (maxRegions ${p.maxRegions}). Raise mergeGapSeconds to join nearby speech, or raise maxRegions.`);
      }

      const pace = editPacer();
      let written = 0;
      let stopped: string | undefined;
      const perClip: Array<Record<string, unknown>> = [];
      for (const clip of music) {
        const span = { start: BigInt(clip.startTicks!), end: BigInt(clip.endTicks!) };
        const here = regions.filter((r) => r.start - attack < span.end && r.end + release > span.start);
        const row: Record<string, unknown> = { clipIndex: clip.clipIndex, startSeconds: sec(span.start), endSeconds: sec(span.end), regions: here.length };
        perClip.push(row);
        if (!here.length) continue;
        const ref = { sequenceId: p.sequenceId, trackIndex: p.musicTrackIndex, clipIndex: clip.clipIndex };
        let state: VolumeState | undefined;
        try {
          state = (await ctx.relay.call("audio.getVolumeKeyframes", ref)) as VolumeState;
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          warnings.push(`Music clip ${clip.clipIndex}: couldn't read its volume keyframes (${msg.slice(0, 120)}); skipped. Update the PPMCP panel if it is older than this server.`);
          row.skipped = "volume keyframes unreadable";
          continue;
        }
        let existing: Keyframe[] = (state.timeVarying ? state.keyframes : [])
          .filter((k) => typeof k.decibels === "number")
          .map((k) => ({ ticks: BigInt(k.sequenceTicks), db: k.decibels! }));
        const startDb = state.startDecibels ?? 0;
        const rampOf = (r: Region) => ({ start: r.start - attack < span.start ? span.start : r.start - attack, end: r.end + release > span.end ? span.end : r.end + release });
        const keep: Region[] = [];
        for (const r of here) {
          const rs = rampOf(r);
          const clash = existing.filter((k) => k.ticks >= rs.start && k.ticks <= rs.end);
          if (!clash.length) {
            keep.push(r);
            continue;
          }
          if (p.mode === "skip") {
            warnings.push(`Music clip ${clip.clipIndex}: ${sec(r.start)}-${sec(r.end)}s already has ${clash.length} volume keyframe(s); skipped (mode "replace" removes them first).`);
            continue;
          }
          if (!p.dryRun) {
            await pace();
            const res = (await ctx.relay.call("audio.removeVolumeKeyframes", { ...ref, startTicks: String(rs.start), endTicks: String(rs.end) })) as { remaining?: number };
            if (res?.remaining) {
              warnings.push(`Music clip ${clip.clipIndex}: ${res.remaining} keyframe(s) at ${sec(r.start)}-${sec(r.end)}s could not be removed; skipped.`);
              continue;
            }
          }
          existing = existing.filter((k) => k.ticks < rs.start || k.ticks > rs.end);
          keep.push(r);
        }
        // Each region ducks from the level the clip has there.
        const withBase = keep.map((r) => ({ ...r, baseDb: existing.length ? valueAt(existing, r.start - attack, startDb) : startDb }));
        const kfs = clipKeyframes(withBase, { baseDb: startDb, reductionDb: p.reductionDb, attackTicks: attack, releaseTicks: release }, span);
        if (kfs.some((k) => k.db < MIN_DB)) warnings.push(`Music clip ${clip.clipIndex}: the ducked level is below ${MIN_DB} dB, Premiere's floor; it is set to ${MIN_DB} dB.`);
        row.keyframes = kfs.map((k) => ({ seconds: sec(k.ticks), decibels: Math.max(MIN_DB, Math.min(MAX_DB, k.db)) }));
        row.baseDecibels = round3(startDb);
        if (p.dryRun || stopped) continue;
        for (const k of kfs) {
          await pace();
          try {
            await ctx.relay.call("audio.addVolumeKeyframe", { ...ref, atTicks: String(k.ticks), decibels: k.db });
            written++;
          } catch (e) {
            stopped = `Music clip ${clip.clipIndex} at ${sec(k.ticks)}s: ${e instanceof Error ? e.message : String(e)}`;
            warnings.push(`Stopped writing keyframes. ${stopped}`);
            break;
          }
        }
      }

      const method = used.size > 1 ? "transcript+silence" : [...used][0] ?? p.method;
      const regionOut = regions.map((r) => ({ startSeconds: sec(r.start), endSeconds: sec(r.end) }));
      const planned = perClip.reduce((n, r) => n + ((r.keyframes as unknown[] | undefined)?.length ?? 0), 0);
      return {
        text: p.dryRun
          ? `Ducking PLAN (nothing written): ${regions.length} speech region(s) via ${method}, ${planned} keyframe(s) on ${music.length} music clip(s), -${p.reductionDb} dB.${warnings.length ? ` ${warnings.length} warning(s).` : ""}`
          : `Ducked A${p.musicTrackIndex + 1} under ${regions.length} speech region(s) via ${method}: ${written}/${planned} keyframe(s) written, -${p.reductionDb} dB.${warnings.length ? ` ${warnings.length} warning(s).` : ""} Undo with Edit > Undo.`,
        data: { dryRun: p.dryRun, method, regions: regionOut, keyframesWritten: written, keyframesPlanned: planned, clips: perClip, warnings },
      };
    },
  }),
];
