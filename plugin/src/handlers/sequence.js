const {
  ppro,
  apiError,
  getActiveProject,
  getSequence,
  sequenceIdOf,
  getTrackCount,
  getEditor,
  runTransaction,
  asFolderItem,
  getBinChildren,
} = require("../ppro.js");

async function sequenceSummary(sequence) {
  return {
    sequenceId: sequenceIdOf(sequence),
    name: sequence.name,
    videoTrackCount: await getTrackCount(sequence, "video"),
    audioTrackCount: await getTrackCount(sequence, "audio"),
  };
}

module.exports = {
  "sequence.create": async ({ name, presetPath }) => {
    const project = await getActiveProject();
    try {
      // Confirmed live (docs/PLAN.md §3): project.createSequence(name)
      // works with no preset — Premiere applies its own default. presetPath
      // is passed through when given, for callers that want a specific
      // preset's frame rate/resolution.
      const sequence = presetPath ? await project.createSequence(name, presetPath) : await project.createSequence(name);
      return sequenceSummary(sequence);
    } catch (err) {
      throw apiError("sequence.create", err);
    }
  },

  "sequence.getActive": async () => {
    const project = await getActiveProject();
    const sequence = await getSequence(project, undefined);
    return sequenceSummary(sequence);
  },

  "sequence.list": async () => {
    const project = await getActiveProject();
    const sequences = await project.getSequences();
    return Promise.all(sequences.map(sequenceSummary));
  },

  "sequence.setActive": async ({ sequenceId }) => {
    const project = await getActiveProject();
    const sequence = await getSequence(project, sequenceId);
    try {
      await project.setActiveSequence(sequence);
      return { active: true };
    } catch (err) {
      throw apiError("sequence.setActive", err);
    }
  },

  "sequence.getSettings": async ({ sequenceId }) => {
    const project = await getActiveProject();
    const sequence = await getSequence(project, sequenceId);
    try {
      const raw = await sequence.getSettings();
      // Plain JSON for MCP (class instances serialize to {})
      const out = {};
      if (raw && typeof raw === "object") {
        for (const k of Object.keys(raw)) {
          try {
            const v = raw[k];
            if (v === null || v === undefined) out[k] = v;
            else if (typeof v === "object" && v.ticks !== undefined) out[k] = String(v.ticks);
            else if (typeof v === "object" && typeof v.then === "function") out[k] = await v;
            else if (typeof v !== "function" && typeof v !== "object") out[k] = v;
            else if (typeof v === "object") {
              try {
                out[k] = JSON.parse(JSON.stringify(v));
              } catch {
                out[k] = String(v);
              }
            }
          } catch {
            /* skip */
          }
        }
      }
      try {
        if (typeof sequence.getTimebase === "function") {
          out.timebaseTicksPerFrame = String(await sequence.getTimebase());
        }
      } catch {
        /* ignore */
      }
      try {
        if (typeof sequence.getFrameSize === "function") {
          const fs = await sequence.getFrameSize();
          out.frameSize = fs
            ? { width: fs.width ?? fs.Width, height: fs.height ?? fs.Height }
            : undefined;
        }
      } catch {
        /* ignore */
      }
      return out;
    } catch (err) {
      throw apiError("sequence.getSettings", err);
    }
  },

  "sequence.getTimebase": async ({ sequenceId }) => {
    const project = await getActiveProject();
    const sequence = await getSequence(project, sequenceId);
    try {
      let ticksPerFrame = null;
      if (typeof sequence.getTimebase === "function") {
        ticksPerFrame = String(await sequence.getTimebase());
      }
      const TICKS_PER_SECOND = 254016000000;
      const tpf = ticksPerFrame ? Number(ticksPerFrame) : TICKS_PER_SECOND / 24;
      return {
        ticksPerFrame: ticksPerFrame || String(Math.round(TICKS_PER_SECOND / 24)),
        fps: Math.round((TICKS_PER_SECOND / tpf) * 1000) / 1000,
        ticksPerSecond: String(TICKS_PER_SECOND),
      };
    } catch (err) {
      throw apiError("sequence.getTimebase", err);
    }
  },

  "sequence.setInOut": async ({ sequenceId, inTicks, outTicks }) => {
    // Fixed 2026-07-11: the Action factories for sequence in/out points live
    // on the *Sequence object itself* — `sequence.createSetInPointAction(t)` /
    // `createSetOutPointAction(t)` — introduced in Premiere 25.6 (confirmed
    // against Adobe's official ppro_reference for the Sequence class). The
    // previous version looked for them on SequenceEditor, where they don't
    // exist, which is why it kept reporting "no candidate method found."
    //
    // Because `clip_append`/`clip_insert` (which drive the 25.6-era
    // createInsertProjectItemAction) work on this build, the host is >= 25.6,
    // so these factories should be present. Still feature-detected: we prefer
    // the Sequence host, fall back to a SequenceEditor host, then to a direct
    // setInPoint/setOutPoint instance method, so nothing crashes on a build
    // that happens to differ.
    const project = await getActiveProject();
    const sequence = await getSequence(project, sequenceId);
    if (inTicks === undefined && outTicks === undefined) {
      const e = new Error("Provide inTicks and/or outTicks (as tick strings).");
      e.code = "INVALID_PARAMS";
      throw e;
    }
    let editor = null;
    try {
      editor = await getEditor(sequence);
    } catch {
      editor = null;
    }
    const errors = [];

    // Which host actually carries the action factory for this point kind?
    function resolveFactory(kind) {
      const method = kind === "in" ? "createSetInPointAction" : "createSetOutPointAction";
      if (typeof sequence[method] === "function") return { host: sequence, method, label: `sequence.${method}` };
      if (editor && typeof editor[method] === "function") return { host: editor, method, label: `editor.${method}` };
      return null;
    }

    const wanted = [];
    if (inTicks !== undefined) wanted.push({ kind: "in", ticks: inTicks });
    if (outTicks !== undefined) wanted.push({ kind: "out", ticks: outTicks });
    const resolved = wanted.map((w) => ({ ...w, factory: resolveFactory(w.kind) }));

    // Preferred path: run every requested point in ONE compound transaction so
    // the timeline never passes through an invalid intermediate state (e.g. a
    // new in-point momentarily past the old out-point when moving both).
    if (resolved.every((r) => r.factory)) {
      try {
        await runTransaction(project, "PPMCP sequence_set_in_out", (compoundAction) => {
          for (const r of resolved) {
            const time = ppro.TickTime.createWithTicks(String(r.ticks));
            const action = r.factory.host[r.factory.method](time);
            if (!action) throw new Error(`${r.factory.label} returned null`);
            const ok = compoundAction.addAction(action);
            if (ok === false) throw new Error(`addAction returned false for ${r.factory.label}`);
          }
        });
        return { updated: true, via: resolved.map((r) => r.factory.label).join(" + ") };
      } catch (err) {
        errors.push(`action-factory: ${err && err.message ? err.message : err}`);
      }
    }

    // Fallback: direct instance methods, if a build exposes them.
    let directOk = 0;
    for (const w of wanted) {
      const directMethod = w.kind === "in" ? "setInPoint" : "setOutPoint";
      if (typeof sequence[directMethod] === "function") {
        try {
          await sequence[directMethod](ppro.TickTime.createWithTicks(String(w.ticks)));
          directOk += 1;
        } catch (err) {
          errors.push(`sequence.${directMethod}: ${err && err.message ? err.message : err}`);
        }
      }
    }
    if (directOk === wanted.length) return { updated: true, via: "direct setInPoint/setOutPoint" };

    throw apiError(
      "sequence.setInOut",
      new Error(
        `${errors.join(" ;; ") || "no candidate method found"}. Requires Premiere 25.6+ (Sequence.createSetInPointAction/createSetOutPointAction).`,
      ),
    );
  },

  // Reframe (#16): clone a sequence and give the clone a new frame size.
  // Official UXP API (25.6+): Sequence.createCloneAction(),
  // SequenceSettings.getVideoFrameRect()/setVideoFrameRect(RectF) and
  // Sequence.createSetSettingsAction(settings). The source is only read.
  // A clone whose resize didn't take is returned with resized: false (not
  // thrown) so the caller can name it; nothing is deleted.
  "sequence.cloneReframe": async ({ sequenceId, width, height, name, suffix }) => {
    const project = await getActiveProject();
    const source = await getSequence(project, sequenceId);
    const w = Number(width);
    const h = Number(height);
    if (!(w >= 16 && h >= 16 && w <= 16384 && h <= 16384)) {
      const e = new Error(`Frame size ${width}x${height} is out of range.`);
      e.code = "INVALID_PARAMS";
      throw e;
    }
    if (typeof source.createCloneAction !== "function") {
      const e = new Error("Sequence.createCloneAction is not available in this Premiere build (needs 25.6+).");
      e.code = "UNSUPPORTED_SEQUENCE_CREATE";
      throw e;
    }
    const sourceId = sequenceIdOf(source);
    const before = new Set((await project.getSequences()).map(sequenceIdOf));
    try {
      await runTransaction(project, "PPMCP reframe clone", (c) => {
        const action = source.createCloneAction();
        if (!action) throw new Error("createCloneAction returned null");
        c.addAction(action);
      });
    } catch (err) {
      const e = apiError("sequence.cloneReframe clone", err);
      e.code = "UNSUPPORTED_SEQUENCE_CREATE";
      throw e;
    }
    const fresh = (await project.getSequences()).filter((s) => !before.has(sequenceIdOf(s)));
    const clone = fresh.find((s) => s.name && source.name && String(s.name).startsWith(String(source.name))) || fresh[0];
    if (!clone || sequenceIdOf(clone) === sourceId) {
      const e = new Error("The clone action ran but no new sequence appeared in the project.");
      e.code = "UNSUPPORTED_SEQUENCE_CREATE";
      throw e;
    }
    const out = { sequenceId: sequenceIdOf(clone), name: clone.name, sourceSequenceId: sourceId, resized: false };
    if (!name && suffix && source.name) name = `${String(source.name)}${String(suffix)}`.slice(0, 200);
    if (name) {
      try {
        const pi = await clone.getProjectItem();
        if (pi && typeof pi.createSetNameAction === "function") {
          await runTransaction(project, "PPMCP reframe rename", (c) => {
            const action = pi.createSetNameAction(String(name));
            if (action) c.addAction(action);
          });
          out.name = String(name);
        }
      } catch (err) {
        out.renameError = err && err.message ? err.message : String(err);
      }
    }
    try {
      const settings = await clone.getSettings();
      let rect = await settings.getVideoFrameRect();
      if (!rect && ppro.RectF) rect = new ppro.RectF();
      rect.width = w;
      rect.height = h;
      await settings.setVideoFrameRect(rect);
      // Keep preview files the same shape as the frame (best effort).
      try {
        const prev = await settings.getPreviewFrameRect();
        if (prev) {
          prev.width = w;
          prev.height = h;
          await settings.setPreviewFrameRect(prev);
        }
      } catch {
        /* optional */
      }
      await runTransaction(project, "PPMCP reframe frame size", (c) => {
        const action = clone.createSetSettingsAction(settings);
        if (!action) throw new Error("createSetSettingsAction returned null");
        c.addAction(action);
      });
    } catch (err) {
      out.resizeError = err && err.message ? err.message : String(err);
    }
    try {
      const fs = await clone.getFrameSize();
      out.frameSize = fs ? { width: Number(fs.width), height: Number(fs.height) } : undefined;
      out.resized = !!fs && Math.round(Number(fs.width)) === Math.round(w) && Math.round(Number(fs.height)) === Math.round(h);
    } catch (err) {
      out.resizeError = out.resizeError || (err && err.message ? err.message : String(err));
    }
    return out;
  },

  "sequence.delete": async ({ sequenceId }) => {
    const project = await getActiveProject();
    const sequence = await getSequence(project, sequenceId);
    try {
      await project.deleteSequence(sequence);
      return { deleted: true };
    } catch (err) {
      throw apiError("sequence.delete", err);
    }
  },

  "sequence.close": async ({ sequenceId }) => {
    const project = await getActiveProject();
    const sequence = await getSequence(project, sequenceId);
    try {
      if (typeof project.closeSequence !== "function") {
        throw new Error("project.closeSequence is not available in this Premiere build.");
      }
      const ok = await project.closeSequence(sequence);
      return { closed: !!ok };
    } catch (err) {
      throw apiError("sequence.close", err);
    }
  },

  "sequence.createFromMedia": async ({ name, projectItemIds, targetBinPath }) => {
    const project = await getActiveProject();
    try {
      if (typeof project.createSequenceFromMedia !== "function") {
        throw new Error("project.createSequenceFromMedia is not available.");
      }
      const { findProjectItemById } = require("../ppro.js");
      const clips = [];
      for (const id of projectItemIds || []) {
        const item = await findProjectItemById(project, id);
        let cast = item;
        if (ppro.ClipProjectItem && typeof ppro.ClipProjectItem.cast === "function") {
          try {
            cast = ppro.ClipProjectItem.cast(item);
            // Skip sequences / non-media that cast but aren't timeline-able.
            if (typeof cast.isSequence === "function" && (await cast.isSequence())) continue;
            if (typeof cast.getMediaFilePath === "function") {
              const path = await cast.getMediaFilePath().catch(() => "");
              if (!path) continue;
            }
          } catch {
            continue;
          }
        }
        clips.push(cast);
      }
      if (!clips.length) {
        const e = new Error("No usable media ClipProjectItems among the given projectItemIds (sequences/empty items skipped).");
        e.code = "INVALID_PARAMS";
        throw e;
      }
      let targetBin;
      if (targetBinPath && targetBinPath.length) {
        let current = await project.getRootItem();
        for (const segment of targetBinPath) {
          const children = await getBinChildren(current);
          const next = asFolderItem(children.find((c) => c.name === segment));
          if (!next) {
            const e = new Error(`Bin path segment "${segment}" not found.`);
            e.code = "NOT_FOUND";
            throw e;
          }
          current = next;
        }
        targetBin = current;
      } else if (typeof project.getInsertionBin === "function") {
        targetBin = await project.getInsertionBin();
      } else {
        targetBin = await project.getRootItem();
      }
      // Some builds reject FolderItem vs ProjectItem cast mismatches — try root as-is.
      let sequence;
      try {
        sequence = await project.createSequenceFromMedia(name, clips, targetBin);
      } catch (err1) {
        // Retry without target bin if the 3-arg form rejects the bin type.
        try {
          sequence = await project.createSequenceFromMedia(name, clips);
        } catch {
          throw err1;
        }
      }
      if (!sequence) {
        // Retry once with only the first clip (large multi-item lists can null-out)
        if (clips.length > 1) {
          try {
            sequence = await project.createSequenceFromMedia(name, [clips[0]]);
          } catch {
            /* fall through */
          }
        }
      }
      if (!sequence) {
        const e = new Error(
          "createSequenceFromMedia returned null. Try fewer clips or sequence.create + clip.overwrite.",
        );
        e.code = "PREMIERE_API_ERROR";
        throw e;
      }
      return sequenceSummary(sequence);
    } catch (err) {
      throw apiError("sequence.createFromMedia", err);
    }
  },

  "sequence.getTimebase": async ({ sequenceId }) => {
    const project = await getActiveProject();
    const sequence = await getSequence(project, sequenceId);
    try {
      const settings = typeof sequence.getSettings === "function" ? await sequence.getSettings() : null;
      let endTicks;
      try {
        // Some builds expose getEnd / getPlayerPosition range helpers.
        if (typeof sequence.getEnd === "function") {
          endTicks = String((await sequence.getEnd()).ticks);
        } else if (sequence.end) {
          endTicks = String(sequence.end.ticks ?? sequence.end);
        }
      } catch {
        endTicks = undefined;
      }
      return { settings, endTicks, name: sequence.name, sequenceId: sequenceIdOf(sequence) };
    } catch (err) {
      throw apiError("sequence.getTimebase", err);
    }
  },
};
