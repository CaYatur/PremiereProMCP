#!/usr/bin/env node
/**
 * workflow_cut_fillers (#12) and transcript_edit (#13).
 *  1. Unit tests of server/dist/fillerDetect.js, rangeCuts.js and
 *     transcriptEditPlan.js (no Premiere).
 *  2. End-to-end against a mocked relay that simulates a timeline with
 *     linked video + audio items (split, ripple delete, lift, clone, move),
 *     checking dry run, planToken guard, the edited timeline and the order
 *     of the source media after a reorder.
 * Run after `npm run build --workspace=server`.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { applyBatch } from "./mock-timeline.mjs";

process.env.PPMCP_MIN_TOOL_MS = "0";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const imp = (rel) => import(pathToFileURL(path.join(root, rel)).href);
const { parsePremiereTranscript, mapTranscriptToSequence } = await imp("server/dist/transcriptMapping.js");
const { detectCuts, DEFAULT_FILLERS, DEFAULT_STUTTER_EXCEPTIONS, validateWordList } = await imp("server/dist/fillerDetect.js");
const { planRangeCuts } = await imp("server/dist/rangeCuts.js");
const { planTranscriptEdit, phraseSpans } = await imp("server/dist/transcriptEditPlan.js");
const { transcriptEditTools } = await imp("server/dist/tools/transcriptEdit.js");
const { applyCutPlan } = await imp("server/dist/cutApply.js");

const T = 254016000000n;
const t = (s) => String(BigInt(Math.round(s * 1000)) * (T / 1000n));
const sec = (ticks) => Number(BigInt(ticks)) / Number(T);
const near = (a, b, eps = 0.011) => Math.abs(a - b) <= eps;
const FRAME = 10160640000n; // 25 fps
const MEDIA = "C:\\Footage\\talk.mp4";
const PID = "pi-talk";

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

/** Premiere-shaped transcript JSON. segs: [[speaker, [[text, start, dur, tags?], ...]], ...] */
function transcriptJson(segs, language = "en-us") {
  return JSON.stringify({
    language,
    segments: segs.map(([speaker, words]) => ({
      start: words[0][1],
      duration: words[words.length - 1][1] + words[words.length - 1][2] - words[0][1],
      speaker,
      language,
      words: words.map(([text, start, duration, tags]) => ({ confidence: 1, duration, eos: false, start, tags: tags ?? [], text, type: "word" })),
    })),
    speakers: [...new Set(segs.map((s) => s[0]))].map((id) => ({ id, name: id === "s1" ? "Ann" : "Bob" })),
  });
}
/** Lay words one after another: [text, dur, gapAfter] -> [text, start, dur]. */
function lay(start, list) {
  let at = start;
  return list.map(([text, dur, gap = 0.1, tags]) => {
    const w = [text, at, dur, tags];
    at += dur + gap;
    return w;
  });
}
const CLIP = (o = {}) => ({ clipIndex: 0, trackType: "audio", trackIndex: 0, mediaFilePath: MEDIA, projectItemId: PID, speed: 1, startTicks: t(0), endTicks: t(30), inPointTicks: t(0), outPointTicks: t(30), ...o });
const words = (json, clips = [CLIP()]) => mapTranscriptToSequence(parsePremiereTranscript(json), clips, MEDIA, "words").items;
const detOpts = (o = {}) => ({
  fillers: DEFAULT_FILLERS.en,
  stutterExceptions: DEFAULT_STUTTER_EXCEPTIONS.en,
  includeFillers: true,
  includeStutters: true,
  includeRetakes: false,
  retakeWindowTicks: BigInt(t(20)),
  retakeMinWords: 3,
  restartPauseTicks: BigInt(t(0.35)),
  stutterGapTicks: BigInt(t(0.6)),
  paddingTicks: BigInt(t(0.04)),
  maxExtendTicks: BigInt(t(0.3)),
  ...o,
});

// ---- detection ----
const EN = transcriptJson([
  ["s1", lay(0, [["So", 0.3], ["um", 0.3, 0.2], ["the", 0.2, 0.05], ["the", 0.2], ["human", 0.4], ["uhm", 0.3, 0.4], ["plan", 0.4], ["is", 0.2], ["very", 0.3, 0.05], ["very", 0.3], ["good.", 0.4, 1]])],
]);

await test("fillers: whole words only, so 'uhm' is cut but 'human' is kept", () => {
  const r = detectCuts(words(EN), detOpts({ includeStutters: false }));
  assert.deepEqual(r.map((x) => x.text), ["um", "uhm"]);
  assert.ok(r.every((x) => x.reason === "filler"));
});

await test("stutters: 'the the' cuts the first 'the'; 'very very' is an exception", () => {
  const r = detectCuts(words(EN), detOpts({ includeFillers: false }));
  assert.deepEqual(r.map((x) => x.text), ["the"]);
  assert.equal(r[0].reason, "stutter");
  const w = words(EN);
  // The cut ends before the second "the" starts (minus padding) and keeps it.
  assert.ok(BigInt(r[0].endTicks) <= BigInt(w[3].sequenceStartTicks));
});

await test("padding: a cut stops paddingSeconds short of the words that stay, and runs at most maxExtend into the pause", () => {
  const w = words(EN);
  const [um] = detectCuts(w, detOpts({ includeStutters: false }));
  // "So" ends 0.3, um 0.4-0.7, "the" starts 0.9
  assert.ok(near(sec(um.startTicks), 0.34), sec(um.startTicks));
  assert.ok(near(sec(um.endTicks), 0.86), sec(um.endTicks));
  const big = detectCuts(w, detOpts({ includeStutters: false, maxExtendTicks: BigInt(t(0.05)) }))[0];
  assert.ok(near(sec(big.startTicks), 0.35) && near(sec(big.endTicks), 0.75), `${sec(big.startTicks)}-${sec(big.endTicks)}`);
});

await test("fillers tagged by Premiere are cut even when not in the word list", () => {
  const json = transcriptJson([["s1", lay(0, [["Hello", 0.4], ["hmmmm", 0.4, 0.1, ["filler"]], ["world", 0.4]])]]);
  const r = detectCuts(words(json), detOpts({ fillers: [] }));
  assert.deepEqual(r.map((x) => x.text), ["hmmmm"]);
});

await test("Turkish: 'ıı' and 'eee' are fillers, 'çok çok' and 'bir bir' are kept, a real stutter is cut", () => {
  const json = transcriptJson([["s1", lay(0, [["Bu", 0.3], ["ıı", 0.3], ["proje", 0.4], ["çok", 0.3, 0.05], ["çok", 0.3], ["güzel,", 0.4], ["eee", 0.4], ["bir", 0.2, 0.05], ["bir", 0.2], ["ama", 0.2, 0.05], ["ama", 0.2], ["sorun", 0.4]])]], "tr-tr");
  const r = detectCuts(words(json), detOpts({ fillers: DEFAULT_FILLERS.tr, stutterExceptions: DEFAULT_STUTTER_EXCEPTIONS.tr }));
  assert.deepEqual(r.map((x) => `${x.reason}:${x.text}`), ["filler:ıı", "filler:eee", "stutter:ama"]);
});

await test("stutters: a cut-off word with a dash ('th- the') is cut", () => {
  const json = transcriptJson([["s1", lay(0, [["It's", 0.3], ["th-", 0.15, 0.05], ["the", 0.2], ["end", 0.3]])]]);
  const r = detectCuts(words(json), detOpts());
  assert.deepEqual(r.map((x) => x.text), ["th-"]);
});

await test("retakes: a restarted sentence keeps the last take; off by default", () => {
  const json = transcriptJson([
    ["s1", lay(0, [["The", 0.2], ["best", 0.3], ["way", 0.3], ["to", 0.1], ["start", 0.4, 0.8]])],
    ["s1", lay(2.5, [["The", 0.2], ["best", 0.3], ["way", 0.3], ["to", 0.1], ["begin", 0.4], ["is", 0.2], ["today.", 0.4]])],
  ]);
  assert.equal(detectCuts(words(json), detOpts()).length, 0);
  const r = detectCuts(words(json), detOpts({ includeRetakes: true }));
  assert.equal(r.length, 1);
  assert.equal(r[0].reason, "retake");
  assert.equal(r[0].text, "The best way to start");
  assert.ok(sec(r[0].endTicks) <= 2.5 - 0.04 + 1e-9);
});

await test("speaker filter: only that speaker's fillers are cut", () => {
  const json = transcriptJson([
    ["s1", lay(0, [["Hi", 0.3], ["um", 0.3], ["there", 0.3]])],
    ["s2", lay(2, [["Uh", 0.3], ["hello", 0.3]])],
  ]);
  assert.equal(detectCuts(words(json), detOpts()).length, 2);
  assert.deepEqual(detectCuts(words(json), detOpts({ speaker: "s2" })).map((x) => x.text), ["Uh"]);
});

await test("word lists are validated", () => {
  assert.throws(() => validateWordList(["a b c d e f"], "words"), /INVALID_PARAMS/);
  assert.throws(() => validateWordList(["x".repeat(41)], "words"), /INVALID_PARAMS/);
  assert.deepEqual(validateWordList(["  you know ", ""], "words"), ["you know"]);
});

// ---- range planning ----
await test("range plan: overlapping ranges on linked A/V halves merge; frames snap inward; latest first", () => {
  const clips = [CLIP(), CLIP({ trackType: "video" })];
  const p = planRangeCuts(
    [
      { startTicks: t(1.01), endTicks: t(1.5), trackType: "audio", trackIndex: 0, clipIndex: 0, reason: "filler", text: "um" },
      { startTicks: t(1.4), endTicks: t(1.93), trackType: "video", trackIndex: 0, clipIndex: 0, reason: "stutter", text: "the" },
      { startTicks: t(5), endTicks: t(5.5), trackType: "audio", trackIndex: 0, clipIndex: 0, reason: "filler" },
    ],
    clips,
    { minCutTicks: BigInt(t(0.05)), frameTicks: FRAME, tokenSeed: "x" },
  );
  assert.equal(p.ranges.length, 2);
  assert.ok(BigInt(p.ranges[0].startTicks) > BigInt(p.ranges[1].startTicks), "latest first");
  const m = p.ranges[1];
  assert.deepEqual(m.reasons, ["filler", "stutter"]);
  assert.equal(BigInt(m.startTicks) % FRAME, 0n);
  assert.equal(BigInt(m.endTicks) % FRAME, 0n);
  assert.ok(sec(m.startTicks) >= 1.01 && sec(m.endTicks) <= 1.93);
});

// ---- transcript_edit planning ----
const ED = transcriptJson([
  ["s1", lay(0, [["Hello", 0.4], ["and", 0.2], ["welcome.", 0.5, 0.6]])],
  ["s1", lay(2, [["Today", 0.4], ["we", 0.2], ["talk", 0.3], ["about", 0.3], ["cats.", 0.5, 0.6]])],
  ["s1", lay(5, [["Cats", 0.4], ["are", 0.2], ["great.", 0.5, 0.6]])],
  ["s1", lay(7, [["Thanks", 0.4], ["for", 0.2], ["watching", 0.5], ["cats.", 0.5]])],
]);
const BOUNDS = { startTicks: 0n, endTicks: BigInt(t(30)) };
const EOPTS = { paddingTicks: BigInt(t(0.04)), maxExtendTicks: BigInt(t(0.3)), frameTicks: FRAME };

await test("edit plan: remove a segment by index, resulting transcript drops it", () => {
  const p = planTranscriptEdit(words(ED), [{ op: "remove", segments: [1] }], BOUNDS, EOPTS);
  assert.equal(p.ranges.length, 1);
  assert.ok(near(sec(p.ranges[0].startTicks), 1.7) && near(sec(p.ranges[0].endTicks), 4.4), `${sec(p.ranges[0].startTicks)}-${sec(p.ranges[0].endTicks)}`);
  assert.equal(p.resultingTranscript, "Hello and welcome. Cats are great. Thanks for watching cats.");
});

await test("edit plan: an ambiguous phrase is refused with the times; occurrence picks one", () => {
  assert.throws(() => planTranscriptEdit(words(ED), [{ op: "remove", phrase: "cats" }], BOUNDS, EOPTS), /AMBIGUOUS_PHRASE.*3 times/);
  const p = planTranscriptEdit(words(ED), [{ op: "remove", phrase: "cats", occurrence: 3 }], BOUNDS, EOPTS);
  assert.equal(p.ranges.length, 1);
  assert.ok(near(sec(p.ranges[0].startTicks), 8.34) && near(sec(p.ranges[0].endTicks), 9.2), `${sec(p.ranges[0].startTicks)}-${sec(p.ranges[0].endTicks)}`);
  assert.throws(() => planTranscriptEdit(words(ED), [{ op: "remove", phrase: "dogs" }], BOUNDS, EOPTS), /PHRASE_NOT_FOUND/);
  assert.throws(() => planTranscriptEdit(words(ED), [{ op: "remove", phrase: "cats", occurrence: 9 }], BOUNDS, EOPTS), /PHRASE_NOT_FOUND/);
  assert.equal(phraseSpans(words(ED), "Cats!").length, 3);
});

await test("edit plan: from/to range and overlapping operations", () => {
  const p = planTranscriptEdit(words(ED), [{ op: "remove", from: "today", to: "about" }], BOUNDS, EOPTS);
  assert.equal(p.ranges[0].text, "Today we talk about");
  assert.throws(
    () => planTranscriptEdit(words(ED), [{ op: "remove", segments: [1] }, { op: "remove", phrase: "talk about" }], BOUNDS, EOPTS),
    /OVERLAPPING_OPS/,
  );
  assert.throws(() => planTranscriptEdit(words(ED), [{ op: "remove", segments: [9] }], BOUNDS, EOPTS), /SEGMENT_NOT_FOUND/);
  assert.throws(() => planTranscriptEdit(words(ED), [{ op: "remove", segments: [1], phrase: "x" }], BOUNDS, EOPTS), /UNSUPPORTED_OP/);
});

await test("edit plan: keep_only cuts everything else in the instance, to the clip edges", () => {
  const p = planTranscriptEdit(words(ED), [{ op: "keep_only", segments: [2] }], BOUNDS, EOPTS);
  assert.equal(p.resultingTranscript, "Cats are great.");
  const r = p.ranges.map((x) => [sec(x.startTicks), sec(x.endTicks)]);
  assert.equal(r[0][0], 0);
  assert.ok(near(r[0][1], 4.96), JSON.stringify(r));
  assert.equal(r[r.length - 1][1], 30);
  assert.ok(near(r[r.length - 1][0], 6.34), JSON.stringify(r));
});

await test("edit plan: reorder swaps two adjacent pieces on frame boundaries and refuses mixing", () => {
  const p = planTranscriptEdit(words(ED), [{ op: "reorder", segments: [2], targetIndex: 1 }], BOUNDS, EOPTS);
  assert.ok(p.reorder);
  const { p0, p1, p2 } = p.reorder;
  for (const x of [p0, p1, p2]) assert.equal(BigInt(x) % FRAME, 0n);
  // Cuts sit in the middle of the pauses (1.3-2.0, 4.1-5.0, 6.3-7.0), snapped to 25 fps frames.
  assert.ok(near(sec(p0), 1.64, 0.001) && near(sec(p1), 4.56, 0.001) && near(sec(p2), 6.64, 0.001), `${sec(p0)} ${sec(p1)} ${sec(p2)}`);
  assert.equal(p.resultingTranscript, "Hello and welcome. Cats are great. Today we talk about cats. Thanks for watching cats.");
  assert.throws(() => planTranscriptEdit(words(ED), [{ op: "reorder", segments: [2], targetIndex: 1 }, { op: "remove", segments: [0] }], BOUNDS, EOPTS), /UNSUPPORTED_OP/);
  assert.throws(() => planTranscriptEdit(words(ED), [{ op: "reorder", segments: [2], targetIndex: 3 }], BOUNDS, EOPTS), /UNSUPPORTED_OP/);
  const end = planTranscriptEdit(words(ED), [{ op: "reorder", segments: [0], targetIndex: 99 }], BOUNDS, EOPTS);
  assert.equal(end.resultingTranscript, "Today we talk about cats. Cats are great. Thanks for watching cats. Hello and welcome.");
  assert.equal(end.reorder.p2, String(BOUNDS.endTicks));
});

// ---- e2e against a simulated linked A/V timeline ----
/** Items: {type, index, start, end, in, pid, path}. Linked halves share pid + times. */
function makeTimeline(json, len = 10, { moveLinked = false } = {}) {
  let items = [
    { type: "video", index: 0, start: 0n, end: BigInt(t(len)), in: 0n, pid: PID, path: MEDIA },
    { type: "audio", index: 0, start: 0n, end: BigInt(t(len)), in: 0n, pid: PID, path: MEDIA },
  ];
  const calls = [];
  const onTrack = (type, index) => items.filter((i) => i.type === type && i.index === index).sort((a, b) => (a.start < b.start ? -1 : 1));
  const get = (p) => {
    const it = onTrack(p.trackType, p.trackIndex)[p.clipIndex];
    assert.ok(it, `no clip ${p.trackType} ${p.trackIndex} #${p.clipIndex}`);
    return it;
  };
  const partners = (it) => items.filter((o) => o !== it && o.type !== it.type && o.pid === it.pid && o.start === it.start && o.end === it.end);
  const view = (type, index) =>
    onTrack(type, index).map((i, k) => ({
      clipIndex: k,
      startTicks: String(i.start),
      endTicks: String(i.end),
      inPointTicks: String(i.in),
      outPointTicks: String(i.in + i.end - i.start),
      speed: 1,
      mediaFilePath: i.path,
      projectItemId: i.pid,
    }));
  const free = (type, index, s, e, except = []) => !items.some((o) => !except.includes(o) && o.type === type && o.index === index && o.start < e && o.end > s);
  return {
    calls,
    items: () => items,
    relay: {
      async call(method, p) {
        calls.push(method);
        switch (method) {
          case "track.list":
            return [{ trackType: "video", trackIndex: 0 }, { trackType: "audio", trackIndex: 0 }];
          case "clip.list":
            return view(p.trackType, p.trackIndex);
          case "sequence.getSettings":
            return { timebaseTicksPerFrame: String(FRAME) };
          case "transcript.export":
            return { json };
          case "media.getInfo":
            return { mediaFilePath: MEDIA };
          case "marker.add":
            return { added: true };
          case "timeline.batch": {
            items = applyBatch(items, p.ops, { type: "type", index: "index", start: "start", end: "end", inPoint: "in" });
            return { applied: p.ops.length };
          }
          case "clip.split": {
            const host = get(p);
            const at = BigInt(p.atTicks);
            assert.equal(at % FRAME, 0n, "split off-frame");
            for (const it of [host, ...partners(host)]) {
              assert.ok(at > it.start && at < it.end, "split outside clip");
              items.push({ ...it, start: at, in: it.in + (at - it.start) });
              it.end = at;
            }
            return { split: true };
          }
          case "clip.rippleDelete":
          case "clip.lift": {
            const host = get(p);
            const gone = [host, ...partners(host)];
            items = items.filter((i) => !gone.includes(i));
            if (method === "clip.rippleDelete") {
              const d = host.end - host.start;
              for (const o of items) if (o.start >= host.end) { o.start -= d; o.end -= d; }
            }
            return { deleted: true };
          }
          case "clip.clone": {
            const host = get(p);
            const off = BigInt(p.offsetTicks);
            const targets = [host, ...partners(host)];
            for (const it of targets) if (!free(it.type, it.index, it.start + off, it.end + off)) throw new Error("[CONFLICT] destination not empty");
            for (const it of targets) items.push({ ...it, start: it.start + off, end: it.end + off });
            return { cloned: targets.length };
          }
          case "clip.move": {
            // Moves the one item only, or (moveLinked) its linked halves too:
            // the tool must work either way.
            const it = get(p);
            const to = BigInt(p.newStartTicks);
            const d = to - it.start;
            const group = moveLinked ? [it, ...partners(it)] : [it];
            for (const g of group) if (!free(g.type, g.index, g.start + d, g.end + d, group)) throw new Error("move onto another clip");
            for (const g of group) { g.start += d; g.end += d; }
            return { moved: true };
          }
          default:
            throw new Error(`unexpected relay call ${method}`);
        }
      },
    },
  };
}
const MUTATING = ["timeline.batch", "clip.split", "clip.rippleDelete", "clip.lift", "clip.clone", "clip.move", "marker.add"];
const tool = (name) => transcriptEditTools.find((x) => x.name === name);
/** Source seconds heard at each sequence second, from track type. */
const sourceAt = (items, type, s) => {
  const it = items.find((i) => i.type === type && i.start <= BigInt(t(s)) && i.end > BigInt(t(s)));
  return it ? sec(it.in + BigInt(t(s)) - it.start) : null;
};
const { z } = await import("zod");
/** Run a tool as the server does: zod defaults first, then the handler. */
const call = (name, p, tl) => tool(name).handler(z.object(tool(name).inputSchema).parse(p), tl);

{
  const json = transcriptJson([["s1", lay(0, [["So", 0.3], ["um", 0.3, 0.2], ["the", 0.2, 0.05], ["the", 0.2], ["human", 0.4], ["uh", 0.3, 0.4], ["plan", 0.4], ["works.", 0.4]])]]);
  const tl = makeTimeline(json);
  const base = { projectItemId: PID, includeRetakes: false, confirm: false };
  const dry = await call("workflow_cut_fillers", base, tl);
  await test("e2e fillers: dry run lists 'um the' (one range, both reasons) and 'uh', and changes nothing", () => {
    assert.equal(dry.data.dryRun, true);
    assert.deepEqual(dry.data.ranges.map((r) => `${r.reason}:${r.text}`), ["filler+stutter:um the", "filler:uh"], JSON.stringify(dry.data.ranges));
    assert.deepEqual(tl.calls.filter((c) => MUTATING.includes(c)), []);
  });
  await test("e2e fillers: a wrong planToken is refused with STALE_PLAN and doesn't leak the token", async () => {
    await assert.rejects(call("workflow_cut_fillers", { ...base, confirm: true, planToken: "nope" }, tl), (e) => /STALE_PLAN/.test(e.message) && !e.message.includes(dry.data.planToken));
    assert.ok(!tl.calls.includes("clip.split"));
  });
  const done = await call("workflow_cut_fillers", { ...base, confirm: true, planToken: dry.data.planToken }, tl);
  await test("e2e fillers: apply cuts video and audio together, the kept words stay, no gaps", () => {
    assert.equal(done.data.appliedCuts, 2);
    const it = tl.items();
    for (const type of ["video", "audio"]) {
      const list = it.filter((i) => i.type === type).sort((a, b) => (a.start < b.start ? -1 : 1));
      for (let k = 1; k < list.length; k++) assert.equal(list[k].start, list[k - 1].end, "no gaps");
      const total = sec(list[list.length - 1].end);
      assert.ok(near(total, 10 - dry.data.totalSecondsRemoved, 0.001), `${type} ${total}`);
    }
    // The source time of "plan" (2.9-3.3) is still heard somewhere.
    const audio = it.filter((i) => i.type === "audio");
    assert.ok(audio.some((i) => sec(i.in) <= 2.9 && sec(i.in + i.end - i.start) >= 3.3));
    // "human" (1.25-1.65) intact.
    assert.ok(audio.some((i) => sec(i.in) <= 1.25 && sec(i.in + i.end - i.start) >= 1.65));
  });
  await test("e2e fillers: addMarkers in the dry run only adds markers", async () => {
    const m = makeTimeline(json);
    const r = await call("workflow_cut_fillers", { ...base, addMarkers: true }, m);
    assert.equal(r.data.markers.added, 2);
    assert.deepEqual(m.calls.filter((c) => MUTATING.includes(c) && c !== "marker.add"), []);
  });
  await test("e2e fillers: replaying the token after the edit is refused", async () => {
    await assert.rejects(call("workflow_cut_fillers", { ...base, confirm: true, planToken: dry.data.planToken }, tl), /STALE_PLAN/);
  });
  await test("e2e fillers: no transcript gives NO_TRANSCRIPT with the transcribe hint", async () => {
    const empty = makeTimeline("");
    empty.relay.call = ((orig) => async (m, p) => (m === "transcript.export" ? Promise.reject(new Error("No transcript for this clip")) : orig(m, p)))(empty.relay.call);
    await assert.rejects(call("workflow_cut_fillers", base, empty), /NO_TRANSCRIPT.*transcribe: true/);
  });
}

{
  const tl = makeTimeline(ED);
  const dry = await call("transcript_edit", { projectItemId: PID, operations: [{ op: "remove", phrase: "talk about" }] }, tl);
  await test("e2e edit: remove a phrase: dry run, then apply", async () => {
    assert.equal(dry.data.dryRun, true);
    assert.equal(dry.data.ranges.length, 1);
    assert.match(dry.data.resultingTranscript, /Today we cats\./);
    const r = await call("transcript_edit", { projectItemId: PID, operations: [{ op: "remove", phrase: "talk about" }], confirm: true, planToken: dry.data.planToken }, tl);
    assert.equal(r.data.appliedCuts, 1);
    const audio = tl.items().filter((i) => i.type === "audio");
    assert.equal(audio.length, 2);
    // "we" (2.5-2.7) and "cats." (3.6-4.1) are kept whole
    assert.ok(audio.some((i) => sec(i.in) <= 2.5 && sec(i.in + i.end - i.start) >= 2.7));
    assert.ok(audio.some((i) => sec(i.in) <= 3.6 && sec(i.in + i.end - i.start) >= 4.1));
    // and "talk about" (2.8-3.5) is gone
    assert.ok(!audio.some((i) => sec(i.in) < 3.0 && sec(i.in + i.end - i.start) > 3.0));
  });
}

for (const moveLinked of [false, true]) {
  const tl = makeTimeline(ED, 10, { moveLinked });
  const ops = [{ op: "reorder", segments: [2], targetIndex: 1 }];
  const dry = await call("transcript_edit", { projectItemId: PID, operations: ops }, tl);
  const before = tl.items().map((i) => ({ ...i }));
  const r = await call("transcript_edit", { projectItemId: PID, operations: ops, confirm: true, planToken: dry.data.planToken }, tl);
  await test(`e2e reorder (${moveLinked ? "Premiere moves linked halves together" : "each half moves alone"}): segment 2 now plays before segment 1 on video AND audio; length unchanged`, () => {
    assert.equal(r.data.applied, true, JSON.stringify(r.data));
    assert.ok(!tl.calls.some((c) => c === "clip.insert"), "insert must never be used");
    const p0 = 1.64;
    const blockLen = 6.64 - 4.56;
    for (const type of ["video", "audio"]) {
      const list = tl.items().filter((i) => i.type === type).sort((a, b) => (a.start < b.start ? -1 : 1));
      assert.equal(list[list.length - 1].end, before.find((i) => i.type === type).end, `${type} length changed`);
      for (let k = 1; k < list.length; k++) assert.equal(list[k].start, list[k - 1].end, `${type} gap`);
      // Right after p0 the source is "Cats are great." (source 5.0 s).
      assert.ok(near(sourceAt(tl.items(), type, p0 + 0.05), 4.61, 0.001), `${type} ${sourceAt(tl.items(), type, p0 + 0.05)}`);
      // After the moved block comes "Today..." (source from 1.64).
      assert.ok(near(sourceAt(tl.items(), type, p0 + blockLen + 0.05), 1.69, 0.001), `${type} ${sourceAt(tl.items(), type, p0 + blockLen + 0.05)}`);
      // Thanks... (source 7.0) still at 7.0
      assert.ok(near(sourceAt(tl.items(), type, 7.05), 7.05, 0.01));
    }
  });
  await test(`e2e reorder (${moveLinked ? "linked" : "single"}): dry run returns the new transcript order`, () => {
    assert.equal(dry.data.resultingTranscript, "Hello and welcome. Cats are great. Today we talk about cats. Thanks for watching cats.");
  });
}

await test("e2e apply: a range with nothing after it is lifted, so other tracks don't move for it", async () => {
  const tl = makeTimeline("");
  const overlay = { type: "video", index: 1, start: BigInt(t(8.4)), end: BigInt(t(9.4)), in: 0n, pid: "other", path: "C:\\Footage\\broll.mp4" };
  tl.items().push(overlay);
  const range = (a, b) => ({ trackType: "video", trackIndex: 0, startTicks: t(a), endTicks: t(b) });
  const r = await applyCutPlan(tl, undefined, [range(8, 10), range(2, 3)]);
  assert.equal(r.done, 2, JSON.stringify(r.results));
  // Only the 1 s ripple of the mid-timeline cut moves the overlay.
  const moved = tl.items().find((i) => i.pid === "other");
  assert.ok(near(sec(moved.start), 7.4, 0.001), String(sec(moved.start)));
});

await test("e2e: video and audio that don't line up are refused before planning", async () => {
  const tl = makeTimeline(transcriptJson([["s1", lay(0, [["So", 0.3], ["um", 0.3, 0.2], ["yes.", 0.4]])]]));
  tl.items().find((i) => i.type === "audio").start = BigInt(t(0.4));
  await assert.rejects(call("workflow_cut_fillers", { projectItemId: PID }, tl), /AV_OUT_OF_SYNC/);
  assert.deepEqual(tl.calls.filter((c) => MUTATING.includes(c)), []);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
