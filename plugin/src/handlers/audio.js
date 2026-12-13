/**
 * Audio handlers — live-probed scale (2026-07-11):
 *
 * Premiere UXP Volume > Level is a LINEAR 0..1 control mapped to the clip
 * rubber-band, whose TOP is about **+15 dB** (not 0 dB).
 *
 *   linear 0.0  → silence (−∞ dB)
 *   linear ~0.178 → **0 dB unity**   (10^((0-15)/20))
 *   linear 1.0  → **+15 dB** (rubber-band max)
 *
 * Public MCP API still uses **decibels** for agents:
 *   decibels: 0  → unity (default)
 *   decibels: -6 → quieter
 *   decibels: +6..+15 → louder (model may boost; clamp +15)
 *
 * Do NOT force Channel Volume L/R to 1 — that was stacking extra gain.
 */
const {
  apiError,
  ppro,
  getActiveProject,
  getSequence,
  getTrack,
  getTrackItems,
  getComponents,
  getComponentDisplayName,
  getComponentParams,
  setParamValue,
  tickTime,
  createKeyframeAt,
  runTransaction,
} = require("../ppro.js");

/** Rubber-band top in dB (Premiere clip volume line max). */
const LEVEL_MAX_DB = 15;

async function resolveAudioFilterName(requested) {
  let names;
  try {
    names = await ppro.AudioFilterFactory.getDisplayNames();
  } catch {
    return requested;
  }
  if (!Array.isArray(names) || names.includes(requested)) return requested;
  const wanted = requested.replace(/^(AE\.)?ADBE\s+/i, "").trim().toLowerCase();
  const exact = names.find((n) => n.toLowerCase() === wanted);
  if (exact) return exact;
  const similar = names.filter((n) => n.toLowerCase().includes(wanted) || wanted.includes(n.toLowerCase()));
  const e = new Error(
    `No audio effect named "${requested}". ${
      similar.length ? `Did you mean: ${similar.slice(0, 8).join(", ")}?` : `Available: ${names.join(", ")}.`
    }`,
  );
  e.code = "INVALID_PARAMS";
  throw e;
}

async function getItem({ sequenceId, trackIndex, clipIndex }) {
  const project = await getActiveProject();
  const sequence = await getSequence(project, sequenceId);
  const track = await getTrack(sequence, "audio", trackIndex);
  const items = await getTrackItems(track);
  const item = items[clipIndex];
  if (!item) {
    const e = new Error(`No clip at index ${clipIndex} on audio track ${trackIndex}.`);
    e.code = "NOT_FOUND";
    throw e;
  }
  return { project, item };
}

/** Deep-unwrap Premiere keyframe / param values ({value:{value:n}} etc.). */
function unwrapParamValue(v, depth = 0) {
  if (depth > 5) return v;
  if (v && typeof v === "object" && "value" in v) return unwrapParamValue(v.value, depth + 1);
  return v;
}

/**
 * Agent dB → Premiere Level linear 0..1.
 * 0 dB → ~0.1778, +15 dB → 1.0, −∞ → 0.
 */
function dbToLinear(db) {
  if (!Number.isFinite(db)) db = 0;
  const clampedDb = Math.max(-96, Math.min(LEVEL_MAX_DB, db));
  const lin = Math.pow(10, (clampedDb - LEVEL_MAX_DB) / 20);
  return Math.max(0, Math.min(1, lin));
}

/** Premiere Level linear → agent dB. */
function linearToDb(lin) {
  const n = Number(unwrapParamValue(lin));
  if (!Number.isFinite(n) || n <= 1e-12) return -100;
  return 20 * Math.log10(n) + LEVEL_MAX_DB;
}

async function findVolumeComponents(item) {
  const { components } = await getComponents(item);
  let volume = null;
  let channelVolume = null;
  for (const comp of components) {
    const name = await getComponentDisplayName(comp);
    if (name === "Volume") volume = comp;
    if (name === "Channel Volume") channelVolume = comp;
  }
  return { volume, channelVolume };
}

async function findParam(comp, displayName) {
  if (!comp) return undefined;
  const params = await getComponentParams(comp);
  return params.find((p) => p.displayName === displayName);
}

async function readParamNumeric(param) {
  if (!param) return undefined;
  try {
    if (typeof param.getStartValue === "function") {
      return unwrapParamValue(await param.getStartValue());
    }
  } catch {
    /* */
  }
  try {
    if (typeof param.getValueAtTime === "function") {
      const z = ppro.TickTime && ppro.TickTime.TIME_ZERO ? ppro.TickTime.TIME_ZERO : tickTime("0");
      return unwrapParamValue(await param.getValueAtTime(z));
    }
  } catch {
    /* */
  }
  return undefined;
}

async function clearTimeVarying(project, param, label) {
  if (!param || typeof param.createSetTimeVaryingAction !== "function") return;
  try {
    runTransaction(project, label, (c) => {
      const tv = param.createSetTimeVaryingAction(false);
      if (tv) c.addAction(tv);
    });
  } catch {
    /* optional */
  }
}

/**
 * Set Volume > Level from agent dB. Unmute only. Leave Channel Volume alone.
 */
async function applyLevelFromDb(project, item, db) {
  const linear = dbToLinear(db);
  const { volume } = await findVolumeComponents(item);
  if (!volume) {
    const e = new Error("Could not find Volume component on this audio clip.");
    e.code = "NOT_FOUND";
    throw e;
  }
  const level = await findParam(volume, "Level");
  const muteP = await findParam(volume, "Mute");
  if (!level) {
    const e = new Error('Could not find Volume/"Level" on this clip.');
    e.code = "NOT_FOUND";
    throw e;
  }

  await clearTimeVarying(project, level, "PPMCP audio Level timeVarying=false");
  await setParamValue(project, level, linear, "PPMCP audio_set_gain Level");

  if (muteP) {
    try {
      await clearTimeVarying(project, muteP, "PPMCP audio Mute tv=false");
      await setParamValue(project, muteP, 0, "PPMCP audio unmute");
    } catch {
      try {
        await setParamValue(project, muteP, false, "PPMCP audio unmute bool");
      } catch {
        /* */
      }
    }
  }

  try {
    if (typeof item.setMute === "function") await item.setMute(false);
  } catch {
    /* */
  }

  const readLinear = await readParamNumeric(level);
  const readDb = linearToDb(readLinear);
  const unityOk = Math.abs(readDb - db) < 1.5 || (db === 0 && Math.abs(readDb) < 1.5);
  return { linear, readLinear, readDb, unityOk };
}

/** Sequence time <-> source (media) time for a track item. Keyframe times
 * on a clip's params are media time (see createKeyframeAt in ppro.js). */
async function timeMap(item) {
  const start = BigInt((await item.getStartTime()).ticks);
  const end = BigInt((await item.getEndTime()).ticks);
  const inPoint = BigInt((await item.getInPoint()).ticks);
  const outPoint = BigInt((await item.getOutPoint()).ticks);
  const tl = end - start;
  const src = outPoint - inPoint;
  return {
    start,
    end,
    toSource: (seq) => inPoint + (tl > 0n ? ((BigInt(seq) - start) * src) / tl : BigInt(seq) - start),
    toSequence: (s) => start + (src > 0n ? ((BigInt(s) - inPoint) * tl) / src : BigInt(s) - inPoint),
  };
}

async function levelKeyframeList(level) {
  if (typeof level.getKeyframeListAsTickTimes !== "function") return [];
  const list = (await level.getKeyframeListAsTickTimes()) || [];
  return Array.from(list).map((t) => BigInt(String(t && t.ticks !== undefined ? t.ticks : t)));
}

module.exports = {
  "audio.setGain": async (params) => {
    const { project, item } = await getItem(params);
    const raw = params.decibels;
    const db =
      raw === undefined || raw === null || raw === ""
        ? 0
        : Number(raw);
    if (!Number.isFinite(db)) {
      const e = new Error("audio.setGain requires numeric decibels (0 = unity, negative quieter, max +15).");
      e.code = "INVALID_PARAMS";
      throw e;
    }
    // Agent range: −48 .. +15 (rubber-band max). Default 0 = unity.
    const clampedDb = Math.max(-48, Math.min(LEVEL_MAX_DB, db));
    const result = await applyLevelFromDb(project, item, clampedDb);
    return {
      decibels: clampedDb,
      requested: db,
      linear: result.linear,
      readLinear: result.readLinear,
      readDb: result.readDb,
      unityOk: result.unityOk,
      note: `Level linear ${result.linear.toFixed(4)} ≈ ${clampedDb} dB (0 dB unity; +15 dB = linear 1.0 max). Channel Volume not modified.`,
    };
  },

  // Volume > Level keyframes of one audio clip, in sequence time, with
  // their level in dB. timeVarying false means no keyframes (one level).
  "audio.getVolumeKeyframes": async (params) => {
    const { item } = await getItem(params);
    const { volume } = await findVolumeComponents(item);
    const level = volume ? await findParam(volume, "Level") : undefined;
    if (!level) throw apiError("audio.getVolumeKeyframes", new Error('Could not find a Volume/"Level" component param on this clip.'));
    try {
      const map = await timeMap(item);
      const timeVarying = typeof level.isTimeVarying === "function" ? !!(await level.isTimeVarying()) : false;
      const keyframes = [];
      for (const src of timeVarying ? await levelKeyframeList(level) : []) {
        let db;
        try {
          db = linearToDb(await level.getValueAtTime(tickTime(String(src))));
        } catch {
          /* value unreadable: time only */
        }
        keyframes.push({ sequenceTicks: String(map.toSequence(src)), sourceTicks: String(src), decibels: db });
      }
      return { timeVarying, keyframes, startDecibels: linearToDb(await readParamNumeric(level)), startTicks: String(map.start), endTicks: String(map.end) };
    } catch (err) {
      throw apiError("audio.getVolumeKeyframes", err);
    }
  },

  // Remove Volume > Level keyframes between two sequence times (inclusive).
  // Uses createRemoveKeyframeRangeAction, then removes any keyframe still in
  // the range one by one, and reports what is left.
  "audio.removeVolumeKeyframes": async (params) => {
    const { project, item } = await getItem(params);
    const { volume } = await findVolumeComponents(item);
    const level = volume ? await findParam(volume, "Level") : undefined;
    if (!level) throw apiError("audio.removeVolumeKeyframes", new Error('Could not find a Volume/"Level" component param on this clip.'));
    try {
      const map = await timeMap(item);
      const a = map.toSource(params.startTicks);
      const b = map.toSource(params.endTicks);
      const inRange = async () => (await levelKeyframeList(level)).filter((t) => t >= a && t <= b);
      const before = (await inRange()).length;
      if (before === 0) return { removed: 0, remaining: 0 };
      if (typeof level.createRemoveKeyframeRangeAction === "function") {
        await runTransaction(project, "PPMCP audio remove volume keyframes", (c) => {
          // Created inside lockedAccess (required since Premiere 26.3).
          c.addAction(level.createRemoveKeyframeRangeAction(tickTime(String(a)), tickTime(String(b)), true));
        });
      }
      for (const t of await inRange()) {
        if (typeof level.createRemoveKeyframeAction !== "function") break;
        await runTransaction(project, "PPMCP audio remove volume keyframe", (c) => {
          c.addAction(level.createRemoveKeyframeAction(tickTime(String(t)), true));
        });
      }
      const remaining = (await inRange()).length;
      return { removed: before - remaining, remaining };
    } catch (err) {
      throw apiError("audio.removeVolumeKeyframes", err);
    }
  },

  "audio.getGain": async (params) => {
    const { item } = await getItem(params);
    const { volume } = await findVolumeComponents(item);
    const level = volume ? await findParam(volume, "Level") : undefined;
    if (!level) throw apiError("audio.getGain", new Error('Could not find a Volume/"Level" component param on this clip.'));
    const linear = await readParamNumeric(level);
    const db = linearToDb(linear);
    let muted;
    try {
      if (typeof item.isMuted === "function") muted = await item.isMuted();
      else if (typeof item.getMute === "function") muted = await item.getMute();
    } catch {
      /* */
    }
    return {
      linear,
      decibels: db,
      value: linear,
      via: "getStartValue",
      muted,
      note: "linear 0..1 → dB via 20*log10(lin)+15. 0 dB unity ≈ linear 0.178; +15 dB = linear 1.",
    };
  },

  "audio.addVolumeKeyframe": async (params) => {
    const { project, item } = await getItem(params);
    const { volume } = await findVolumeComponents(item);
    const level = volume ? await findParam(volume, "Level") : undefined;
    if (!level) throw apiError("audio.addVolumeKeyframe", new Error('Could not find a Volume/"Level" component param on this clip.'));
    try {
      const raw = Number(params.decibels);
      const db = Number.isFinite(raw) ? Math.max(-48, Math.min(LEVEL_MAX_DB, raw)) : 0;
      const linear = dbToLinear(db);
      if (typeof level.createSetTimeVaryingAction === "function") {
        try {
          runTransaction(project, "PPMCP audio Level timeVarying=true", (c) => {
            const tv = level.createSetTimeVaryingAction(true);
            if (tv) c.addAction(tv);
          });
        } catch {
          /* */
        }
      }
      const keyframe = await createKeyframeAt(item, level, linear, params.atTicks);
      runTransaction(project, "PPMCP audio_add_volume_keyframe", (c) => {
        // Created inside lockedAccess (required since Premiere 26.3).
        const action = level.createAddKeyframeAction(keyframe);
        c.addAction(action);
      });
      return { set: true, decibels: db, linear };
    } catch (err) {
      throw apiError("audio.addVolumeKeyframe", err);
    }
  },

  "audio.setMute": async (params) => {
    const { project, item } = await getItem(params);
    try {
      await item.setMute(params.muted);
      if (params.muted === false) {
        try {
          const { volume } = await findVolumeComponents(item);
          const muteP = volume ? await findParam(volume, "Mute") : undefined;
          if (muteP) await setParamValue(project, muteP, 0, "PPMCP audio setMute param");
        } catch {
          /* */
        }
      }
      return { muted: params.muted };
    } catch (err) {
      throw apiError("audio.setMute", err);
    }
  },

  "audio.addEffect": async (params) => {
    const { project, item } = await getItem(params);
    try {
      const requested = params.displayName || params.matchName;
      if (!requested) {
        const e = new Error("audio.addEffect requires displayName (or matchName used as display name).");
        e.code = "INVALID_PARAMS";
        throw e;
      }
      // AudioFilterFactory only creates by display name ("Dynamics"), so map
      // a video-style matchName ("AE.ADBE Dynamics") or a case slip onto one.
      const displayName = await resolveAudioFilterName(requested);
      const component = await ppro.AudioFilterFactory.createComponentByDisplayName(displayName, item);
      if (!component) {
        throw new Error(`AudioFilterFactory.createComponentByDisplayName("${displayName}") returned null.`);
      }
      const { chain } = await getComponents(item);
      await runTransaction(project, "PPMCP audio_add_effect", (c) => {
        // Created inside lockedAccess (required since Premiere 26.3).
        const action = chain.createAppendComponentAction(component);
        if (!action) throw new Error("createAppendComponentAction returned null/undefined.");
        c.addAction(action);
      });
      return { added: true, displayName };
    } catch (err) {
      throw apiError("audio.addEffect", err);
    }
  },

  "audio.normalize": async (params) => {
    const { project, item } = await getItem(params);
    const raw = params.targetDb !== undefined && params.targetDb !== null ? Number(params.targetDb) : 0;
    const targetDb = Number.isFinite(raw) ? Math.max(-48, Math.min(LEVEL_MAX_DB, raw)) : 0;
    const result = await applyLevelFromDb(project, item, targetDb);
    return {
      approximated: true,
      targetDb,
      linear: result.linear,
      readLinear: result.readLinear,
      readDb: result.readDb,
      note: "0 dB unity ≈ linear 0.178. Not LUFS normalize.",
    };
  },
};
