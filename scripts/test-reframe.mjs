#!/usr/bin/env node
/**
 * Reframing to vertical / square (#16).
 *  1. Framing math: target sizes, fill scale, focus point, clamping at the
 *     picture edge, zoom.
 *  2. ffmpeg probe parsing: plain, anamorphic (SAR) and rotated phone video.
 *  3. End-to-end against a mocked Premiere: dry run, clone + resize, a
 *     clone that can't be resized, a hand-made target copy, keyframed and
 *     graphics clips left alone, Position keyframes from several focus
 *     points, the preview image — and the source sequence never written.
 * Without ffmpeg, part 3 is skipped. Run after `npm run build --workspace=server`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

process.env.PPMCP_MIN_TOOL_MS = "0";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const imp = (rel) => import(pathToFileURL(path.join(root, rel)).href);
const { findFfmpeg, parseVideoProbe, probeVideoSize } = await imp("server/dist/mediaAnalysis.js");
const { targetFrameSize, frameClip, anchorFocus } = await imp("server/dist/reframe.js");
const { reframeTools } = await imp("server/dist/tools/reframe.js");
const { z } = await import("zod");

const HAVE_FFMPEG = !!findFfmpeg() && spawnSync(findFfmpeg(), ["-version"], { windowsHide: true }).status === 0;
if (!HAVE_FFMPEG) console.log("ffmpeg not found: the end-to-end tool tests are skipped.");

const T = 254016000000n;
const s2t = (s) => String(BigInt(Math.round(s * 25)) * (T / 25n));
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n     ${String(e.stack ?? e.message).split("\n").slice(0, 30).join("\n     ")}`);
  }
}

// ---- 1. framing math ----
await test("target sizes keep the short side and are even", () => {
  assert.deepEqual(targetFrameSize({ width: 1920, height: 1080 }, "9:16"), { width: 1080, height: 1920 });
  assert.deepEqual(targetFrameSize({ width: 1920, height: 1080 }, "1:1"), { width: 1080, height: 1080 });
  assert.deepEqual(targetFrameSize({ width: 1920, height: 1080 }, "4:5"), { width: 1080, height: 1350 });
  assert.deepEqual(targetFrameSize({ width: 3840, height: 2160 }, "9:16"), { width: 2160, height: 3840 });
  assert.deepEqual(targetFrameSize({ width: 1280, height: 720 }, "4:5"), { width: 720, height: 900 });
  assert.deepEqual(targetFrameSize({ width: 1080, height: 1920 }, "16:9"), { width: 1920, height: 1080 });
});

await test("1920x1080 into 9:16, centred: scale fills the height, position centre", () => {
  const f = frameClip({ width: 1920, height: 1080 }, { width: 1080, height: 1920 }, anchorFocus("center"));
  assert.equal(f.scale, 177.78); // 1920/1080, rounded up
  assert.deepEqual(f.position, { x: 0.5, y: 0.5 });
  assert.equal(f.clamped, false);
  assert.ok(near(f.visible.x1 - f.visible.x0, 1080 / (1920 * 1.7778), 1e-4));
  assert.ok(near(f.visible.y0, 0, 1e-4) && near(f.visible.y1, 1, 1e-4));
});

await test("scale never leaves a gap: rendered picture covers the frame", () => {
  for (const [mw, mh, tw, th] of [[1920, 1080, 1080, 1920], [1920, 1080, 1080, 1350], [3840, 2160, 1080, 1920], [1440, 1080, 1080, 1080], [1000, 999, 1080, 1920]]) {
    const f = frameClip({ width: mw, height: mh }, { width: tw, height: th }, { x: 0.5, y: 0.5 });
    assert.ok((mw * f.scale) / 100 >= tw - 1e-6 && (mh * f.scale) / 100 >= th - 1e-6, `${mw}x${mh} -> ${tw}x${th} at ${f.scale}`);
  }
});

await test("focus on the right third moves the picture left; edges clamp", () => {
  const tgt = { width: 1080, height: 1920 };
  const pic = { width: 1920, height: 1080 };
  const f = frameClip(pic, tgt, { x: 2 / 3, y: 0.5 });
  const imgW = 1920 * (f.scale / 100);
  // focus point lands in the middle of the frame
  assert.ok(near(f.position.x * 1080 + (2 / 3 - 0.5) * imgW, 540, 0.5));
  assert.equal(f.clamped, false);
  const right = frameClip(pic, tgt, anchorFocus("right"));
  assert.equal(right.clamped, true);
  assert.ok(near(right.visible.x1, 1, 1e-4), "right edge of the picture at the right edge of the frame");
  const left = frameClip(pic, tgt, anchorFocus("left"));
  assert.ok(near(left.visible.x0, 0, 1e-4));
  // the picture's right edge sits exactly on the frame's right edge
  assert.ok(near(right.position.x * 1080 + imgW / 2, 1080, 0.5));
});

await test("zoom crops further and lets the focus move vertically", () => {
  const f = frameClip({ width: 1920, height: 1080 }, { width: 1080, height: 1920 }, { x: 0.5, y: 0.25 }, 1.5);
  assert.ok(near(f.scale, 266.67, 0.01));
  assert.ok(f.position.y > 0.5, "picture moves down so its upper part is centred");
  assert.ok(near(f.visible.y1 - f.visible.y0, 1 / 1.5, 1e-3));
  assert.throws(() => frameClip({ width: 0, height: 1080 }, { width: 1080, height: 1920 }, { x: 0.5, y: 0.5 }), /UNKNOWN_SOURCE_SIZE/);
});

// ---- 2. probe parsing ----
await test("probe: plain, anamorphic and rotated video", () => {
  const plain = parseVideoProbe("  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709, progressive), 1920x1080 [SAR 1:1 DAR 16:9], 8000 kb/s, 25 fps");
  assert.deepEqual([plain.width, plain.height, plain.pixelAspect, plain.rotation], [1920, 1080, 1, 0]);
  const ana = parseVideoProbe("Stream #0:0: Video: h264 (High), yuv420p(progressive), 1440x1080 [SAR 4:3 DAR 16:9], 25 fps");
  assert.deepEqual([ana.width, ana.height, ana.codedWidth], [1920, 1080, 1440]);
  const phone = parseVideoProbe(
    "Stream #0:0[0x1](und): Video: hevc (Main) (hvc1 / 0x31637668), yuv420p(tv, bt709), 1920x1080, 9000 kb/s, 30 fps\n    Side data:\n      displaymatrix: rotation of -90.00 degrees",
  );
  assert.deepEqual([phone.width, phone.height, phone.rotation], [1080, 1920, -90]);
  const png = parseVideoProbe("Stream #0:0: Video: png, rgb24(pc), 1000x800, 25 fps");
  assert.deepEqual([png.width, png.height], [1000, 800]);
  assert.equal(parseVideoProbe("Stream #0:0: Audio: aac (LC), 48000 Hz, stereo"), null);
});

// ---- 3. end to end ----
const tool = (n) => reframeTools.find((t) => t.name === n);
const call = async (name, ctx, params) => tool(name).handler(z.object(tool(name).inputSchema).parse(params), ctx);

if (HAVE_FFMPEG) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ppmcp-reframe-"));
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  const mk = (name, size, extra = []) => {
    const f = path.join(dir, name);
    const r = spawnSync(findFfmpeg(), ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `testsrc=size=${size}:rate=25:duration=4`, ...extra, "-c:v", "libx264", "-pix_fmt", "yuv420p", f]);
    assert.equal(r.status, 0, String(r.stderr));
    return f;
  };
  const hd = mk("hd.mp4", "1920x1080");
  const ana = mk("ana.mp4", "1440x1080", ["-vf", "setsar=4/3"]);
  const uhd = mk("uhd.mp4", "3840x2160");

  await test("probeVideoSize reads display size from real files", () => {
    assert.deepEqual([probeVideoSize(hd).width, probeVideoSize(hd).height], [1920, 1080]);
    assert.deepEqual([probeVideoSize(ana).width, probeVideoSize(ana).height], [1920, 1080]);
    assert.equal(probeVideoSize(path.join(dir, "missing.mp4")), null);
  });

  /** A mocked Premiere with one 1920x1080 sequence "src". */
  function mockPremiere({ cloneResizes = true, keyframedClip = -1 } = {}) {
    const motion = () => ({
      hasMotion: true,
      position: { value: { x: 0.5, y: 0.5 }, valueType: "point", keyframed: false },
      scale: { value: 100, valueType: "number", keyframed: false },
      uniformScale: { value: true, valueType: "boolean", keyframed: false },
      rotation: { value: 0, valueType: "number", keyframed: false },
      anchor: { value: { x: 0.5, y: 0.5 }, valueType: "point", keyframed: false },
      keys: [],
    });
    const clip = (i, start, end, file, extra = {}) => ({ clipIndex: i, name: file ? path.basename(file) : "Title", startTicks: s2t(start), endTicks: s2t(end), inPointTicks: s2t(1), outPointTicks: s2t(1 + end - start), mediaFilePath: file, projectItemId: `pi${i}`, ...extra });
    const seqs = {
      src: {
        name: "Edit",
        frame: { width: 1920, height: 1080 },
        video: [[clip(0, 0, 2, hd), clip(1, 2, 3, ana), clip(2, 3, 5, uhd)], [clip(0, 1, 3, undefined)]],
        motion: {},
      },
    };
    for (const s of Object.values(seqs)) s.video.forEach((tr, ti) => tr.forEach((c) => (s.motion[`${ti}:${c.clipIndex}`] = motion())));
    if (keyframedClip >= 0) seqs.src.motion[`0:${keyframedClip}`].position.keyframed = true;
    const writes = [];
    const ctx = {
      relay: {
        call: async (m, p) => {
          const seq = seqs[p.sequenceId ?? "src"];
          switch (m) {
            case "sequence.getSettings":
              return { frameSize: { ...seq.frame }, timebaseTicksPerFrame: String(T / 25n) };
            case "track.list":
              return [...seq.video.map((_, i) => ({ trackType: "video", trackIndex: i })), { trackType: "audio", trackIndex: 0 }];
            case "clip.list":
              return p.trackType === "video" ? structuredClone(seq.video[p.trackIndex] ?? []) : [];
            case "effect.getMotion":
              return structuredClone(seq.motion[`${p.trackIndex}:${p.clipIndex}`]);
            case "sequence.cloneReframe": {
              const id = `clone${Object.keys(seqs).length}`;
              const c = structuredClone(seq);
              c.name = p.name ?? `${seq.name}${p.suffix ?? " Copy"}`;
              seqs[id] = c;
              if (!cloneResizes) return { sequenceId: id, name: c.name, resized: false, resizeError: "createSetSettingsAction is not a function" };
              c.frame = { width: p.width, height: p.height };
              return { sequenceId: id, name: c.name, resized: true, frameSize: c.frame };
            }
            case "effect.setTransform": {
              writes.push({ ...p });
              const mo = seq.motion[`${p.trackIndex}:${p.clipIndex}`];
              if (p.scale !== undefined) mo.scale = { value: p.scale, valueType: "number", keyframed: false };
              if (p.x !== undefined) {
                if (p.atTicks) {
                  mo.keys.push({ atTicks: p.atTicks, x: p.x, y: p.y });
                  mo.position = { value: { x: mo.keys[0].x, y: mo.keys[0].y }, valueType: "point", keyframed: true };
                } else mo.position = { value: { x: p.x, y: p.y }, valueType: "point", keyframed: false };
              }
              return {};
            }
            default:
              throw new Error(`unexpected relay call ${m}`);
          }
        },
      },
    };
    return { ctx, seqs, writes };
  }
  const srcUntouched = (writes) => assert.ok(!writes.some((w) => (w.sequenceId ?? "src") === "src"), "nothing was written to the source sequence");

  await test("dry run plans every clip, reports the title, changes nothing", async () => {
    const { ctx, writes, seqs } = mockPremiere();
    const r = await call("workflow_reframe_sequence", ctx, { sourceSequenceId: "src", dryRun: true });
    assert.equal(writes.length, 0);
    assert.equal(Object.keys(seqs).length, 1, "no clone in a dry run");
    assert.deepEqual(r.data.frameSize, { width: 1080, height: 1920 });
    assert.equal(r.data.clips.length, 3);
    assert.deepEqual(r.data.clips.map((c) => c.scale), [177.78, 177.78, 88.89]);
    assert.equal(r.data.notReframed.length, 1);
    assert.match(r.data.notReframed[0].reason, /No media file/);
    assert.ok(r.data.warnings.some((w) => /Scale to Frame Size/.test(w)), "UHD at Scale 100 gets the Scale to Frame Size warning");
  });

  await test("apply: clones, resizes, sets scale/position on the clone only, verifies", async () => {
    const { ctx, writes, seqs } = mockPremiere();
    const r = await call("workflow_reframe_sequence", ctx, { sourceSequenceId: "src", aspect: "1:1", focus: [{ clipIndex: 0, x: 0.7 }] });
    const id = r.data.targetSequenceId;
    assert.ok(id && id !== "src");
    assert.equal(seqs[id].name, "Edit (1x1)");
    assert.deepEqual(seqs[id].frame, { width: 1080, height: 1080 });
    srcUntouched(writes);
    assert.equal(r.data.clips.length, 3);
    assert.ok(r.data.clips.every((c) => c.verified));
    assert.equal(seqs[id].motion["0:0"].scale.value, 100);
    assert.ok(seqs[id].motion["0:0"].position.value.x < 0.5, "focus right of centre moves the picture left");
    assert.equal(seqs.src.motion["0:0"].scale.value, 100);
  });

  await test("several focus points become Position keyframes at clip start + atSeconds", async () => {
    const { ctx, writes, seqs } = mockPremiere();
    const r = await call("workflow_reframe_sequence", ctx, {
      sourceSequenceId: "src",
      focus: [
        { clipIndex: 2, x: 0.3, atSeconds: 0 },
        { clipIndex: 2, x: 0.7, atSeconds: 1.5 },
      ],
    });
    const mo = seqs[r.data.targetSequenceId].motion["0:2"];
    assert.equal(mo.keys.length, 2);
    assert.deepEqual(mo.keys.map((k) => k.atTicks), [s2t(3), s2t(4.5)]);
    assert.ok(mo.keys[0].x > mo.keys[1].x);
    assert.ok(r.data.clips.find((c) => c.clipIndex === 2).verified);
    srcUntouched(writes);
  });

  await test("a clone that can't be resized is [UNSUPPORTED_SEQUENCE_CREATE] naming the clone; nothing is set", async () => {
    const { ctx, writes } = mockPremiere({ cloneResizes: false });
    await assert.rejects(call("workflow_reframe_sequence", ctx, { sourceSequenceId: "src" }), (e) => /\[UNSUPPORTED_SEQUENCE_CREATE\]/.test(e.message) && /targetSequenceId: "clone1"/.test(e.message));
    assert.equal(writes.length, 0);
  });

  await test("targetSequenceId: uses the hand-made copy at its own frame size", async () => {
    const { ctx, writes, seqs } = mockPremiere();
    seqs.copy = structuredClone(seqs.src);
    seqs.copy.frame = { width: 1080, height: 1350 };
    const r = await call("workflow_reframe_sequence", ctx, { sourceSequenceId: "src", targetSequenceId: "copy" });
    assert.equal(r.data.targetSequenceId, "copy");
    assert.deepEqual(r.data.frameSize, { width: 1080, height: 1350 });
    assert.ok(writes.every((w) => w.sequenceId === "copy"));
    srcUntouched(writes);
  });

  await test("targetSequenceId still at the source size, or with other clips, is refused", async () => {
    const { ctx, seqs, writes } = mockPremiere();
    seqs.same = structuredClone(seqs.src);
    await assert.rejects(call("workflow_reframe_sequence", ctx, { sourceSequenceId: "src", targetSequenceId: "same" }), /still 1920x1080/);
    seqs.other = structuredClone(seqs.src);
    seqs.other.frame = { width: 1080, height: 1920 };
    seqs.other.video[0].pop();
    await assert.rejects(call("workflow_reframe_sequence", ctx, { sourceSequenceId: "src", targetSequenceId: "other" }), /same video clips/);
    await assert.rejects(call("workflow_reframe_sequence", ctx, { sourceSequenceId: "src", targetSequenceId: "src" }), /\[INVALID_PARAMS\]/);
    assert.equal(writes.length, 0);
  });

  await test("keyframed Position is skipped, not flattened", async () => {
    const { ctx, seqs } = mockPremiere({ keyframedClip: 1 });
    const r = await call("workflow_reframe_sequence", ctx, { sourceSequenceId: "src" });
    assert.ok(r.data.skipped.some((s) => s.clipIndex === 1 && /KEYFRAMED_MOTION/.test(s.reason)));
    assert.equal(seqs[r.data.targetSequenceId].motion["0:1"].scale.value, 100);
    assert.equal(r.data.clips.length, 2);
  });

  await test("bad focus clip is [CLIP_NOT_FOUND]; offline media is skipped unless assumeSequenceSize", async () => {
    const { ctx, seqs } = mockPremiere();
    await assert.rejects(call("workflow_reframe_sequence", ctx, { sourceSequenceId: "src", dryRun: true, focus: [{ clipIndex: 9, x: 0.5 }] }), /\[CLIP_NOT_FOUND\]/);
    seqs.src.video[0][0].mediaFilePath = path.join(dir, "offline.mp4");
    const a = await call("workflow_reframe_sequence", ctx, { sourceSequenceId: "src", dryRun: true });
    assert.ok(a.data.skipped.some((s) => s.clipIndex === 0 && /UNKNOWN_SOURCE_SIZE/.test(s.reason)));
    const b = await call("workflow_reframe_sequence", ctx, { sourceSequenceId: "src", dryRun: true, assumeSequenceSize: true });
    assert.equal(b.data.clips.find((c) => c.clipIndex === 0).sizeSource, "assumedSequenceSize");
  });

  await test("preview returns a PNG of the clip's media with the crop box, and writes nothing", async () => {
    const { ctx, writes } = mockPremiere();
    const r = await call("workflow_reframe_preview", ctx, { sequenceId: "src", clipIndex: 1, focus: { x: 0.25, y: 0.5 }, maxWidth: 480 });
    assert.equal(r.images.length, 1);
    const png = Buffer.from(r.images[0].data, "base64");
    assert.equal(png.subarray(1, 4).toString(), "PNG");
    assert.equal(png.readUInt32BE(16), 480, "display aspect: 1440x1080 at SAR 4:3 shows 1920 wide, scaled to 480");
    assert.equal(png.readUInt32BE(20), 270);
    assert.deepEqual(r.data.pictureSize, { width: 1920, height: 1080 });
    assert.ok(r.data.visible.x0 < 0.25 && r.data.visible.x1 > 0.25);
    assert.ok(Math.abs(r.data.mediaSeconds - 1.5) < 0.01, "middle of the clip in media time");
    assert.equal(writes.length, 0);
    await assert.rejects(call("workflow_reframe_preview", ctx, { sequenceId: "src", trackIndex: 1, clipIndex: 0 }), /\[UNKNOWN_SOURCE_SIZE\]/);
    await assert.rejects(call("workflow_reframe_preview", ctx, { sequenceId: "src", clipIndex: 7 }), /\[CLIP_NOT_FOUND\]/);
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
