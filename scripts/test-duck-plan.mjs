#!/usr/bin/env node
/**
 * workflow_duck_music_under_speech (#14) and the marker mode that shares
 * its ramp generator.
 *  1. Unit tests of server/dist/ducking.js (merge, ramps, clip edges).
 *  2. End-to-end against a mocked relay: transcript and silence (ffmpeg)
 *     speech sources, dry run, skip/replace of existing keyframes, errors.
 * Run after `npm run build --workspace=server`.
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
const { mergeRegions, duckPoints, clipKeyframes, speechFromSilence, valueAt } = await imp("server/dist/ducking.js");
const { speechDuckTools } = await imp("server/dist/tools/speechDuck.js");
const { workflowTools } = await imp("server/dist/tools/workflow.js");
const { z } = await import("zod");

const T = 254016000000n;
const t = (s) => BigInt(Math.round(s * 1000)) * (T / 1000n);
const sec = (ticks) => Number(BigInt(ticks)) / Number(T);
const near = (a, b, eps = 0.011) => Math.abs(a - b) <= eps;
const FRAME = 10160640000n;

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n     ${String(e.stack ?? e.message).split("\n").slice(0, 4).join("\n     ")}`);
  }
}
const R = (a, b) => ({ start: t(a), end: t(b) });
const OPTS = { baseDb: 0, reductionDb: 12, attackTicks: t(0.3), releaseTicks: t(0.6) };
const show = (k) => k.map((x) => [Math.round(sec(x.ticks) * 1000) / 1000, x.db]);

// ---- unit ----
await test("merge: overlaps, small gaps and ramp-overlapping gaps are joined; far regions stay apart", () => {
  const m = mergeRegions([R(5, 6), R(1, 2), R(1.5, 3), R(3.5, 4), R(10, 11)], t(0.6), t(0.9));
  assert.deepEqual(m.map((r) => [sec(r.start), sec(r.end)]), [[1, 4], [5, 6], [10, 11]]);
  const n = mergeRegions([R(1, 2), R(2.5, 3)], t(0), t(0));
  assert.equal(n.length, 2);
});

await test("ramps: base before attack, duck from start to end, base after release", () => {
  assert.deepEqual(show(duckPoints([R(2, 4)], OPTS)), [[1.7, 0], [2, -12], [4, -12], [4.6, 0]]);
});

await test("clip edges: speech at 0 s starts the clip ducked; a clip ending mid-duck ends ducked", () => {
  const k = clipKeyframes([R(0, 3)], OPTS, { start: t(0), end: t(10) });
  assert.deepEqual(show(k), [[0, -12], [3, -12], [3.6, 0]]);
  const e = clipKeyframes([R(8, 12)], OPTS, { start: t(0), end: t(10) });
  assert.deepEqual(show(e), [[7.7, 0], [8, -12], [10, -12]]);
});

await test("clip edges: an edge inside a ramp gets the ramp's level there", () => {
  const k = clipKeyframes([R(2, 4)], OPTS, { start: t(1.85), end: t(10) });
  assert.deepEqual(show(k), [[1.85, -6], [2, -12], [4, -12], [4.6, 0]]);
});

await test("music clip shorter than speech: only its own span, ducked flat", () => {
  const k = clipKeyframes([R(1, 20)], OPTS, { start: t(5), end: t(8) });
  assert.deepEqual(show(k), [[5, -12], [8, -12]]);
  assert.deepEqual(clipKeyframes([R(1, 2)], OPTS, { start: t(5), end: t(8) }), []);
});

await test("per-region base level: each region ducks from its own level", () => {
  const k = duckPoints([{ ...R(1, 2), baseDb: -3 }, { ...R(5, 6), baseDb: 2 }], OPTS);
  assert.deepEqual(show(k).map((x) => x[1]), [-3, -15, -15, -3, 2, -10, -10, 2]);
});

await test("speech from silence: the gaps between silences inside each clip span", () => {
  const sp = speechFromSilence([R(0, 10), R(20, 25)], [R(0, 1), R(3, 4.5), R(9, 12), R(19, 21)]);
  assert.deepEqual(sp.map((r) => [sec(r.start), sec(r.end)]), [[1, 3], [4.5, 9], [21, 25]]);
});

await test("valueAt: linear between keyframes, held outside", () => {
  const k = [{ ticks: t(1), db: 0 }, { ticks: t(3), db: -10 }];
  assert.equal(valueAt(k, t(0), 5), 0);
  assert.equal(valueAt(k, t(2), 5), -5);
  assert.equal(valueAt(k, t(9), 5), -10);
  assert.equal(valueAt([], t(2), 5), 5);
});

// ---- e2e ----
const MEDIA = "C:\\Footage\\voice.wav";
const transcriptJson = (words) =>
  JSON.stringify({
    language: "en-us",
    segments: [{ start: words[0][1], duration: 1, speaker: "s1", words: words.map(([text, start, duration]) => ({ text, start, duration, confidence: 1, eos: false, tags: [], type: "word" })) }],
    speakers: [{ id: "s1" }],
  });
/** A1 voice 0-10 s, A2 music: clip 0 at 0-6 s, clip 1 at 6-12 s. */
function makeSeq({ json, media = MEDIA, musicKeyframes = {}, withTranscript = true } = {}) {
  const calls = [];
  const written = [];
  const kf = { 0: [...(musicKeyframes[0] ?? [])], 1: [...(musicKeyframes[1] ?? [])] };
  const music = [
    { clipIndex: 0, startTicks: String(t(0)), endTicks: String(t(6)), inPointTicks: "0", speed: 1, projectItemId: "pi-music", mediaFilePath: "C:\\m.wav" },
    { clipIndex: 1, startTicks: String(t(6)), endTicks: String(t(12)), inPointTicks: String(t(6)), speed: 1, projectItemId: "pi-music", mediaFilePath: "C:\\m.wav" },
  ];
  const voice = [{ clipIndex: 0, startTicks: "0", endTicks: String(t(10)), inPointTicks: "0", outPointTicks: String(t(10)), speed: 1, projectItemId: "pi-voice", mediaFilePath: media }];
  return {
    calls,
    written,
    kf,
    relay: {
      async call(method, p) {
        calls.push(method);
        switch (method) {
          case "track.list":
            return [{ trackType: "audio", trackIndex: 0 }, { trackType: "audio", trackIndex: 1 }];
          case "clip.list":
            return p.trackType === "audio" && p.trackIndex === 0 ? voice : p.trackType === "audio" && p.trackIndex === 1 ? music : [];
          case "sequence.getSettings":
            return { timebaseTicksPerFrame: String(FRAME) };
          case "transcript.export":
            if (!withTranscript) throw new Error("No transcript for this clip");
            return { json };
          case "audio.getVolumeKeyframes": {
            const list = kf[p.clipIndex];
            return { timeVarying: list.length > 0, keyframes: list.map((k) => ({ sequenceTicks: String(t(k[0])), decibels: k[1] })), startDecibels: list.length ? list[0][1] : -3 };
          }
          case "audio.removeVolumeKeyframes": {
            const a = sec(p.startTicks);
            const b = sec(p.endTicks);
            const before = kf[p.clipIndex].length;
            kf[p.clipIndex] = kf[p.clipIndex].filter((k) => k[0] < a || k[0] > b);
            return { removed: before - kf[p.clipIndex].length, remaining: 0 };
          }
          case "audio.addVolumeKeyframe":
            assert.equal(p.trackIndex, 1, "must only write on the music track");
            written.push([p.clipIndex, Math.round(sec(p.atTicks) * 1000) / 1000, p.decibels]);
            return { set: true };
          case "marker.list":
            return [{ startTicks: String(t(4)) }];
          default:
            throw new Error(`unexpected relay call ${method}`);
        }
      },
    },
  };
}
const tool = speechDuckTools[0];
const run = async (p, seq) => tool.handler(z.object(tool.inputSchema).parse(p), seq);
// "hello world" 1.0-2.0, "again" 2.5-3.0 (merges), "later" 7.0-8.0
const JSON1 = transcriptJson([["hello", 1, 0.4], ["world", 1.5, 0.5], ["again", 2.5, 0.5], ["later", 7, 1]]);
const base = { musicTrackIndex: 1, speechSource: { trackIndex: 0 }, reductionDb: 12, attackSeconds: 0.2, releaseSeconds: 0.4, mergeGapSeconds: 1 };

{
  const seq = makeSeq({ json: JSON1 });
  const dry = await run({ ...base, dryRun: true }, seq);
  await test("e2e: dry run returns merged speech regions and writes nothing", () => {
    assert.deepEqual(dry.data.regions, [{ startSeconds: 1, endSeconds: 3 }, { startSeconds: 7, endSeconds: 8 }]);
    assert.equal(dry.data.method, "transcript");
    assert.equal(seq.written.length, 0);
    assert.ok(!seq.calls.includes("audio.addVolumeKeyframe") && !seq.calls.includes("audio.removeVolumeKeyframes"));
    assert.equal(dry.data.keyframesPlanned, 8);
  });
  const seq2 = makeSeq({ json: JSON1 });
  const res = await run(base, seq2);
  await test("e2e: each music clip gets its own keyframes, ducked 12 dB below its level (-3 dB), back up in the gap", () => {
    assert.equal(res.data.keyframesWritten, 8);
    assert.deepEqual(seq2.written, [
      [0, 0.8, -3], [0, 1, -15], [0, 3, -15], [0, 3.4, -3],
      [1, 6.8, -3], [1, 7, -15], [1, 8, -15], [1, 8.4, -3],
    ]);
  });
}

await test("e2e: existing keyframes under a region are skipped with a warning (mode skip)", async () => {
  const seq = makeSeq({ json: JSON1, musicKeyframes: { 1: [[7.5, -6]] } });
  const r = await run(base, seq);
  assert.ok(r.data.warnings.some((w) => /already has 1 volume keyframe/.test(w)), JSON.stringify(r.data.warnings));
  assert.ok(seq.written.every((w) => w[0] === 0));
  assert.ok(!seq.calls.includes("audio.removeVolumeKeyframes"));
});

await test("e2e: mode replace removes the keyframes under the region first", async () => {
  const seq = makeSeq({ json: JSON1, musicKeyframes: { 1: [[6.5, -6], [7.5, -6], [11, -6]] } });
  const r = await run({ ...base, mode: "replace" }, seq);
  assert.ok(seq.calls.includes("audio.removeVolumeKeyframes"));
  // 6.5 s is before the ramp (6.8 s), so only the 7.5 s keyframe goes.
  assert.deepEqual(seq.kf[1], [[6.5, -6], [11, -6]], JSON.stringify(seq.kf[1]));
  // Base for the region is the remaining curve's level (-6), so duck = -18.
  assert.deepEqual(seq.written.filter((w) => w[0] === 1), [[1, 6.8, -6], [1, 7, -18], [1, 8, -18], [1, 8.4, -6]], JSON.stringify(seq.written));
  assert.equal(r.data.keyframesWritten, 8);
});

await test("e2e: errors are never a silent ok", async () => {
  await assert.rejects(run({ ...base, musicTrackIndex: 5 }, makeSeq({ json: JSON1 })), /TRACK_NOT_FOUND/);
  await assert.rejects(run({ ...base, speechSource: { trackIndex: 1 } }, makeSeq({ json: JSON1 })), /INVALID_PARAMS/);
  await assert.rejects(run({ ...base, speechSource: { mediaPath: "C:\\nope.wav" } }, makeSeq({ json: JSON1 })), /NO_SPEECH_FOUND/);
  const empty = makeSeq({ json: JSON1 });
  const orig = empty.relay.call;
  empty.relay.call = async (m, p) => (m === "clip.list" && p.trackIndex === 1 ? [] : orig(m, p));
  await assert.rejects(run(base, empty), /NO_MUSIC_CLIPS/);
  await assert.rejects(run({ ...base, reductionDb: 41 }, makeSeq({ json: JSON1 })), /41|too_big|less than/i);
});

await test("e2e: too many regions is refused with the mergeGapSeconds hint", async () => {
  const many = transcriptJson(Array.from({ length: 30 }, (_, i) => [`w${i}`, i * 0.3, 0.1]));
  await assert.rejects(run({ ...base, mergeGapSeconds: 0, attackSeconds: 0, releaseSeconds: 0, minRegionSeconds: 0, maxRegions: 5 }, makeSeq({ json: many })), /TOO_MANY_REGIONS.*mergeGapSeconds/);
});

await test("marker mode: still writes normal / duck / normal around each marker", async () => {
  const seq = makeSeq({ json: JSON1 });
  const mt = workflowTools.find((x) => x.name === "workflow_duck_audio_under_markers");
  const r = await mt.handler(z.object(mt.inputSchema).parse({ musicTrackIndex: 1 }), seq);
  assert.equal(r.data.keyframes, 3);
  assert.deepEqual(seq.written.map((w) => [w[1], w[2]]), [[2, 0], [4, -12], [6, 0]]);
});

// Silence fallback with a real WAV: tone 0-2 s, silence 2-6 s, tone 6-8 s, silence 8-10 s.
const { findFfmpeg } = await imp("server/dist/mediaAnalysis.js");
const ff = findFfmpeg();
if (!ff) {
  console.log("skip e2e silence: ffmpeg not found");
} else {
  const wav = path.join(os.tmpdir(), `ppmcp-duck-${Date.now()}.wav`);
  const g = spawnSync(ff, [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "sine=frequency=300:sample_rate=48000:duration=2",
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=4",
    "-f", "lavfi", "-i", "sine=frequency=300:sample_rate=48000:duration=2",
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=2",
    "-filter_complex", "[0][1][2][3]concat=n=4:v=0:a=1", wav,
  ]);
  assert.equal(g.status, 0, String(g.stderr));
  await test("e2e: no transcript falls back to silence detection, with a warning", async () => {
    const seq = makeSeq({ json: JSON1, media: wav, withTranscript: false });
    const r = await run({ ...base, dryRun: true }, seq);
    assert.equal(r.data.method, "silence");
    assert.ok(r.data.warnings.some((w) => /used silence detection/.test(w)));
    assert.equal(r.data.regions.length, 2, JSON.stringify(r.data.regions));
    assert.ok(near(r.data.regions[0].startSeconds, 0, 0.05) && near(r.data.regions[0].endSeconds, 2, 0.05), JSON.stringify(r.data.regions));
    assert.ok(near(r.data.regions[1].startSeconds, 6, 0.05) && near(r.data.regions[1].endSeconds, 8, 0.05), JSON.stringify(r.data.regions));
    // Speech at 0 s: the first music clip starts ducked.
    assert.equal(r.data.clips[0].keyframes[0].seconds, 0);
    assert.equal(r.data.clips[0].keyframes[0].decibels, -15);
  });
  fs.rmSync(wav, { force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
