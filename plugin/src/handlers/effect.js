// Effect enumeration is confirmed live (docs/PLAN.md §3 live probe: 105
// video filters, 54 audio filters enumerated via VideoFilterFactory/
// AudioFilterFactory). Applying/removing/parameterizing an effect uses the
// component-chain factory methods named in the type declarations
// (createInsertComponentAction/createAppendComponentAction/
// createRemoveComponentAction) — not individually exercised live yet.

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
  findParamByLabel,
  runTransaction,
  tickTime,
  createKeyframeAt,
  readParamValue,
  coerceToParamType,
  adjustParamValue,
} = require("../ppro.js");

function coerceParamValue(value) {
  if (value && typeof value === "object" && "x" in value && "y" in value && ppro.PointF) {
    return new ppro.PointF(value.x, value.y);
  }
  if (value && typeof value === "object" && "r" in value && "g" in value && "b" in value && ppro.Color) {
    return new ppro.Color(value.r, value.g, value.b, value.a === undefined ? 255 : value.a);
  }
  return value;
}

// Values of the Opacity component's "Blend Mode" param (issue #6). Measured
// live on Premiere 26.5.1 by rendering each value over a known overlay and
// matching the result against the blend formulas: the list is alphabetical,
// with Subtract and Divide (added later) at the end. 27 is accepted by the
// param but is not a mode in the dropdown, so it is left out.
const BLEND_MODES = {
  color: 0,
  color_burn: 1,
  color_dodge: 2,
  darken: 3,
  darker_color: 4,
  difference: 5,
  dissolve: 6,
  exclusion: 7,
  hard_light: 8,
  hard_mix: 9,
  hue: 10,
  lighten: 11,
  lighter_color: 12,
  linear_burn: 13,
  linear_dodge: 14,
  linear_light: 15,
  luminosity: 16,
  multiply: 17,
  normal: 18,
  overlay: 19,
  pin_light: 20,
  saturation: 21,
  screen: 22,
  soft_light: 23,
  vivid_light: 24,
  subtract: 25,
  divide: 26,
};
const BLEND_MODE_NAMES = Object.fromEntries(Object.entries(BLEND_MODES).map(([k, v]) => [v, k]));

async function getItem({ sequenceId, trackType, trackIndex, clipIndex }) {
  const project = await getActiveProject();
  const sequence = await getSequence(project, sequenceId);
  const track = await getTrack(sequence, trackType, trackIndex);
  const items = await getTrackItems(track);
  const item = items[clipIndex];
  if (!item) {
    const e = new Error(`No clip at index ${clipIndex} on ${trackType} track ${trackIndex}.`);
    e.code = "NOT_FOUND";
    throw e;
  }
  return { project, item };
}

/** The type a tool-supplied value most naturally represents. */
function naturalValueType(raw) {
  if (typeof raw === "number") return "number";
  if (typeof raw === "boolean") return "boolean";
  if (raw && typeof raw === "object") return "x" in raw ? "point" : "r" in raw ? "color" : "object";
  if (typeof raw === "string") {
    if (raw.trim() !== "" && Number.isFinite(Number(raw))) return "number";
    if (raw === "true" || raw === "false") return "boolean";
  }
  return "string";
}

/** Build a VideoFilterComponent from a matchName or display name. */
async function resolveVideoFilterComponent(name) {
  if (!name) {
    const e = new Error("effect.add requires matchName (or display name).");
    e.code = "INVALID_PARAMS";
    throw e;
  }
  // Prefer exact matchName first.
  try {
    const direct = await ppro.VideoFilterFactory.createComponent(name);
    if (direct) return direct;
  } catch {
    /* fall through to display-name lookup */
  }
  const [matchNames, displayNames] = await Promise.all([
    ppro.VideoFilterFactory.getMatchNames(),
    ppro.VideoFilterFactory.getDisplayNames(),
  ]);
  const lower = name.toLowerCase();
  let idx = displayNames.findIndex((d) => d === name);
  if (idx < 0) idx = displayNames.findIndex((d) => d && d.toLowerCase() === lower);
  if (idx < 0) idx = displayNames.findIndex((d) => d && d.toLowerCase().includes(lower));
  if (idx < 0) idx = matchNames.findIndex((m) => m === name || (m && m.toLowerCase() === lower));
  if (idx < 0) {
    const e = new Error(
      `No video filter matching "${name}". Use effect_list_available to see matchName/displayName pairs.`,
    );
    e.code = "NOT_FOUND";
    throw e;
  }
  const component = await ppro.VideoFilterFactory.createComponent(matchNames[idx]);
  if (!component) {
    throw new Error(`VideoFilterFactory.createComponent("${matchNames[idx]}") returned null.`);
  }
  return component;
}

module.exports = {
  "effect.listAvailable": async ({ query, kind } = {}) => {
    try {
      // `kind` narrows the enumeration to just the video (or audio) side of
      // Premiere's Effects panel. When asking for video-only we can skip the
      // audio factory calls entirely (and vice-versa) — cheaper, and it's the
      // common case ("list the video effects I can drop on this clip").
      const wantVideo = kind !== "audio";
      const wantAudio = kind !== "video";
      const [videoMatch, videoDisplay, audioMatch, audioDisplay] = await Promise.all([
        wantVideo ? ppro.VideoFilterFactory.getMatchNames() : Promise.resolve([]),
        wantVideo ? ppro.VideoFilterFactory.getDisplayNames() : Promise.resolve([]),
        wantAudio && ppro.AudioFilterFactory.getMatchNames ? ppro.AudioFilterFactory.getMatchNames() : Promise.resolve([]),
        wantAudio ? ppro.AudioFilterFactory.getDisplayNames() : Promise.resolve([]),
      ]);
      let all = [
        ...videoMatch.map((matchName, i) => ({ matchName, displayName: videoDisplay[i], kind: "video" })),
        ...audioMatch.map((matchName, i) => ({ matchName, displayName: audioDisplay[i], kind: "audio" })),
      ];
      if (all.length === 0 && audioDisplay.length) {
        // audio matchNames enumeration unconfirmed — fall back to display-name-only entries.
        all = audioDisplay.map((displayName) => ({ matchName: undefined, displayName, kind: "audio" }));
      }
      if (query) {
        const q = query.toLowerCase();
        all = all.filter((e) => e.displayName && e.displayName.toLowerCase().includes(q));
      }
      return all;
    } catch (err) {
      throw apiError("effect.listAvailable", err);
    }
  },

  "effect.listApplied": async (params) => {
    const { item } = await getItem(params);
    const { components } = await getComponents(item);
    const result = [];
    for (let i = 0; i < components.length; i++) {
      const comp = components[i];
      const displayName = await getComponentDisplayName(comp);
      const params_ = await getComponentParams(comp);
      const seen = new Map();
      const entries = [];
      for (let pi = 0; pi < params_.length; pi++) {
        const p = params_[pi];
        // Current value + keyframed flag, best effort (issue #2): lets a
        // caller make relative changes without overwriting existing work.
        const { value, valueType, keyframed } = await readParamValue(p);
        const name = p.displayName;
        seen.set(name, (seen.get(name) || 0) + 1);
        entries.push({ paramIndex: pi, displayName: name, value, valueType, keyframed });
      }
      // Lumetri repeats names across tabs (Saturation, Sharpen…): flag them
      // so callers use paramIndex instead of an ambiguous paramName.
      for (const e of entries) if (seen.get(e.displayName) > 1) e.duplicateName = true;
      result.push({ effectIndex: i, displayName, params: entries });
    }
    return result;
  },

  "effect.add": async (params) => {
    const { project, item } = await getItem(params);
    try {
      // Confirmed (UXP docs): createAppendComponentAction takes a Component,
      // not a matchName string — "Illegal Parameter type" was the live
      // symptom of passing the string. Create via VideoFilterFactory first.
      // Callers may pass either a real matchName ("AE.ADBE Lumetri") or a
      // display name ("Gaussian Blur") — resolve the latter by looking up
      // the live enumeration.
      const component = await resolveVideoFilterComponent(params.matchName);
      const { chain } = await getComponents(item);
      runTransaction(project, "PPMCP effect_add", (c) => {
        const action = chain.createAppendComponentAction(component);
        if (!action) throw new Error("createAppendComponentAction returned null/undefined.");
        c.addAction(action);
      });
      return { added: true, matchName: params.matchName };
    } catch (err) {
      throw apiError("effect.add", err);
    }
  },

  "effect.remove": async (params) => {
    const { project, item } = await getItem(params);
    try {
      const { chain, components } = await getComponents(item);
      const comp = components[params.effectIndex];
      if (!comp) {
        const e = new Error(`No effect at index ${params.effectIndex}.`);
        e.code = "NOT_FOUND";
        throw e;
      }
      runTransaction(project, "PPMCP effect_remove", (c) => {
        // Created inside lockedAccess (required since Premiere 26.3).
        const action = chain.createRemoveComponentAction(comp);
        c.addAction(action);
      });
      return { removed: true };
    } catch (err) {
      throw apiError("effect.remove", err);
    }
  },

  // Relative change (issue #4): add `delta` to a numeric param's current
  // value, clamped to optional min/max. With paramName the first numeric
  // param of that name is used; pass paramIndex for a specific duplicate.
  "effect.adjustParam": async (params) => {
    const { project, item } = await getItem(params);
    const { components } = await getComponents(item);
    const comp = components[params.effectIndex];
    if (!comp) {
      const e = new Error(`No effect at index ${params.effectIndex}.`);
      e.code = "NOT_FOUND";
      throw e;
    }
    const delta = Number(params.delta);
    if (!Number.isFinite(delta)) {
      const e = new Error("effect.adjustParam needs a numeric delta.");
      e.code = "INVALID_PARAMS";
      throw e;
    }
    const compParams = await getComponentParams(comp);
    let index = -1;
    if (params.paramIndex !== undefined && params.paramIndex !== null) {
      index = compParams[params.paramIndex] ? params.paramIndex : -1;
    } else if (params.paramName !== undefined && params.paramName !== null) {
      for (let i = 0; i < compParams.length && index < 0; i++) {
        if (compParams[i].displayName !== params.paramName) continue;
        if ((await readParamValue(compParams[i])).valueType === "number") index = i;
      }
    } else {
      const e = new Error("effect.adjustParam requires paramIndex or paramName (see effect_list_applied).");
      e.code = "INVALID_PARAMS";
      throw e;
    }
    if (index < 0) {
      const e = new Error(
        `No numeric parameter "${params.paramIndex ?? params.paramName}" on effect at index ${params.effectIndex}. See effect_list_applied.`,
      );
      e.code = "NOT_FOUND";
      throw e;
    }
    const param = compParams[index];
    try {
      const r = await adjustParamValue(project, param, delta, {
        min: params.min,
        max: params.max,
        label: `PPMCP effect_adjust_param ${param.displayName}`,
      });
      return { paramName: param.displayName, paramIndex: index, delta, ...r };
    } catch (err) {
      throw apiError("effect.adjustParam", err);
    }
  },

  "effect.setParam": async (params) => {
    const { project, item } = await getItem(params);
    const { components } = await getComponents(item);
    const comp = components[params.effectIndex];
    if (!comp) {
      const e = new Error(`No effect at index ${params.effectIndex}.`);
      e.code = "NOT_FOUND";
      throw e;
    }
    const compParams = await getComponentParams(comp);
    const hasIndex = params.paramIndex !== undefined && params.paramIndex !== null;
    const hasName = params.paramName !== undefined && params.paramName !== null;
    if (!hasIndex && !hasName) {
      const e = new Error("effect.setParam requires paramIndex or paramName (see effect_list_applied).");
      e.code = "INVALID_PARAMS";
      throw e;
    }
    // Candidate params, in order. Lumetri repeats display names across its
    // tabs (Basic/Creative "Saturation", "Sharpen"…) and some same-named
    // entries are not writable with a plain value, so try every exact match
    // in order and keep the first that accepts the write (issue #2).
    let candidates = [];
    if (hasIndex) {
      const p = compParams[params.paramIndex];
      if (p) candidates = [{ param: p, index: params.paramIndex }];
    } else {
      candidates = compParams
        .map((p, index) => ({ param: p, index }))
        .filter(({ param }) => param.displayName === params.paramName);
      if (!candidates.length) {
        const lower = String(params.paramName).toLowerCase();
        candidates = compParams
          .map((p, index) => ({ param: p, index }))
          .filter(({ param }) => typeof param.displayName === "string" && param.displayName.toLowerCase() === lower);
      }
      if (!candidates.length && String(params.paramName).toLowerCase() === "content") {
        // pymiere: Simple Text props = [?, Position, Justification, Size, Opacity, Content]
        // On this build Content often has blank/space displayName at first or last index.
        const blank = compParams.findIndex((p) => !p.displayName || !String(p.displayName).trim());
        const index = blank >= 0 ? blank : 0;
        if (compParams[index]) candidates = [{ param: compParams[index], index, label: "Content(blank)" }];
      }
    }
    if (!candidates.length) {
      const e = new Error(
        `No parameter "${hasIndex ? params.paramIndex : params.paramName}" on effect at index ${params.effectIndex}. Available: ${compParams
          .map((p, i) => `${i}:${JSON.stringify(p.displayName)}`)
          .join(", ")}`,
      );
      e.code = "NOT_FOUND";
      throw e;
    }

    // Read every candidate's current value/type once, then try the ones
    // whose type matches the supplied value first (e.g. a numeric "120"
    // prefers a number-typed "Saturation" over a same-named text/opaque one).
    for (const cand of candidates) cand.current = await readParamValue(cand.param);
    const natural = naturalValueType(params.value);
    candidates.sort((x, y) => Number(y.current.valueType === natural) - Number(x.current.valueType === natural));

    const failures = [];
    for (const cand of candidates) {
      const { param, index, current } = cand;
      let value;
      try {
        value = coerceParamValue(coerceToParamType(current.valueType, params.value));
      } catch (err) {
        failures.push(`#${index} (valueType=${current.valueType}): ${err.message}`);
        continue;
      }
      try {
        // Dry-run the type check first: createKeyframe() is not an action and
        // doesn't mutate anything, so a wrong-typed duplicate fails here
        // before setParamValue touches its time-varying state.
        param.createKeyframe(value);
      } catch (err) {
        failures.push(`#${index} (valueType=${current.valueType}): ${err && err.message ? err.message : err}`);
        continue;
      }
      try {
        if (params.atTicks !== undefined) {
          const keyframe = await createKeyframeAt(item, param, value, params.atTicks);
          await runTransaction(project, "PPMCP effect_set_param (keyframe)", (c) => {
            // Created inside lockedAccess (required since Premiere 26.3).
            // A keyframe on a param that isn't time-varying just overwrites
            // its static value, so switch time-varying on first.
            if (!current.keyframed && typeof param.createSetTimeVaryingAction === "function") {
              c.addAction(param.createSetTimeVaryingAction(true));
            }
            c.addAction(param.createAddKeyframeAction(keyframe));
          });
        } else {
          await setParamValue(project, param, value, "PPMCP effect_set_param");
        }
        return {
          set: true,
          paramName: cand.label || param.displayName || `index:${index}`,
          paramIndex: index,
          previousValue: current.value,
          value: typeof value === "object" ? params.value : value,
          triedCandidates: failures.length ? failures : undefined,
        };
      } catch (err) {
        failures.push(`#${index} (valueType=${current.valueType}): ${err && err.message ? err.message : err}`);
      }
    }
    const e = new Error(
      `effect.setParam: could not set "${hasIndex ? `index ${params.paramIndex}` : params.paramName}" on effect ${params.effectIndex}. ` +
        `Tried ${failures.length} candidate(s): ${failures.join(" ;; ")}. ` +
        `Use effect_list_applied to see each param's paramIndex, valueType and current value.`,
    );
    e.code = "PREMIERE_API_ERROR";
    throw e;
  },

  /** Probe: try writing a string to every param on an effect (for Simple Text Content discovery). */
  "effect.probeStringParams": async (params) => {
    const { project, item } = await getItem(params);
    const { components } = await getComponents(item);
    const comp = components[params.effectIndex];
    if (!comp) {
      const e = new Error(`No effect at index ${params.effectIndex}.`);
      e.code = "NOT_FOUND";
      throw e;
    }
    const text = String(params.text || "PPMCP");
    const compParams = await getComponentParams(comp);
    const results = [];
    for (let i = 0; i < compParams.length; i++) {
      const p = compParams[i];
      const name = p.displayName;
      const shapes = [text, JSON.stringify({ textEditValue: text }), JSON.stringify({ textEditValue: text, fontTextRunLength: [text.length] })];
      let ok = false;
      let via = null;
      let err = null;
      for (const shape of shapes) {
        try {
          await setParamValue(project, p, shape, `PPMCP probeString ${i}`);
          ok = true;
          via = typeof shape === "string" && shape.startsWith("{") ? "json" : "string";
          break;
        } catch (e) {
          err = e && e.message ? e.message : String(e);
        }
      }
      // also try number 0 / getStartValue type hints
      let startType = null;
      try {
        if (typeof p.getStartValue === "function") {
          const sv = await p.getStartValue();
          startType = sv && sv.value !== undefined ? typeof sv.value : typeof sv;
        }
      } catch (e) {
        startType = `err:${e.message}`;
      }
      results.push({ paramIndex: i, displayName: name, ok, via, err, startType });
    }
    return results;
  },

  "effect.getParam": async (params) => {
    const { item } = await getItem(params);
    const { components } = await getComponents(item);
    const comp = components[params.effectIndex];
    if (!comp) {
      const e = new Error(`No effect at index ${params.effectIndex}.`);
      e.code = "NOT_FOUND";
      throw e;
    }
    const compParams = await getComponentParams(comp);
    const param = compParams.find((p) => p.displayName === params.paramName);
    if (!param) {
      const e = new Error(`No parameter "${params.paramName}" on effect at index ${params.effectIndex}.`);
      e.code = "NOT_FOUND";
      throw e;
    }
    try {
      let value;
      if (typeof param.getValue === "function") value = await param.getValue();
      else if (typeof param.getStartValue === "function") value = await param.getStartValue();
      return { paramName: params.paramName, effectIndex: params.effectIndex, value };
    } catch (err) {
      throw apiError("effect.getParam", err);
    }
  },

  // Blend mode on the built-in Opacity component (issue #6).
  "effect.setBlendMode": async (params) => {
    const { project, item } = await getItem(params);
    const value = BLEND_MODES[params.mode];
    if (value === undefined) {
      const e = new Error(`Unknown blend mode "${params.mode}". Use one of: ${Object.keys(BLEND_MODES).join(", ")}.`);
      e.code = "INVALID_PARAMS";
      throw e;
    }
    const opacity = params.opacity;
    if (opacity !== undefined && opacity !== null && !(Number(opacity) >= 0 && Number(opacity) <= 100)) {
      const e = new Error("opacity must be 0–100.");
      e.code = "INVALID_PARAMS";
      throw e;
    }
    const { components } = await getComponents(item);
    let opacityComp;
    for (const comp of components) {
      if ((await getComponentDisplayName(comp)) === "Opacity") {
        opacityComp = comp;
        break;
      }
    }
    if (!opacityComp) {
      const e = new Error("This clip has no Opacity component (blend modes apply to video clips).");
      e.code = "NOT_FOUND";
      throw e;
    }
    const compParams = await getComponentParams(opacityComp);
    // Opacity lists two "Blend Mode" params; the first is the one the
    // Effect Controls dropdown drives (live 26.5.1, default 18 = Normal).
    const modeParam = compParams.find((p) => p.displayName === "Blend Mode");
    const opacityParam = compParams.find((p) => p.displayName === "Opacity");
    if (!modeParam) {
      const e = new Error('No "Blend Mode" param on the Opacity component.');
      e.code = "NOT_FOUND";
      throw e;
    }
    const before = (await readParamValue(modeParam)).value;
    await setParamValue(project, modeParam, value, "PPMCP clip_set_blend_mode");
    if (opacity !== undefined && opacity !== null && opacityParam) {
      await setParamValue(project, opacityParam, Number(opacity), "PPMCP clip_set_blend_mode opacity");
    }
    const after = await readParamValue(modeParam);
    if (after.value !== value) {
      throw apiError("effect.setBlendMode", new Error(`Blend Mode reads back ${after.value}, expected ${value}.`));
    }
    return {
      mode: params.mode,
      value,
      previous: BLEND_MODE_NAMES[before] ?? before,
      opacity: opacityParam ? (await readParamValue(opacityParam)).value : undefined,
    };
  },

  "effect.setOpacity": async (params) => {
    const { project, item } = await getItem(params);
    // Opacity lives on the built-in "Opacity" component (live-listed).
    const param =
      (await findParamByLabel(item, "Opacity", { retries: 1 })) ||
      (await findParamByLabel(item, "opacity", { retries: 0 }));
    if (!param) {
      const e = new Error('Could not find an "Opacity" parameter on this clip.');
      e.code = "NOT_FOUND";
      throw e;
    }
    // Premiere often uses 0–100. Optional atTicks → keyframe (blink / fade).
    if (params.atTicks !== undefined && params.atTicks !== null && String(params.atTicks) !== "") {
      try {
        const { tickTime, runTransaction } = require("../ppro.js");
        try {
          if (typeof param.createSetTimeVaryingAction === "function") {
            runTransaction(project, "PPMCP opacity timeVarying", (c) => {
              const tv = param.createSetTimeVaryingAction(true);
              if (tv) c.addAction(tv);
            });
          }
        } catch {
          /* optional */
        }
        const keyframe = await createKeyframeAt(item, param, params.opacity, params.atTicks);
        runTransaction(project, "PPMCP effect_set_opacity keyframe", (c) => {
          // Created inside lockedAccess (required since Premiere 26.3).
          const action = param.createAddKeyframeAction(keyframe);
          c.addAction(action);
        });
        return { opacity: params.opacity, atTicks: String(params.atTicks), keyframed: true };
      } catch (err) {
        throw apiError("effect.setOpacity(keyframe)", err);
      }
    }
    await setParamValue(project, param, params.opacity, "PPMCP effect_set_opacity");
    return { opacity: params.opacity, keyframed: false };
  },

  "effect.setTransform": async (params) => {
    const { project, item } = await getItem(params);
    const results = {};
    const atTicks =
      params.atTicks !== undefined && params.atTicks !== null && String(params.atTicks) !== ""
        ? String(params.atTicks)
        : null;
    // Prefer Motion component — MOGRTs also expose Graphic Parameters "Position"
    // (text-layer AE space). Writing 960,480 there hides the text off-screen.
    async function motionParam(label) {
      const { components } = await getComponents(item);
      for (const comp of components) {
        const name = await getComponentDisplayName(comp);
        if (name !== "Motion" && name !== "Vector Motion") continue;
        const params_ = await getComponentParams(comp);
        const hit = params_.find((p) => p.displayName === label);
        if (hit) return hit;
      }
      // Fallback: first match (non-MOGRT clips)
      return findParamByLabel(item, label, { retries: 1 });
    }
    async function writeParam(param, value, label) {
      if (!atTicks) {
        await setParamValue(project, param, value, `PPMCP effect_set_transform ${label}`);
        return { keyframed: false };
      }
      try {
        if (typeof param.createSetTimeVaryingAction === "function") {
          runTransaction(project, `PPMCP ${label} timeVarying`, (c) => {
            const tv = param.createSetTimeVaryingAction(true);
            if (tv) c.addAction(tv);
          });
        }
      } catch {
        /* optional */
      }
      const keyframe = await createKeyframeAt(item, param, value, atTicks);
      runTransaction(project, `PPMCP effect_set_transform ${label} kf`, (c) => {
        // Created inside lockedAccess (required since Premiere 26.3).
        const action = param.createAddKeyframeAction(keyframe);
        c.addAction(action);
      });
      return { keyframed: true, atTicks };
    }
    try {
      if (params.x !== undefined || params.y !== undefined) {
        const pos = await motionParam("Position");
        if (!pos) throw Object.assign(new Error('No Motion "Position" param.'), { code: "NOT_FOUND" });
        const x = params.x !== undefined ? params.x : 0.5;
        const y = params.y !== undefined ? params.y : 0.5;
        const wr = await writeParam(pos, new ppro.PointF(x, y), "position");
        results.position = { x, y, via: "Motion", ...wr };
      }
      if (params.scale !== undefined) {
        const scale = await motionParam("Scale");
        if (!scale) throw Object.assign(new Error('No Motion "Scale" param.'), { code: "NOT_FOUND" });
        const wr = await writeParam(scale, params.scale, "scale");
        results.scale = { value: params.scale, ...wr };
      }
      if (params.rotation !== undefined) {
        const rot = await motionParam("Rotation");
        if (!rot) throw Object.assign(new Error('No Motion "Rotation" param.'), { code: "NOT_FOUND" });
        const wr = await writeParam(rot, params.rotation, "rotation");
        results.rotation = { value: params.rotation, ...wr };
      }
      if (params.anchorX !== undefined || params.anchorY !== undefined) {
        const anchor = await motionParam("Anchor Point");
        if (!anchor) throw Object.assign(new Error('No Motion "Anchor Point" param.'), { code: "NOT_FOUND" });
        const wr = await writeParam(
          anchor,
          new ppro.PointF(params.anchorX ?? 0.5, params.anchorY ?? 0.5),
          "anchor",
        );
        results.anchor = { x: params.anchorX ?? 0.5, y: params.anchorY ?? 0.5, ...wr };
      }
      return results;
    } catch (err) {
      throw apiError("effect.setTransform", err);
    }
  },

  // Reframe (#16): the Motion values of one clip, and whether any of them
  // is keyframed, so a reframe never flattens someone's animation.
  "effect.getMotion": async (params) => {
    const { item } = await getItem(params);
    try {
      const { components } = await getComponents(item);
      for (const comp of components) {
        const name = await getComponentDisplayName(comp);
        if (name !== "Motion") continue;
        const out = { hasMotion: true };
        for (const p of await getComponentParams(comp)) {
          const key = { Position: "position", Scale: "scale", "Scale Width": "scaleWidth", "Uniform Scale": "uniformScale", Rotation: "rotation", "Anchor Point": "anchor" }[p.displayName];
          if (key) out[key] = await readParamValue(p);
        }
        return out;
      }
      return { hasMotion: false };
    } catch (err) {
      throw apiError("effect.getMotion", err);
    }
  },

  "effect.reset": async (params) => {
    // Remove every non-intrinsic component (keep Opacity / Motion / Vector Motion / Graphic Parameters).
    const { project, item } = await getItem(params);
    const keep = new Set(["Opacity", "Motion", "Vector Motion", "Graphic Parameters"]);
    try {
      const { chain, components } = await getComponents(item);
      const toRemove = [];
      for (const comp of components) {
        const name = await getComponentDisplayName(comp);
        if (!keep.has(name)) toRemove.push(comp);
      }
      if (!toRemove.length) return { removed: 0 };
      runTransaction(project, "PPMCP effect_reset", (c) => {
        for (const comp of toRemove) c.addAction(chain.createRemoveComponentAction(comp));
      });
      return { removed: toRemove.length };
    } catch (err) {
      throw apiError("effect.reset", err);
    }
  },
};
