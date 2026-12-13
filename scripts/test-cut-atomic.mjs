#!/usr/bin/env node
/**
 * Every cut range is all or nothing (server/dist/cutApply.js): Premiere's
 * "script object is no longer valid" bursts, timeouts and hard failures are
 * injected into a simulated timeline, with a fake clock so nothing waits.
 * Run after `npm run build --workspace=server`.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { applyBatch } from "./mock-timeline.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { applyCutPlan } = await import(pathToFileURL(path.join(root, "server/dist/cutApply.js")).href);

const T = 254016000000n;
const FRAME = T / 25n;
const t = (s) => BigInt(Math.round(s * 25)) * FRAME;
const sec = (x) => Number(x) / Number(T);
const STALE = "[PREMIERE_API_ERROR] timeline.batch: The script object is no longer valid.";
const KEYS = { type: "trackType", index: "trackIndex", start: "start", end: "end", inPoint: "in" };

const clip = (trackType, trackIndex, s, e, inP = 0, pid = "talk") => ({ trackType, trackIndex, start: t(s), end: t(e), in: t(inP), pid });
/** Dialogue on V1/A1, an overlay on V2, a music bed on A3. */
const fixture = () => [clip("video", 0, 0, 40), clip("audio", 0, 0, 40), clip("video", 1, 20, 30, 0, "broll"), clip("audio", 2, 0, 40, 0, "music")];

/** fault(n) for the n-th batch call: "stale" (nothing happens), "late"
 * (it happens, then times out), "partial" (part of it happens, then it is
 * rejected), "hard", or nothing. `unreadable(n)` makes that many reads fail
 * right after the n-th batch. */
function makeRelay(fault = () => undefined, items = fixture(), unreadable = () => 0) {
  const state = { items, batches: 0, blind: 0 };
  state.relay = {
    async call(method, p) {
      if (method === "track.list") return [["video", 0], ["video", 1], ["audio", 0], ["audio", 2]].map(([trackType, trackIndex]) => ({ trackType, trackIndex }));
      if (method === "clip.list" && state.blind > 0) {
        state.blind--;
        throw new Error("[PREMIERE_API_ERROR] clip.list: The script object is no longer valid.");
      }
      if (method === "clip.list")
        return state.items
          .filter((i) => i.trackType === p.trackType && i.trackIndex === p.trackIndex)
          .sort((a, b) => (a.start < b.start ? -1 : 1))
          .map((i) => ({ startTicks: String(i.start), endTicks: String(i.end), inPointTicks: String(i.in), outPointTicks: String(i.in + i.end - i.start), projectItemId: i.pid }));
      if (method === "sequence.getSettings") return { timebaseTicksPerFrame: String(FRAME) };
      assert.equal(method, "timeline.batch");
      const kind = fault(++state.batches, p.ops);
      state.blind = unreadable(state.batches, p.ops);
      if (kind === "stale") throw new Error(STALE);
      // Worded as the panel words a failed transaction.
      if (kind === "hard") throw new Error("[PREMIERE_API_ERROR] timeline.batch: executeTransaction(PPMCP timeline_batch): Invalid parameter");
      if (kind === "partial") {
        const [first] = p.ops;
        const part = p.ops.length > 1 ? p.ops.slice(0, Math.ceil(p.ops.length / 2)) : [first.op === "remove" ? { ...first, items: first.items.slice(0, 1) } : first];
        state.items = applyBatch(state.items, part, KEYS);
        throw new Error(STALE);
      }
      state.items = applyBatch(state.items, p.ops, KEYS);
      if (kind === "late") throw new Error('[TIMEOUT] No response for method "timeline.batch"');
      return { applied: p.ops.length };
    },
  };
  return state;
}
const run = (tl, ranges, opts = {}) => {
  let time = 0;
  const clock = { now: () => time, sleep: async (ms) => void (time += ms) };
  const plan = ranges.map(([a, b]) => ({ trackType: "video", trackIndex: 0, startTicks: String(t(a)), endTicks: String(t(b)) }));
  return applyCutPlan(tl, undefined, plan, { pace: async () => {}, clock, maxWaitMs: 60000, maxRestoreMs: 120000, ...opts });
};
/** What each track plays: adjacent pieces of one source read as one. */
const playing = (items) => {
  const out = {};
  for (const i of [...items].sort((a, b) => (a.start < b.start ? -1 : 1))) {
    const list = (out[`${i.trackType}${i.trackIndex}`] ??= []);
    list.push(`${sec(i.start)}-${sec(i.end)}@${sec(i.in)}:${i.pid}`);
  }
  return out;
};
// Latest first. Covers a head, a tail, a middle and a range up to a clip edge.
const RANGES = [[36, 40], [25, 27], [12, 13], [5, 7], [0, 1]];
const clean = [];
for (let k = 0; k <= RANGES.length; k++) {
  const tl = makeRelay();
  const r = await run(tl, RANGES.slice(0, k));
  assert.equal(r.done, k, JSON.stringify(r.results));
  clean.push(playing(tl.items));
}

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n     ${e.message}`);
  }
}
const cleanBatches = await (async () => {
  const tl = makeRelay();
  await run(tl, RANGES);
  return tl.batches;
})();

await test("a clean run leaves no copies, keeps audio with video and lifts the tail", () => {
  const end = clean[RANGES.length];
  assert.deepEqual(end.video0, end.audio0);
  assert.equal(end.video0.at(-1).split("-")[1].split("@")[0], "30");
  assert.equal(end.video0.length, 4);
  assert.deepEqual(end.audio2, ["0-40@0:music"]);
});

for (const kind of ["stale", "late"]) {
  await test(`one "${kind}" failure at any edit: still fully applied`, async () => {
    for (let n = 1; n <= cleanBatches; n++) {
      const tl = makeRelay((i) => (i === n ? kind : undefined));
      const r = await run(tl, RANGES);
      assert.equal(r.done, RANGES.length, `at ${n}: ${JSON.stringify(r.results)}`);
      assert.deepEqual(playing(tl.items), clean[RANGES.length], `at ${n}`);
    }
  });
}

await test("a burst shorter than the limit is waited out and reported as retries", async () => {
  const tl = makeRelay((i) => (i >= 7 && i < 14 ? "stale" : undefined));
  const r = await run(tl, RANGES);
  assert.equal(r.done, RANGES.length);
  assert.equal(r.results.reduce((s, x) => s + (x.retries ?? 0), 0), 7);
  assert.deepEqual(playing(tl.items), clean[RANGES.length]);
});

await test("a burst longer than the limit, starting at any edit: whole ranges only, nothing half done", async () => {
  for (let n = 1; n <= cleanBatches; n++) {
    // 60 s of 10 s backoff is about 8 tries; 12 outlasts it, not the restore.
    const tl = makeRelay((i) => (i >= n && i < n + 12 ? "stale" : undefined));
    const r = await run(tl, RANGES);
    const now = playing(tl.items);
    assert.deepEqual(now.video0, now.audio0, `A/V at ${n}`);
    assert.deepEqual(now, clean[r.done], `at ${n}: ${r.done} done, ${JSON.stringify(r.results.at(-1))}`);
    if (r.done < RANGES.length) assert.match(r.results.at(-1).error ?? r.results.at(-1).warning, /left as it was|could not be removed/);
  }
});

await test("a hard error is not retried and the range is put back", async () => {
  // Third batch of the first interior range: the split itself has happened by the delete.
  const tl = makeRelay((i, ops) => (ops.some((o) => o.op === "remove" && o.ripple) ? "hard" : undefined));
  const r = await run(tl, [[12, 13]]);
  assert.equal(r.done, 0);
  assert.equal(r.results[0].retries, undefined);
  assert.match(r.results[0].error, /left as it was/);
  assert.deepEqual(playing(tl.items), clean[0]);
});

await test("putting a range back never takes a clip near the old end for a copy", async () => {
  const items = () => [clip("video", 0, 0, 30), clip("audio", 0, 0, 30), clip("video", 0, 38, 40, 30), clip("audio", 0, 38, 40, 30)];
  const tl = makeRelay((i, ops) => (ops.some((o) => o.op === "remove" && o.ripple) ? "hard" : undefined), items());
  const r = await run(tl, [[2, 22]]);
  assert.equal(r.done, 0);
  assert.deepEqual(playing(tl.items), playing(items()));
});

await test("when Premiere never takes another edit, the message says what to do", async () => {
  const tl = makeRelay((i) => (i >= 4 ? "stale" : undefined));
  const r = await run(tl, [[12, 13]]);
  assert.equal(r.done, 0);
  assert.match(r.results[0].error, /Edit > Undo/);
  // The split was in place: the picture and sound are still what they were.
  assert.deepEqual(playing(tl.items).video0, playing(tl.items).audio0);
});

const isRipple = (ops) => ops.some((o) => o.op === "remove" && o.ripple);

await test("a failed delete with an unreadable timeline is not taken for done", async () => {
  // 36-39 leaves a tail that a wrong "done" would remove as a working copy.
  for (const range of [[36, 39], [12, 13]]) {
    let once = false;
    const tl = makeRelay(
      (i, ops) => (isRipple(ops) ? "hard" : undefined),
      fixture(),
      (i, ops) => (isRipple(ops) && !once ? ((once = true), 6) : 0),
    );
    const r = await run(tl, [range]);
    assert.equal(r.done, 0, JSON.stringify(r.results));
    assert.deepEqual(playing(tl.items), clean[0]);
  }
});

await test("a timeline that stays unreadable is left alone and reported", async () => {
  let after;
  const tl = makeRelay((i, ops) => (isRipple(ops) ? ((after ??= i), "hard") : undefined), fixture(), (i, ops) => (isRipple(ops) ? 1e9 : 0));
  const r = await run(tl, [[36, 39]]);
  assert.equal(r.done, 0);
  assert.match(r.results[0].error, /could not be read, so nothing more was changed/);
  assert.equal(tl.batches, after);
});

await test("a transaction that half applies: finished, put back, or stopped with a message", async () => {
  for (let n = 1; n <= cleanBatches; n++) {
    let ripple = false;
    let at;
    const tl = makeRelay((i, ops) => (i === n ? ((ripple = isRipple(ops)), (at = i), "partial") : undefined));
    const r = await run(tl, RANGES);
    if (ripple) {
      // One track rippled and the other not: no second delete, no overwrite.
      assert.match(r.results.at(-1).error, /Edit > Undo/, `at ${n}`);
      assert.equal(tl.batches, at, `no edit after a half delete at ${n}`);
    } else {
      assert.deepEqual(playing(tl.items), clean[r.done], `at ${n}: ${JSON.stringify(r.results.at(-1))}`);
      assert.equal(r.done, RANGES.length, `at ${n}: ${JSON.stringify(r.results.at(-1))}`);
    }
  }
});

await test("random failures: every run ends as whole ranges, audio with video", async () => {
  for (let seed = 1; seed <= 300; seed++) {
    let x = seed;
    const rand = () => (x = (x * 48271) % 2147483647) / 2147483647;
    let burst = 0;
    const tl = makeRelay(
      (i, ops) => {
        if (burst > 0) return burst--, "stale";
        const v = rand();
        if (v < 0.03) burst = Math.floor(rand() * 12);
        if (v >= 0.15 && v < 0.2 && !isRipple(ops)) return "partial";
        return v < 0.12 ? "stale" : v < 0.15 ? "late" : undefined;
      },
      fixture(),
      () => (rand() < 0.05 ? 1 + Math.floor(rand() * 5) : 0),
    );
    const r = await run(tl, RANGES);
    assert.deepEqual(playing(tl.items), clean[r.done], `seed ${seed}: ${JSON.stringify(r.results.at(-1))}`);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
