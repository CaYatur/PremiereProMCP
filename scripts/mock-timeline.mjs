/**
 * timeline.batch for the simulated timelines in the tests, behaving as
 * Premiere 27.0 did live: all ops are looked up in the timeline as it was,
 * a clone overwrites what it lands on, setStart trims the head (the in point
 * follows) and a ripple removal pulls every later item on every track back.
 * Nothing changes if any op fails. Items hold bigint ticks.
 */
export function applyBatch(items, ops, keys) {
  const { type, index, start, end, inPoint } = keys;
  const next = items.map((i) => ({ ...i }));
  const find = (ref) => {
    const k = items.findIndex((i) => i[type] === ref.trackType && i[index] === ref.trackIndex && i[start] === BigInt(ref.startTicks));
    if (k < 0) throw new Error(`No ${ref.trackType} item starts at ${ref.startTicks} on track ${ref.trackIndex}.`);
    return next[k];
  };
  const prepared = ops.map((o) => (o.op === "remove" ? { ...o, targets: o.items.map(find) } : { ...o, target: find(o.item), from: { ...find(o.item) } }));
  let out = next;
  for (const p of prepared) {
    if (p.op === "setStart") {
      const at = BigInt(p.ticks);
      p.target[inPoint] += at - p.target[start];
      p.target[start] = at;
    } else if (p.op === "setEnd") {
      p.target[end] = BigInt(p.ticks);
    } else if (p.op === "clone") {
      const s = BigInt(p.toTicks);
      const e = s + p.from[end] - p.from[start];
      const kept = [];
      for (const o of out) {
        if (o[type] !== p.from[type] || o[index] !== p.from[index] || o[end] <= s || o[start] >= e) kept.push(o);
        else {
          if (o[start] < s) kept.push({ ...o, [end]: s });
          if (o[end] > e) kept.push({ ...o, [start]: e, [inPoint]: o[inPoint] + (e - o[start]) });
        }
      }
      kept.push({ ...p.from, [start]: s, [end]: e });
      out = kept;
    } else {
      out = out.filter((o) => !p.targets.includes(o));
      if (p.ripple) {
        const at = p.targets[0][end];
        const d = at - p.targets[0][start];
        for (const o of out) if (o[start] >= at) { o[start] -= d; o[end] -= d; }
      }
    }
  }
  return out;
}
