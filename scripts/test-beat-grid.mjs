#!/usr/bin/env node
/**
 * Beat grid and beat-synced editing (#15).
 *  1. Tempo/phase estimation on synthetic click tracks (90/120/128 BPM),
 *     decoded through ffmpeg like real music: BPM within ±1, first beat
 *     within 10 ms, robust to dropped hits and noise; random hits and a
 *     tempo change give low confidence.
 *  2. Mapping to the sequence through the music clip's position, in point
 *     and speed; snap and montage planning.
 *  3. End-to-end against a mocked timeline that rolls, overwrites and trims
 *     like Premiere: analyze_beat_grid markers, workflow_snap_cuts_to_beats,
 *     workflow_beat_montage, and their error codes.
 * Without ffmpeg, part 1 uses the same envelope computed in memory and
 * part 3 is skipped. Run after `npm run build --workspace=server`.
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
const { onsetEnvelopeOfFile, onsetEnvelope, findFfmpeg } = await imp("server/dist/mediaAnalysis.js");
const { estimateBeatGrid, beatsToSequence } = await imp("server/dist/beatGrid.js");
const { nearestBeat, planMontage } = await imp("server/dist/beatEdit.js");
const { beatTools } = await imp("server/dist/tools/beats.js");
const { z } = await import("zod");

const HAVE_FFMPEG = !!findFfmpeg() && spawnSync(findFfmpeg(), ["-version"], { windowsHide: true }).status === 0;
if (!HAVE_FFMPEG) console.log("ffmpeg not found: tempo tests use the in-memory envelope; the end-to-end tool tests are skipped.");

const T = 254016000000n;
const FRAME = 8467200000n; // 30 fps
const t = (s) => (BigInt(Math.round(s * 30)) * FRAME);
const sec = (ticks) => Number(BigInt(ticks)) / Number(T);
const near = (a, b, eps) => Math.abs(a - b) <= eps;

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

// ---- synthetic music ----
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ppmcp-beats-"));
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
let seed = 12345;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);

/** 16-bit mono WAV with a decaying click at each time in `hits` (accented hits are lower and louder, like a kick). */
function writeClicks(name, durationS, hits, noise = 0) {
  const sr = 22050;
  const n = Math.floor(durationS * sr);
  const x = new Float32Array(n);
  for (const h of hits) {
    const f = h.accent ? 80 : 1500;
    const amp = h.accent ? 0.9 : 0.5;
    const i0 = Math.round(h.t * sr);
    for (let j = 0; j < sr * 0.12 && i0 + j < n; j++) x[i0 + j] += amp * Math.exp(-j / (sr * 0.02)) * Math.sin((2 * Math.PI * f * j) / sr);
  }
  if (noise) for (let i = 0; i < n; i++) x[i] += noise * (rnd() - 0.5);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(x[i] * 32767))), 44 + i * 2);
  const file = path.join(dir, name);
  fs.writeFileSync(file, buf);
  pcm.set(file, { x, sr });
  return file;
}
const pcm = new Map();
function grid(bpm, offset, dur, { drop = () => false } = {}) {
  const P = 60 / bpm;
  const out = [];
  for (let k = 0; offset + k * P < dur - 0.2; k++) if (!drop(k)) out.push({ t: offset + k * P, accent: k % 4 === 0 });
  return out;
}
const analyze = (file, o = {}) => {
  const e = HAVE_FFMPEG ? onsetEnvelopeOfFile(file) : onsetEnvelope(pcm.get(file).x, pcm.get(file).sr);
  return estimateBeatGrid(e.envelope, e.hopSeconds, o);
};

const f120 = writeClicks("c120.wav", 30, grid(120, 0.37, 30));
const f90 = writeClicks("c90.wav", 30, grid(90, 1.13, 30));
const f128 = writeClicks("c128.wav", 30, grid(128, 0.05, 30), 0.15);

for (const [file, bpm, first, label] of [
  [f120, 120, 0.37, "120 BPM"],
  [f90, 90, 1.13, "90 BPM with a silent intro"],
  [f128, 128, 0.05, "128 BPM with noise"],
]) {
  await test(`tempo: ${label} within ±1 BPM, first beat within 10 ms, high confidence`, () => {
    const g = analyze(file);
    assert.ok(near(g.bpm, bpm, 1), `bpm ${g.bpm}`);
    assert.ok(near(g.offsetSeconds, first, 0.01), `first beat ${g.offsetSeconds}`);
    assert.ok(g.confidence >= 0.8, `confidence ${g.confidence}`);
    const last = g.beats[g.beats.length - 1];
    const truth = grid(bpm, first, 30).map((h) => h.t);
    assert.ok(near(last, truth[truth.length - 1], 0.01), `last beat ${last} vs ${truth[truth.length - 1]}`);
    assert.equal(g.downbeats[0], g.beats[0], "the accented first hit is the downbeat");
  });
}

await test("tempo: robust to dropped hits (every 5th missing) and noise", () => {
  const f = writeClicks("drop.wav", 30, grid(120, 0.5, 30, { drop: (k) => k % 5 === 3 }), 0.2);
  const g = analyze(f);
  assert.ok(near(g.bpm, 120, 1), `bpm ${g.bpm}`);
  assert.ok(near(g.offsetSeconds, 0.5, 0.01), `offset ${g.offsetSeconds}`);
  assert.ok(g.beats.some((b) => near(b, 0.5 + 3 * 0.5, 0.01)), "a dropped hit is still a beat on the grid");
  assert.ok(g.confidence >= 0.6, `confidence ${g.confidence}`);
});

await test("tempo: random hits (free time) give low confidence", () => {
  const hits = [];
  for (let s = 0.3; s < 30; s += 0.25 + rnd() * 0.9) hits.push({ t: s, accent: rnd() > 0.7 });
  const g = analyze(writeClicks("random.wav", 30, hits));
  assert.ok(g.confidence < 0.5, `confidence ${g.confidence}`);
});

await test("tempo: a tempo change (100 then 140 BPM) gives low confidence", () => {
  const hits = [...grid(100, 0.2, 16), ...grid(140, 16.2, 32).map((h) => ({ ...h }))];
  const g = analyze(writeClicks("change.wav", 32, hits));
  assert.ok(g.confidence < 0.5, `confidence ${g.confidence} at ${g.bpm} BPM`);
});

await test("tempo: silence throws [NO_ONSETS]; bpm + offsetSeconds override and confidence 1", () => {
  const f = writeClicks("silent.wav", 10, []);
  assert.throws(() => analyze(f), /\[NO_ONSETS\]/);
  const g = analyze(f, { bpm: 100, offsetSeconds: 0.25 });
  assert.equal(g.bpm, 100);
  assert.equal(g.confidence, 1);
  assert.equal(g.source, "user");
  assert.ok(near(g.beats[1] - g.beats[0], 0.6, 1e-6));
});

await test("tempo: bpm override keeps the tempo and still finds the phase", () => {
  const g = analyze(f120, { bpm: 120 });
  assert.equal(g.bpm, 120);
  assert.ok(near(g.offsetSeconds, 0.37, 0.01), `offset ${g.offsetSeconds}`);
  assert.equal(g.source, "user-bpm");
});

// ---- mapping and planning ----
await test("mapping: position, in point, trim and 2x speed; snapped to frames", () => {
  const beats = [0.37, 0.87, 1.37, 1.87, 2.37, 10.37];
  const clip = { startTicks: String(t(1)), endTicks: String(t(3)), inPointTicks: String(BigInt(Math.round(0.37 * 254016000000))), outPointTicks: String(BigInt(Math.round(2.37 * 254016000000))) };
  assert.deepEqual(beatsToSequence(beats, clip, FRAME).map(sec), [1, 1.5, 2, 2.5, 3]);
  const fast = { ...clip, endTicks: String(t(2)) }; // 2 s of music in 1 s
  // 1.25 s and 1.75 s fall between 30 fps frames and snap to the nearest one.
  const got = beatsToSequence(beats, fast, FRAME).map(sec);
  [1, 38 / 30, 1.5, 53 / 30, 2].forEach((x, i) => assert.ok(near(got[i], x, 1e-9), `${got}`));
  assert.equal(got.length, 5);
});

await test("nearestBeat: picks the closer one, ties go earlier", () => {
  const b = [t(1), t(1.5), t(2)];
  assert.equal(nearestBeat(b, t(1.3)), t(1.5));
  assert.equal(nearestBeat(b, t(1.2)), t(1));
  assert.equal(nearestBeat(b, (t(1) + t(1.5)) / 2n), t(1));
  assert.equal(nearestBeat([], t(1)), undefined);
});

await test("planMontage: pattern repeats, short clips skip or loop on whole frames", () => {
  const beats = Array.from({ length: 20 }, (_, i) => t(1 + i * 0.5));
  const clips = [
    { projectItemId: "a", durationTicks: t(10) },
    { projectItemId: "b", durationTicks: t(0.8) },
    { projectItemId: "c" },
  ];
  const s = planMontage(beats, clips, { beatsPerClip: [4, 2], startIndex: 0, shortClip: "skip", frameTicks: FRAME });
  assert.deepEqual(s.slots.map((x) => [x.projectItemId, sec(x.startTicks), sec(x.endTicks)]), [["a", 1, 3], ["c", 3, 4]]);
  assert.match(s.skipped[0].reason, /^CLIP_TOO_SHORT/);
  const l = planMontage(beats, clips, { beatsPerClip: [4, 2], startIndex: 0, shortClip: "loop", frameTicks: FRAME });
  assert.deepEqual(l.slots[1].pieces.map((p) => [sec(p.startTicks), sec(p.endTicks)]), [[3, 3.8], [3.8, 4]]);
  assert.deepEqual([sec(l.slots[2].startTicks), sec(l.slots[2].endTicks)], [4, 6]);
  const out = planMontage(beats.slice(0, 6), clips, { beatsPerClip: 4, startIndex: 0, shortClip: "loop", frameTicks: FRAME });
  assert.equal(out.slots.length, 1);
  assert.equal(out.ranOutOfBeats, true);
});

// ---- mocked timeline ----
const TPS = 254016000000;
const tk = (s) => String(t(s));
/** A tiny Premiere: tracks of clips with start/end/in/out, rolls, overwrites and trims like the plugin. */
function timeline({ clips, media, oldPanel = false }) {
  const st = { clips: clips.map((c) => ({ ...c })), markers: [], calls: [] };
  const list = (type, idx) =>
    st.clips
      .filter((c) => c.trackType === type && c.trackIndex === idx)
      .sort((a, b) => a.start - b.start)
      .map((c, i) => ({ ...c, clipIndex: i }));
  const out = (c) => ({
    clipIndex: c.clipIndex,
    startTicks: tk(c.start),
    endTicks: tk(c.end),
    inPointTicks: String(BigInt(Math.round(c.in * TPS))),
    outPointTicks: String(BigInt(Math.round((c.in + (c.end - c.start) * (c.speed ?? 1)) * TPS))),
    speed: c.speed ?? 1,
    projectItemId: c.pid,
    mediaFilePath: media[c.pid]?.path,
  });
  const ctx = {
    relay: {
      call: async (m, p) => {
        st.calls.push([m, p]);
        switch (m) {
          case "track.list":
            return [0, 1].flatMap((i) => [{ trackType: "video", trackIndex: i }, { trackType: "audio", trackIndex: i }]);
          case "clip.list":
            return list(p.trackType, p.trackIndex).map(out);
          case "sequence.getSettings":
            return { timebaseTicksPerFrame: String(FRAME) };
          case "media.getInfo": {
            const x = media[p.projectItemId];
            if (!x) throw new Error("not found");
            return { mediaFilePath: x.path, durationTicks: tk(x.dur) };
          }
          case "marker.add":
            st.markers.push([sec(p.atTicks), p.name]);
            return { added: true };
          case "clip.roll": {
            const items = list(p.trackType, p.trackIndex);
            const a = items[p.clipIndex];
            const b = items[p.clipIndex + 1];
            const d = sec(p.deltaTicks);
            if (!a || !b || Math.abs(a.end - b.start) > 1e-9) throw new Error("not adjacent");
            if (b.in + d < -1e-9) throw new Error("no head handle");
            if (a.in + (a.end - a.start) + d > media[a.pid].dur + 1e-9) throw new Error("no tail handle");
            const A = st.clips.find((c) => c.id === a.id);
            const B = st.clips.find((c) => c.id === b.id);
            A.end = Math.round((A.end + d) * 30) / 30;
            B.start = Math.round((B.start + d) * 30) / 30;
            B.in += d;
            return { rolled: true };
          }
          case "clip.overwrite": {
            const x = media[p.projectItemId];
            const s0 = sec(p.atTicks);
            const aIdx = p.strictAudioTrack && !oldPanel ? p.trackIndex : 1;
            const id = `${p.projectItemId}@${s0}`;
            st.clips.push({ id: `${id}v`, trackType: "video", trackIndex: p.trackIndex, start: s0, end: s0 + x.dur, in: 0, pid: p.projectItemId });
            st.clips.push({ id: `${id}a`, trackType: "audio", trackIndex: aIdx, start: s0, end: s0 + x.dur, in: 0, pid: p.projectItemId });
            return { overwritten: true, audioTrackIndex: aIdx };
          }
          case "clip.trim": {
            const c = list(p.trackType, p.trackIndex)[p.clipIndex];
            st.clips.find((x) => x.id === c.id).end = sec(p.newTicks);
            return { trimmed: true };
          }
          default:
            throw new Error(`unexpected relay call ${m}`);
        }
      },
    },
  };
  return { st, ctx, list };
}
const tool = (name) => beatTools.find((x) => x.name === name);
const call = async (name, ctx, params) => tool(name).handler(z.object(tool(name).inputSchema).parse(params), ctx);
const MUTATING = ["clip.roll", "clip.overwrite", "clip.trim", "marker.add"];
const mutations = (st) => st.calls.filter(([m]) => MUTATING.includes(m));

// Music: the 120 BPM file on A2, starting at 1 s from its first beat (in 0.37 s), so beats sit at 1.0, 1.5, 2.0 ... 21.0.
const music = { id: "m", trackType: "audio", trackIndex: 1, start: 1, end: 21, in: 0.37, pid: "music" };
const media = {
  music: { path: f120, dur: 30 },
  a: { dur: 60 },
  b: { dur: 60 },
  c: { dur: 60 },
  d: { dur: 60 },
  e: { dur: 60 },
  p1: { dur: 10 },
  p2: { dur: 0.8 },
  p3: { dur: 10 },
};
const av = (id, pid, start, end, inP, aSpan) => [
  { id: `${id}v`, trackType: "video", trackIndex: 0, start, end, in: inP, pid },
  { id: `${id}a`, trackType: "audio", trackIndex: 0, start: aSpan?.[0] ?? start, end: aSpan?.[1] ?? end, in: inP + ((aSpan?.[0] ?? start) - start), pid },
];
const edit = () =>
  timeline({
    media,
    clips: [
      music,
      ...av("A", "a", 1, 3.1, 5),
      ...av("B", "b", 3.1, 5.4, 2, [3.1, 5.6]), // J/L cut: B's audio runs on to 5.6
      ...av("C", "c", 5.4, 7.7, 3, [5.6, 7.7]),
      ...av("D", "d", 7.7, 9, 0.1),
      ...av("E", "e", 10, 12, 1),
    ],
  });

if (!HAVE_FFMPEG) {
  console.log("skip e2e: ffmpeg not installed");
} else {
await test("analyze_beat_grid: media-time grid without a sequence; bar markers mapped through the music clip", async () => {
  const { st, ctx } = edit();
  const plain = await call("analyze_beat_grid", ctx, { mediaPath: f120 });
  assert.equal(plain.data.timeBase, "media");
  assert.ok(near(plain.data.bpm, 120, 1));
  assert.equal(mutations(st).length, 0);
  const r = await call("analyze_beat_grid", ctx, { projectItemId: "music", addMarkers: true, everyNBeats: 4 });
  assert.equal(r.data.timeBase, "sequence");
  assert.equal(r.data.beats[0], 1);
  assert.deepEqual(st.markers.slice(0, 3), [[1, "Bar 1"], [3, "Bar 2"], [5, "Bar 3"]]);
  assert.equal(st.markers.length, 10);
});

await test("analyze_beat_grid: addMarkers with the music not in the sequence is [MUSIC_NOT_IN_SEQUENCE]", async () => {
  const { ctx } = timeline({ media, clips: [] });
  await assert.rejects(call("analyze_beat_grid", ctx, { mediaPath: f120, addMarkers: true }), /\[MUSIC_NOT_IN_SEQUENCE\]/);
});

await test("snap dry run: rolls planned, gap/handle/tolerance skips listed, nothing changes", async () => {
  const { st, ctx } = edit();
  const r = await call("workflow_snap_cuts_to_beats", ctx, { musicProjectItemId: "music", dryRun: true });
  assert.deepEqual(r.data.moved.map((m) => [m.fromSeconds, m.toSeconds, m.shiftFrames, m.linkedTracks]), [
    [3.1, 3, -3, ["A1"]],
    [5.4, 5.5, 3, []],
  ]);
  const why = r.data.skipped.map((s) => [s.atSeconds, s.reason.split(" ")[0]]);
  assert.deepEqual(why, [[7.7, "needs"], [9, "gap"]]);
  assert.equal(mutations(st).length, 0);
  assert.match(r.data.planToken, /^[0-9a-f]{16}$/);
});

await test("snap apply: cuts land on the beat (A/V together), J/L audio cut stays, length unchanged", async () => {
  const { st, ctx, list } = edit();
  const dry = await call("workflow_snap_cuts_to_beats", ctx, { musicProjectItemId: "music", dryRun: true });
  const r = await call("workflow_snap_cuts_to_beats", ctx, { musicProjectItemId: "music", planToken: dry.data.planToken });
  assert.equal(r.data.verified, true, JSON.stringify(r.data.mismatches));
  assert.equal(r.data.sequenceLengthUnchanged, true);
  const v = list("video", 0).map((c) => [c.start, c.end]);
  assert.deepEqual(v, [[1, 3], [3, 5.5], [5.5, 7.7], [7.7, 9], [10, 12]]);
  const a = list("audio", 0).map((c) => [c.start, c.end]);
  assert.deepEqual(a, [[1, 3], [3, 5.6], [5.6, 7.7], [7.7, 9], [10, 12]]);
  assert.ok(near(list("video", 0)[1].in, 1.9, 1e-9), "the next clip's in point moved with the cut");
  assert.deepEqual(list("audio", 1).map((c) => [c.start, c.end]), [[1, 21]], "the music never moves");
  assert.ok(mutations(st).every(([m]) => m === "clip.roll"));
});

await test("snap: a changed timeline makes the old planToken [STALE_PLAN]; snapTo downbeat; tolerance", async () => {
  const { ctx } = edit();
  await assert.rejects(call("workflow_snap_cuts_to_beats", ctx, { musicProjectItemId: "music", planToken: "0000000000000000" }), /\[STALE_PLAN\]/);
  const d = await call("workflow_snap_cuts_to_beats", ctx, { musicProjectItemId: "music", snapTo: "downbeat", toleranceSeconds: 0.2, dryRun: true });
  assert.deepEqual(d.data.moved.map((m) => [m.fromSeconds, m.toSeconds]), [[3.1, 3]]);
  const tight = await call("workflow_snap_cuts_to_beats", ctx, { musicProjectItemId: "music", toleranceSeconds: 0.05, dryRun: true });
  assert.equal(tight.data.moved.length, 0);
});

await test("snap: a failed linked roll puts the first roll back", async () => {
  const { st, ctx, list } = edit();
  const orig = ctx.relay.call;
  ctx.relay.call = async (m, p) => {
    if (m === "clip.roll" && p.trackType === "audio") throw new Error("[PREMIERE_API_ERROR] boom");
    return orig(m, p);
  };
  const r = await call("workflow_snap_cuts_to_beats", ctx, { musicProjectItemId: "music" });
  assert.equal(r.data.failed.length, 1);
  assert.equal(r.data.failed[0].rolledBack, true);
  assert.deepEqual(list("video", 0)[0].end, 3.1, "the video cut is back where it was");
  assert.equal(r.data.moved.length, 1);
  assert.ok(st.calls.some(([m, p]) => m === "clip.roll" && BigInt(p.deltaTicks) > 0n && p.trackType === "video" && p.clipIndex === 0));
});

await test("snap: free-time music is [LOW_TEMPO_CONFIDENCE] and moves nothing; bpm+offset override works", async () => {
  const hits = [];
  for (let s = 0.3; s < 30; s += 0.25 + rnd() * 0.9) hits.push({ t: s, accent: false });
  const free = writeClicks("free.wav", 30, hits);
  const { st, ctx } = timeline({ media: { ...media, music: { path: free, dur: 30 } }, clips: edit().st.clips });
  await assert.rejects(call("workflow_snap_cuts_to_beats", ctx, { musicProjectItemId: "music" }), /\[LOW_TEMPO_CONFIDENCE\]/);
  assert.equal(mutations(st).length, 0);
  const r = await call("workflow_snap_cuts_to_beats", ctx, { musicProjectItemId: "music", bpm: 120, offsetSeconds: 0.37, dryRun: true });
  assert.equal(r.data.moved[0].toSeconds, 3);
});

await test("snap: the music's own track and a missing track are refused", async () => {
  const { ctx } = edit();
  await assert.rejects(call("workflow_snap_cuts_to_beats", ctx, { musicProjectItemId: "music", trackType: "audio", trackIndex: 1 }), /\[INVALID_PARAMS\]/);
  await assert.rejects(call("workflow_snap_cuts_to_beats", ctx, { musicProjectItemId: "music", trackIndex: 5 }), /\[TRACK_NOT_FOUND\]/);
});

const montageTl = (extra = [], o = {}) => timeline({ media, clips: [music, ...extra], ...o });

await test("montage dry run: slots on beat boundaries from the first downbeat, short clip skipped, nothing placed", async () => {
  const { st, ctx } = montageTl();
  const r = await call("workflow_beat_montage", ctx, { musicProjectItemId: "music", clips: ["p1", "p2", "p3"], beatsPerClip: [4, 2], dryRun: true });
  assert.deepEqual(r.data.placed.map((x) => [x.projectItemId, x.startSeconds, x.endSeconds]), [["p1", 1, 3], ["p3", 3, 4]]);
  assert.match(r.data.skipped[0].reason, /^CLIP_TOO_SHORT/);
  assert.equal(mutations(st).length, 0);
});

await test("montage apply: clips (video and audio) end exactly on the beats; loop fills a short clip's slot", async () => {
  const { ctx, list } = montageTl();
  const r = await call("workflow_beat_montage", ctx, { musicProjectItemId: "music", clips: ["p1", "p2", "p3"], beatsPerClip: [4, 2], shortClip: "loop", startAtBeat: 1 });
  // startAtBeat 1 (1.5 s) moves on to the next downbeat, 3.0 s.
  assert.deepEqual(r.data.placed.map((x) => [x.projectItemId, x.startSeconds, x.endSeconds]), [["p1", 3, 5], ["p2", 5, 6], ["p3", 6, 8]]);
  const v = list("video", 0).map((c) => [c.pid, c.start, Math.round(c.end * 1000) / 1000]);
  assert.deepEqual(v, [["p1", 3, 5], ["p2", 5, 5.8], ["p2", 5.8, 6], ["p3", 6, 8]]);
  assert.deepEqual(list("audio", 0).map((c) => [c.start, Math.round(c.end * 1000) / 1000]), [[3, 5], [5, 5.8], [5.8, 6], [6, 8]]);
  assert.deepEqual(list("audio", 1).map((c) => [c.start, c.end]), [[1, 21]], "the music is untouched");
});

await test("montage: occupied range is [CONFLICT]; music on the target audio track is refused; all too short is [CLIP_TOO_SHORT]", async () => {
  const busy = montageTl([{ id: "x", trackType: "video", trackIndex: 0, start: 2, end: 2.5, in: 0, pid: "a" }]);
  await assert.rejects(call("workflow_beat_montage", busy.ctx, { musicProjectItemId: "music", clips: ["p1"] }), /\[CONFLICT\]/);
  assert.equal(mutations(busy.st).length, 0);
  const later = montageTl([{ id: "x", trackType: "video", trackIndex: 0, start: 8, end: 9, in: 0, pid: "a" }]);
  // p1 is 10 s long: placed at 1 s it would reach 11 s before its trim, over the clip at 8 s.
  await assert.rejects(call("workflow_beat_montage", later.ctx, { musicProjectItemId: "music", clips: ["p1"] }), /\[CONFLICT\]/);
  const { ctx } = montageTl();
  await assert.rejects(call("workflow_beat_montage", ctx, { musicProjectItemId: "music", clips: ["p1"], trackIndex: 1 }), /\[INVALID_PARAMS\]/);
  await assert.rejects(call("workflow_beat_montage", ctx, { musicProjectItemId: "music", clips: ["p2"], beatsPerClip: 4 }), /\[CLIP_TOO_SHORT\]/);
});

await test("montage: an old panel that ignores strictAudioTrack stops at once with [MONTAGE_FAILED]", async () => {
  const { st, ctx } = montageTl([], { oldPanel: true });
  await assert.rejects(call("workflow_beat_montage", ctx, { musicProjectItemId: "music", clips: ["p1", "p3"] }), /\[MONTAGE_FAILED\].*Update the panel/);
  assert.equal(mutations(st).filter(([m]) => m === "clip.overwrite").length, 1);
});

}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
