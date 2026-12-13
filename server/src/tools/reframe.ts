import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { defineTool } from "../toolDefinition.js";
import type { RelayClient } from "../relayClient.js";
import { extractVideoFrame, findFfmpeg, probeVideoSize, ticksToSeconds, secondsToTicks } from "../mediaAnalysis.js";
import { anchorFocus, frameClip, targetFrameSize, type Aspect, type Framing, type Point, type Size } from "../reframe.js";
import { editPacer } from "../cutApply.js";

// Reframe a horizontal edit for vertical or square delivery (#16):
// workflow_reframe_sequence and workflow_reframe_preview.
//
// The source sequence is never written to. The tool clones it
// (Sequence.createCloneAction), sets the clone's frame size
// (SequenceSettings.setVideoFrameRect + Sequence.createSetSettingsAction),
// then sets Motion Scale and Position on each video clip of the clone so
// the clip fills the new frame with the chosen point of the picture in the
// middle. Picture sizes come from ffmpeg, because UXP has no frame-size
// getter on a project item.

type Ctx = { relay: RelayClient };

interface SeqClip {
  clipIndex: number;
  name?: string;
  startTicks?: string;
  endTicks?: string;
  inPointTicks?: string;
  outPointTicks?: string;
  speed?: number;
  projectItemId?: string;
  mediaFilePath?: string;
}

interface ParamRead {
  value?: unknown;
  valueType?: string;
  keyframed?: boolean;
}
interface MotionRead {
  hasMotion?: boolean;
  position?: ParamRead;
  scale?: ParamRead;
  scaleWidth?: ParamRead;
  uniformScale?: ParamRead;
  rotation?: ParamRead;
  anchor?: ParamRead;
}

const aspectSchema = z.enum(["9:16", "1:1", "4:5", "16:9", "4:3"]).optional().default("9:16");
const focusSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1).optional().default(0.5),
});

const r3 = (x: number) => Math.round(x * 1000) / 1000;

async function frameSizeOf(ctx: Ctx, sequenceId: string | undefined): Promise<Size & { frameTicks?: bigint }> {
  const st = (await ctx.relay.call("sequence.getSettings", sequenceId ? { sequenceId } : {})) as {
    frameSize?: { width?: number; height?: number };
    videoFrameWidth?: number;
    videoFrameHeight?: number;
    timebaseTicksPerFrame?: string;
  };
  const width = Number(st?.frameSize?.width ?? st?.videoFrameWidth);
  const height = Number(st?.frameSize?.height ?? st?.videoFrameHeight);
  if (!(width > 0 && height > 0)) throw new Error("[UNSUPPORTED_SEQUENCE_CREATE] Couldn't read the sequence frame size (needs Premiere 25.x+ with Sequence.getFrameSize).");
  return { width, height, frameTicks: st?.timebaseTicksPerFrame ? BigInt(st.timebaseTicksPerFrame) : undefined };
}

async function videoTracks(ctx: Ctx, sequenceId: string): Promise<Array<{ trackIndex: number; clips: SeqClip[] }>> {
  const tracks = ((await ctx.relay.call("track.list", { sequenceId })) ?? []) as Array<{ trackType: string; trackIndex: number }>;
  const out: Array<{ trackIndex: number; clips: SeqClip[] }> = [];
  for (const t of tracks.filter((x) => x.trackType === "video")) {
    const clips = ((await ctx.relay.call("clip.list", { sequenceId, trackType: "video", trackIndex: t.trackIndex })) ?? []) as SeqClip[];
    out.push({ trackIndex: t.trackIndex, clips });
  }
  return out;
}

/** Source (media) seconds shown at `seqSeconds` inside a placed clip. */
function sourceSecondsAt(c: SeqClip, seqSeconds: number): number {
  const start = ticksToSeconds(c.startTicks ?? "0");
  const end = ticksToSeconds(c.endTicks ?? "0");
  const inP = ticksToSeconds(c.inPointTicks ?? "0");
  const outP = c.outPointTicks ? ticksToSeconds(c.outPointTicks) : undefined;
  const ratio = outP !== undefined && end > start && outP > inP ? (outP - inP) / (end - start) : Math.abs(c.speed ?? 1) || 1;
  return Math.max(0, inP + (seqSeconds - start) * ratio);
}

function isNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}
function asPoint(v: unknown): Point | undefined {
  // Some Premiere builds hand a point back as the text "x,y" instead of {x, y}.
  if (typeof v === "string") {
    const m = /^\s*(-?[\d.]+(?:e[+-]?\d+)?)\s*,\s*(-?[\d.]+(?:e[+-]?\d+)?)\s*$/i.exec(v);
    if (!m) return undefined;
    const x = Number(m[1]);
    const y = Number(m[2]);
    return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : undefined;
  }
  return v && typeof v === "object" && isNum((v as Point).x) && isNum((v as Point).y) ? (v as Point) : undefined;
}

/** Why a clip's existing Motion settings make a reframe unsafe, or undefined. */
function motionBlocker(m: MotionRead | undefined): string | undefined {
  if (!m || m.hasMotion === false) return "NO_MOTION: the clip has no Motion effect to set.";
  if (m.position?.keyframed || m.scale?.keyframed) return "KEYFRAMED_MOTION: Position or Scale is keyframed; a reframe would remove that animation. Reframe this clip by hand, or remove its keyframes and run again.";
  if (m.uniformScale?.value === false) return "NON_UNIFORM_SCALE: Uniform Scale is off for this clip.";
  const rot = m.rotation?.value;
  if (isNum(rot) && Math.abs(rot) > 0.01) return `ROTATED: the clip is rotated ${r3(rot)} degrees; covering the frame needs a different scale.`;
  const a = asPoint(m.anchor?.value);
  if (a && (Math.abs(a.x - 0.5) > 0.002 || Math.abs(a.y - 0.5) > 0.002)) return "MOVED_ANCHOR: the Anchor Point isn't at the picture's centre.";
  return undefined;
}

interface FocusInput {
  trackIndex?: number;
  clipIndex: number;
  x: number;
  y: number;
  atSeconds?: number;
}

interface ClipPlan {
  trackIndex: number;
  clipIndex: number;
  name?: string;
  pictureSize: Size;
  sizeSource: "media" | "assumedSequenceSize";
  scale: number;
  /** One entry = static; more = Position keyframes (seconds from clip start). */
  keys: Array<{ atSeconds: number; focus: Point; position: Point; clamped: boolean }>;
  visible: Framing["visible"];
  previousScale?: number;
}

interface Skipped {
  trackIndex: number;
  clipIndex: number;
  name?: string;
  reason: string;
}

async function planReframe(
  ctx: Ctx,
  sequenceId: string,
  target: Size,
  sourceFrame: Size,
  p: { anchor: "center" | "left" | "right"; zoom: number; focus: FocusInput[]; animate: boolean; assumeSequenceSize: boolean; readMotion: boolean },
) {
  const tracks = await videoTracks(ctx, sequenceId);
  const plans: ClipPlan[] = [];
  const skipped: Skipped[] = [];
  const notReframed: Skipped[] = [];
  const warnings: string[] = [];
  const probeCache = new Map<string, Size | null>();
  const base = anchorFocus(p.anchor);
  const known = new Set(tracks.flatMap((t) => t.clips.map((c) => `${t.trackIndex}:${c.clipIndex}`)));
  for (const f of p.focus) {
    const ti = f.trackIndex ?? 0;
    if (!known.has(`${ti}:${f.clipIndex}`)) throw new Error(`[CLIP_NOT_FOUND] focus names V${ti + 1} clip ${f.clipIndex}, which isn't in the sequence.`);
  }
  let scale100Warned = false;
  for (const t of tracks) {
    for (const c of t.clips) {
      const id = { trackIndex: t.trackIndex, clipIndex: c.clipIndex, name: c.name };
      if (!c.mediaFilePath) {
        notReframed.push({ ...id, reason: "No media file (a title, graphic, adjustment layer or nested sequence). It keeps its old position; check it sits inside the new frame." });
        continue;
      }
      let pic: Size | null | undefined = probeCache.get(c.mediaFilePath);
      if (pic === undefined) {
        const pr = probeVideoSize(c.mediaFilePath);
        pic = pr ? { width: pr.width, height: pr.height } : null;
        probeCache.set(c.mediaFilePath, pic);
      }
      let sizeSource: ClipPlan["sizeSource"] = "media";
      if (!pic) {
        if (!p.assumeSequenceSize) {
          skipped.push({ ...id, reason: "UNKNOWN_SOURCE_SIZE: ffmpeg couldn't read the picture size (offline media or audio only). Pass assumeSequenceSize: true if it matches the source sequence frame." });
          continue;
        }
        pic = sourceFrame;
        sizeSource = "assumedSequenceSize";
      }
      let previousScale: number | undefined;
      if (p.readMotion) {
        let m: MotionRead | undefined;
        try {
          m = (await ctx.relay.call("effect.getMotion", { sequenceId, trackType: "video", trackIndex: t.trackIndex, clipIndex: c.clipIndex })) as MotionRead;
        } catch (e) {
          skipped.push({ ...id, reason: `MOTION_UNREADABLE: ${e instanceof Error ? e.message : String(e)}` });
          continue;
        }
        const block = motionBlocker(m);
        if (block) {
          skipped.push({ ...id, reason: block });
          continue;
        }
        const s = m?.scale?.value;
        if (isNum(s)) {
          previousScale = s;
          if (!scale100Warned && Math.abs(s - 100) < 0.01 && (pic.width !== sourceFrame.width || pic.height !== sourceFrame.height)) {
            scale100Warned = true;
            warnings.push(
              "Some clips differ in size from the sequence but sit at Scale 100. If they use Scale to Frame Size, Premiere measures Scale from the fitted size, so the new framing will be too large: turn it off on those clips (Set to Frame Size is fine) or check them with workflow_reframe_preview.",
            );
          }
        }
      }
      const fs_ = p.focus.filter((f) => (f.trackIndex ?? 0) === t.trackIndex && f.clipIndex === c.clipIndex);
      const dur = ticksToSeconds(c.endTicks ?? "0") - ticksToSeconds(c.startTicks ?? "0");
      const points = (fs_.length ? fs_ : [{ x: base.x, y: base.y, atSeconds: undefined }])
        .map((f) => ({ focus: { x: f.x, y: f.y }, atSeconds: Math.min(Math.max(0, f.atSeconds ?? 0), Math.max(0, dur)) }))
        .sort((a, b) => a.atSeconds - b.atSeconds);
      const used = p.animate && points.length > 1 ? points : [points[0]!];
      if (!p.animate && points.length > 1) warnings.push(`V${t.trackIndex + 1} clip ${c.clipIndex}: animate is off, so only the first focus point is used.`);
      const keys = used.map((k) => {
        const f = frameClip(pic as Size, target, k.focus, p.zoom);
        return { atSeconds: r3(k.atSeconds), focus: k.focus, position: f.position, clamped: f.clamped, framing: f };
      });
      const first = keys[0]!.framing;
      plans.push({
        ...id,
        pictureSize: pic,
        sizeSource,
        scale: first.scale,
        keys: keys.map(({ framing: _f, ...k }) => k),
        visible: first.visible,
        previousScale,
      });
    }
  }
  return { plans, skipped, notReframed, warnings, tracks };
}

function layoutKey(tracks: Array<{ trackIndex: number; clips: SeqClip[] }>): string {
  return JSON.stringify(tracks.map((t) => [t.trackIndex, t.clips.map((c) => [c.startTicks, c.endTicks, c.projectItemId ?? null])]));
}

export const reframeTools = [
  defineTool({
    name: "workflow_reframe_sequence",
    title: "Reframe a sequence to vertical or square",
    description:
      "Make a vertical (9:16), square (1:1) or 4:5 version of a horizontal edit. The source sequence is never changed: the tool clones it, sets the clone's frame size (keeping the short side, e.g. 1920x1080 -> 1080x1920), then sets Motion Scale and Position on every video clip so it fills the new frame. By default the picture centre stays in the middle; anchor left/right, or focus points per clip (x, y in the clip's own picture, 0-1, as workflow_reframe_preview shows it) move the crop. Several focus points on one clip with atSeconds (from the clip's start) become Position keyframes, so the crop follows the subject. Use dryRun first: it returns the plan without touching Premiere. If this Premiere can't resize a cloned sequence, the error says which clone it made; set its frame size by hand (Sequence > Sequence Settings) and run again with targetSequenceId. Clips with keyframed Position/Scale, rotation, a moved anchor or no media file (titles, graphics, nested sequences) are left as they are and listed. No face or subject tracking: you choose the focus. Errors: [UNSUPPORTED_SEQUENCE_CREATE], [CLIP_NOT_FOUND], [UNKNOWN_SOURCE_SIZE], [INVALID_PARAMS], [FFMPEG_NOT_FOUND].",
    inputSchema: {
      sourceSequenceId: z.string().describe("The horizontal sequence to reframe. It is only read."),
      targetSequenceId: z
        .string()
        .optional()
        .describe("A copy of the source that already has the new frame size (made by hand). When given, no clone is made and only this sequence is written."),
      aspect: aspectSchema,
      frameWidth: z.number().int().min(16).max(16384).optional().describe("Exact new frame width; with frameHeight overrides aspect."),
      frameHeight: z.number().int().min(16).max(16384).optional(),
      name: z.string().max(200).optional().describe("Name of the clone. Default: source name + ' (9x16)'."),
      anchor: z.enum(["center", "left", "right"]).optional().default("center"),
      zoom: z.number().min(1).max(4).optional().default(1).describe("Extra zoom on top of the fill scale (1 = just fills the frame)."),
      focus: z
        .array(focusSchema.extend({ trackIndex: z.number().int().min(0).optional(), clipIndex: z.number().int().min(0), atSeconds: z.number().min(0).optional() }))
        .max(500)
        .optional()
        .default([]),
      animate: z.boolean().optional().default(true).describe("Several focus points on a clip become Position keyframes; false uses only the first."),
      assumeSequenceSize: z.boolean().optional().default(false).describe("When ffmpeg can't read a clip's picture size, assume it matches the source sequence frame instead of skipping the clip."),
      dryRun: z.boolean().optional().default(false),
    },
    handler: async (p, ctx) => {
      if ((p.frameWidth === undefined) !== (p.frameHeight === undefined)) throw new Error("[INVALID_PARAMS] Pass both frameWidth and frameHeight, or neither.");
      if (!findFfmpeg()) throw new Error("[FFMPEG_NOT_FOUND] Reframing needs ffmpeg to read each clip's picture size. Install it and put it on PATH, or set FFMPEG_PATH.");
      if (p.targetSequenceId && p.targetSequenceId === p.sourceSequenceId) throw new Error("[INVALID_PARAMS] targetSequenceId must be a copy, not the source sequence itself.");
      const sourceFrame = await frameSizeOf(ctx, p.sourceSequenceId);
      let target: Size = p.frameWidth && p.frameHeight ? { width: p.frameWidth, height: p.frameHeight } : targetFrameSize(sourceFrame, p.aspect as Aspect);
      if (p.targetSequenceId) {
        const tf = await frameSizeOf(ctx, p.targetSequenceId);
        if (tf.width === sourceFrame.width && tf.height === sourceFrame.height && (target.width !== tf.width || target.height !== tf.height)) {
          throw new Error(`[INVALID_PARAMS] The target sequence is still ${tf.width}x${tf.height}, the same as the source. Set its frame size first (Sequence > Sequence Settings).`);
        }
        target = { width: tf.width, height: tf.height };
      }
      const opts = { anchor: p.anchor, zoom: p.zoom, focus: p.focus as FocusInput[], animate: p.animate, assumeSequenceSize: p.assumeSequenceSize };
      const plan = await planReframe(ctx, p.sourceSequenceId, target, sourceFrame, { ...opts, readMotion: true });

      const summary = (verb: string, id?: string) =>
        `${verb} ${plan.plans.length} clip(s) for ${target.width}x${target.height}${id ? ` in sequence ${id}` : ""}; ${plan.skipped.length} skipped, ${plan.notReframed.length} without media left as they are.`;
      const planOut = plan.plans.map((c) => ({
        trackIndex: c.trackIndex,
        clipIndex: c.clipIndex,
        name: c.name,
        pictureSize: c.pictureSize,
        sizeSource: c.sizeSource,
        scale: c.scale,
        position: c.keys[0]!.position,
        keyframes: c.keys.length > 1 ? c.keys : undefined,
        clamped: c.keys.some((k) => k.clamped) || undefined,
        visible: c.visible,
        previousScale: c.previousScale,
      }));
      if (plan.plans.some((c) => c.keys.some((k) => k.clamped)))
        plan.warnings.push("Some focus points are too close to the picture edge to be centred; those clips are framed as far toward them as the picture allows (clamped).");
      if (p.dryRun) {
        return {
          text: `Dry run: ${summary("would reframe")} Nothing was changed.`,
          data: { dryRun: true, sourceSequenceId: p.sourceSequenceId, sourceFrameSize: { width: sourceFrame.width, height: sourceFrame.height }, frameSize: target, clips: planOut, skipped: plan.skipped, notReframed: plan.notReframed, warnings: plan.warnings },
        };
      }
      if (!plan.plans.length) throw new Error(`[INVALID_PARAMS] No video clip can be reframed. ${plan.skipped.map((s) => `V${s.trackIndex + 1}#${s.clipIndex}: ${s.reason}`).join(" ") || "The sequence has no video clips with media."}`);

      // The sequence that gets written: a clone, or the given copy.
      let targetId = p.targetSequenceId;
      let cloneName: string | undefined;
      const cloneNotes: string[] = [];
      if (!targetId) {
        const res = (await ctx.relay.call("sequence.cloneReframe", {
          sequenceId: p.sourceSequenceId,
          width: target.width,
          height: target.height,
          name: p.name,
          suffix: ` (${p.frameWidth ? `${target.width}x${target.height}` : (p.aspect as string).replace(":", "x")})`,
        })) as { sequenceId?: string; name?: string; resized?: boolean; resizeError?: string; renameError?: string; frameSize?: Size };
        if (!res?.sequenceId) throw new Error("[UNSUPPORTED_SEQUENCE_CREATE] Premiere didn't return the cloned sequence.");
        if (!res.resized)
          throw new Error(
            `[UNSUPPORTED_SEQUENCE_CREATE] The clone "${res.name ?? res.sequenceId}" (${res.sequenceId}) was made, but this Premiere couldn't change its frame size${res.resizeError ? ` (${res.resizeError})` : ""}. Set it to ${target.width}x${target.height} in Sequence > Sequence Settings, then run again with targetSequenceId: "${res.sequenceId}". The source sequence wasn't changed.`,
          );
        if (res.renameError) cloneNotes.push(`The clone couldn't be renamed: ${res.renameError}`);
        targetId = res.sequenceId;
        cloneName = res.name;
      }

      // The copy must have the same clips in the same places, or the clip indexes don't line up.
      const got = await frameSizeOf(ctx, targetId);
      if (got.width !== target.width || got.height !== target.height)
        throw new Error(`[UNSUPPORTED_SEQUENCE_CREATE] Sequence ${targetId} reports ${got.width}x${got.height}, not ${target.width}x${target.height}. Nothing was reframed.`);
      const targetTracks = await videoTracks(ctx, targetId);
      if (layoutKey(targetTracks) !== layoutKey(plan.tracks))
        throw new Error(`[INVALID_PARAMS] Sequence ${targetId} doesn't have the same video clips in the same places as the source, so its clips can't be matched. Nothing was reframed.`);
      // Keyframes or rotation on the copy (made by hand) block a clip just as on the source.
      const pace = editPacer();
      const results: Array<Record<string, unknown>> = [];
      const failed: Skipped[] = [];
      for (const c of plan.plans) {
        const addr = { sequenceId: targetId, trackType: "video", trackIndex: c.trackIndex, clipIndex: c.clipIndex };
        if (p.targetSequenceId) {
          const m = (await ctx.relay.call("effect.getMotion", addr).catch(() => undefined)) as MotionRead | undefined;
          const block = motionBlocker(m);
          if (block) {
            failed.push({ trackIndex: c.trackIndex, clipIndex: c.clipIndex, name: c.name, reason: block });
            continue;
          }
        }
        const clip = targetTracks.find((t) => t.trackIndex === c.trackIndex)!.clips.find((x) => x.clipIndex === c.clipIndex)!;
        try {
          await pace();
          await ctx.relay.call("effect.setTransform", { ...addr, scale: c.scale });
          if (c.keys.length === 1) {
            await pace();
            await ctx.relay.call("effect.setTransform", { ...addr, x: c.keys[0]!.position.x, y: c.keys[0]!.position.y });
          } else {
            const start = BigInt(clip.startTicks || "0");
            const end = BigInt(clip.endTicks || "0");
            const ft = got.frameTicks && got.frameTicks > 0n ? got.frameTicks : undefined;
            for (const k of c.keys) {
              // On a frame of the sequence, inside the clip.
              let at = start + BigInt(secondsToTicks(k.atSeconds));
              if (ft) at = ((at + ft / 2n) / ft) * ft;
              if (ft && end - ft >= start && at > end - ft) at = end - ft;
              if (at < start) at = start;
              await pace();
              await ctx.relay.call("effect.setTransform", { ...addr, x: k.position.x, y: k.position.y, atTicks: String(at) });
            }
          }
          const back = (await ctx.relay.call("effect.getMotion", addr).catch(() => undefined)) as MotionRead | undefined;
          const bs = back?.scale?.value;
          const bp = asPoint(back?.position?.value);
          const verified =
            isNum(bs) &&
            Math.abs(bs - c.scale) < 0.05 &&
            (c.keys.length > 1 ? back?.position?.keyframed === true : !!bp && Math.abs(bp.x - c.keys[0]!.position.x) < 0.002 && Math.abs(bp.y - c.keys[0]!.position.y) < 0.002);
          results.push({ trackIndex: c.trackIndex, clipIndex: c.clipIndex, name: c.name, scale: c.scale, position: c.keys[0]!.position, keyframes: c.keys.length > 1 ? c.keys : undefined, verified });
        } catch (e) {
          failed.push({ trackIndex: c.trackIndex, clipIndex: c.clipIndex, name: c.name, reason: e instanceof Error ? e.message : String(e) });
        }
      }
      const unverified = results.filter((r) => !r.verified).length;
      if (unverified) plan.warnings.push(`${unverified} clip(s) didn't read back the values that were set; check them in Effect Controls.`);
      return {
        text: `${summary("Reframed", targetId)}${failed.length ? ` ${failed.length} clip(s) failed.` : ""}${p.targetSequenceId ? "" : ` The clone is "${cloneName ?? targetId}"; the source is unchanged.`}`,
        data: {
          targetSequenceId: targetId,
          targetName: cloneName,
          sourceSequenceId: p.sourceSequenceId,
          frameSize: target,
          clips: results,
          failed,
          skipped: plan.skipped,
          notReframed: plan.notReframed,
          warnings: [...plan.warnings, ...cloneNotes],
        },
      };
    },
  }),

  defineTool({
    name: "workflow_reframe_preview",
    title: "Preview a reframe crop",
    description:
      "Show one frame of a clip's own media with the part that stays visible after a reframe drawn as a yellow box, so you can choose focus points for workflow_reframe_sequence. Returns the image, the picture size and the framing (scale, position, visible area). x/y of a focus point are fractions of this picture (0,0 top left). atSeconds is measured from the clip's start in the sequence (default: its middle). Read-only. Errors: [CLIP_NOT_FOUND], [UNKNOWN_SOURCE_SIZE], [FFMPEG_NOT_FOUND].",
    inputSchema: {
      sequenceId: z.string(),
      trackIndex: z.number().int().min(0).optional().default(0),
      clipIndex: z.number().int().min(0),
      atSeconds: z.number().min(0).optional(),
      aspect: aspectSchema,
      frameWidth: z.number().int().min(16).max(16384).optional(),
      frameHeight: z.number().int().min(16).max(16384).optional(),
      focus: focusSchema.optional(),
      anchor: z.enum(["center", "left", "right"]).optional().default("center"),
      zoom: z.number().min(1).max(4).optional().default(1),
      maxWidth: z.number().int().min(160).max(1920).optional().default(960),
    },
    handler: async (p, ctx) => {
      if (!findFfmpeg()) throw new Error("[FFMPEG_NOT_FOUND] The preview needs ffmpeg. Install it and put it on PATH, or set FFMPEG_PATH.");
      if ((p.frameWidth === undefined) !== (p.frameHeight === undefined)) throw new Error("[INVALID_PARAMS] Pass both frameWidth and frameHeight, or neither.");
      const clips = ((await ctx.relay.call("clip.list", { sequenceId: p.sequenceId, trackType: "video", trackIndex: p.trackIndex }).catch(() => [])) ?? []) as SeqClip[];
      const c = clips.find((x) => x.clipIndex === p.clipIndex);
      if (!c) throw new Error(`[CLIP_NOT_FOUND] No clip ${p.clipIndex} on V${p.trackIndex + 1}.`);
      if (!c.mediaFilePath) throw new Error(`[UNKNOWN_SOURCE_SIZE] V${p.trackIndex + 1} clip ${p.clipIndex} has no media file (title, graphic or nested sequence).`);
      const pr = probeVideoSize(c.mediaFilePath);
      if (!pr) throw new Error(`[UNKNOWN_SOURCE_SIZE] ffmpeg couldn't read the picture size of ${path.basename(c.mediaFilePath)}.`);
      const pic = { width: pr.width, height: pr.height };
      const sourceFrame = await frameSizeOf(ctx, p.sequenceId);
      const target = p.frameWidth && p.frameHeight ? { width: p.frameWidth, height: p.frameHeight } : targetFrameSize(sourceFrame, p.aspect as Aspect);
      const focus = p.focus ?? anchorFocus(p.anchor);
      const f = frameClip(pic, target, focus, p.zoom);
      const start = ticksToSeconds(c.startTicks ?? "0");
      const dur = Math.max(0, ticksToSeconds(c.endTicks ?? "0") - start);
      const at = Math.min(p.atSeconds ?? dur / 2, dur);
      const srcAt = sourceSecondsAt(c, start + at);
      const out = path.join(os.tmpdir(), `ppmcp-reframe-${randomBytes(6).toString("hex")}.png`);
      try {
        if (!extractVideoFrame(c.mediaFilePath, srcAt, out, { maxWidth: p.maxWidth, box: f.visible })) throw new Error(`[UNKNOWN_SOURCE_SIZE] ffmpeg couldn't read a frame at ${r3(srcAt)} s of ${path.basename(c.mediaFilePath)}.`);
        const buf = fs.readFileSync(out);
        return {
          text: `V${p.trackIndex + 1} clip ${p.clipIndex} at ${r3(at)} s (media ${r3(srcAt)} s): picture ${pic.width}x${pic.height}, frame ${target.width}x${target.height}, scale ${f.scale}%, position (${f.position.x}, ${f.position.y})${f.clamped ? ", focus clamped to the picture edge" : ""}. The yellow box is what stays visible.`,
          data: { pictureSize: pic, pixelAspect: pr.pixelAspect, rotation: pr.rotation, frameSize: target, atSeconds: r3(at), mediaSeconds: r3(srcAt), focus, ...f },
          images: [{ data: buf.toString("base64"), mimeType: "image/png" }],
        };
      } finally {
        fs.rmSync(out, { force: true });
      }
    },
  }),
];
