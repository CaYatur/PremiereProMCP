# Changelog

All notable changes to PPMCP are documented here. Format loosely follows
[Keep a Changelog](https://keepachangelog.com/); this project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.3.2] — 2026-12-13

### Added

- **Filler, stutter and retake cutting (#12).** `workflow_cut_fillers`
  finds hesitation sounds (um, uh, ıı, eee...), stutters ("the the",
  "th- the") and, on request, retakes (the last take is kept) in Premiere's
  word-level transcript. The dry run returns every range with its reason and
  a `planToken` (`addMarkers` marks them for review); `confirm: true` with
  the token ripple-deletes them from the end backward, clip and linked
  audio/video together. Words match whole, so "uhm" never matches inside
  "human". `includeSilence` also cuts pauses (ffmpeg).
  A range with nothing after it is lifted, so other tracks don't move for it;
  earlier ranges ripple, which also pulls later clips on other tracks
  forward. Planning is refused with `AV_OUT_OF_SYNC` when the media's video
  and audio pieces don't line up.
- **Text-based editing (#13).** `transcript_edit` edits a clip instance
  through its transcript: `remove`, `keep_only` and `reorder` (move a block
  in front of another segment), addressed by segment index, phrase (+
  occurrence) or a from/to range. The dry run returns the resulting text and
  a `planToken`. Reorder copies the block with an overwrite edit, never an
  insert, and checks the layout after every step; other tracks don't move.
- **Speech-aware music ducking (#14).** `workflow_duck_music_under_speech`
  lowers a music track wherever speech is heard (from the transcript, or
  from ffmpeg silence gaps) with smooth ramps, joins close regions so the
  music doesn't pump, and brings each clip back to its own level. Existing
  volume keyframes are left alone (`mode: "skip"`) or replaced.
- **Beat grid and beat-synced editing (#15).** `analyze_beat_grid`
  estimates BPM, beats and downbeats with a confidence value and can mark
  beats or bars. `workflow_snap_cuts_to_beats` moves cuts onto the nearest
  beat with roll edits, so the sequence keeps its length.
  `workflow_beat_montage` lays clips on the beat (`beatsPerClip` as a number
  or a pattern such as `[4,2,2]`). Low tempo confidence (tempo changes, free
  time) is refused unless `bpm` and `offsetSeconds` are given.
- **Vertical and square reframing (#16).** `workflow_reframe_sequence`
  clones a sequence, sets the clone to 9:16, 1:1, 4:5 or an exact size, and
  sets Motion Scale and Position on each video clip so it fills the frame
  around a chosen focus point; several focus points on one clip become
  Position keyframes. The source sequence is never changed. Clips with
  keyframed motion, rotation, a moved anchor point or no media file (titles,
  graphics, nested sequences) are left as they are and listed.
  `workflow_reframe_preview` shows a clip's frame with the crop drawn on it.
  If a Premiere build can't resize the clone, the error names the clone so
  its frame size can be set by hand and the tool run again with
  `targetSequenceId`.
- Plugin: `clip.clone`, `audio.getVolumeKeyframes`,
  `audio.removeVolumeKeyframes`, `sequence.cloneReframe`,
  `effect.getMotion`; `clip.overwrite` takes `strictAudioTrack`.

### Fixed

- Filler, silence and transcript cuts are all or nothing per range, on video
  and audio together. On Premiere 27.0 an edit can be rejected for a while
  ("The script object is no longer valid"): each step is checked on the
  timeline and tried again, and a range that still can't be cut after 5
  minutes is put back as it was before the run stops (if Premiere won't allow
  that either, the message says what to check). Each range takes a few
  transactions (about 5 undo steps). Needs the updated panel.
- `clip_split` near the end of a long clip now takes a few transactions
  instead of dozens.
- Clip indexes now follow timeline order. After a copy or move (for example a
  `transcript_edit` reorder) Premiere returns a track's clips in storage
  order, so `clip_list` and every tool that addresses "the next clip"
  (`clip_roll`, `workflow_snap_cuts_to_beats`) could pick a clip that is not
  the neighbour. Found in live testing: snap-to-beat failed on every cut
  after a reorder.
- `workflow_reframe_sequence` reads Position and Anchor Point when Premiere
  returns them as the text "x,y". Before, every un-keyframed clip showed as
  unverified and the moved-anchor check never ran.

### Changed

- `workflow_duck_audio_under_markers` uses the same ramp planner as the new
  speech ducking.
- `analyze_detect_onsets` and the `edit_run` silence and onset detection
  steps add up to 500 markers by default (`maxMarkers`, up to 2000) instead
  of stopping at 40.
- README shows the total release download count (badge next to the version).
- Docs: tool counts are 291 (full) / 118 (standard).
- `transcript_edit`, `workflow_duck_music_under_speech`, `analyze_beat_grid`,
  `workflow_snap_cuts_to_beats`, `workflow_beat_montage` and
  `workflow_reframe_sequence` were verified live on Premiere Pro 27.0 and are
  in the `standard` profile. `workflow_cut_fillers` and
  `workflow_reframe_preview` are in `full`, reachable through `tool_search` /
  `tool_invoke`. Still not tested live: filler, stutter and retake detection
  on real speech, and recovery from a real "The script object is no longer
  valid" rejection (only injected faults were run).

## [1.3.1] — 2026-10-15

### Security

- The bridge (`ws://127.0.0.1:8265`) now authenticates every client. A
  per-install random token is created automatically on first start at
  `%APPDATA%\PPMCP\relay-token` and copied into the installed plugin folder;
  the MCP server, the UXP panel and the optional CEP text bridge read it on
  every (re)connect. No setup step, prompt or config change — existing
  installs pick it up after updating.
- WebSocket upgrades from web pages (`http(s)://` Origin) are refused with
  403, so a browser tab can no longer drive Premiere through the bridge.
  Node clients (no Origin) and the UXP/CEP panels are unaffected.
- A `hello` with a missing or wrong token gets a clear `authError` and close
  code 4401; it can no longer replace or drop the connected panel.
- `maxPayload` (64 MB) on the relay socket; client `timeoutMs` clamped to
  1 s–10 min.
- `@modelcontextprotocol/sdk` ^1.32.1 and `npm audit fix` (fast-uri, hono):
  `npm audit` is clean.
- Release build verifies the portable Node.js zip against `SHASUMS256.txt`.

### Fixed

- PowerShell-rendered PNG paths now use single-quote escaping (`''`), so a
  Windows user name containing `'` no longer breaks text plates.
- `captureFrame` looks up `ffmpeg`/`magick` with `execFileSync` instead of a
  shell string.
- AE lower-third MOGRT lookup used a hardcoded developer path; it now uses the
  current user's `%APPDATA%`.

### Changed

- Removed developer scratch scripts (`scripts/_*.mjs`) and personal paths in
  demo scripts.
- Docs: tool counts are 283 (full) / 112 (standard); Premiere Pro 26.0+ is
  the stated minimum everywhere, matching the plugin manifest.

## [1.3.0] — 2026-10-14

### Added

- `transcript_get`: read Premiere's own Speech-to-Text transcript of a clip
  (UXP `Transcript` API) as segments or words, mapped to sequence time for
  every instance of the clip. `transcribe: true` runs Premiere's
  transcription first when the clip has none.
- `transcript_find_phrase`: find every place a phrase is spoken and return
  its sequence ranges; optionally add a marker spanning each hit.
- `workflow_cut_silence`: confirmed silence cutting. The dry run returns the
  exact ranges (padding kept next to speech, short cuts skipped), the total
  seconds removed and a `planToken`; `confirm: true` with that token splits
  and ripple-deletes each range on the clip and its linked audio/video, from
  the end of the timeline backward. A wrong or stale token is refused.

### Fixed

- `clip_split` at a time that isn't on a frame boundary failed halfway
  ("could not find the clone") and lost the left part of the clip. The cut is
  now snapped to the nearest sequence frame.

- `workflow_clean_silence` placed its markers at the silence's time inside the
  media file, not on the timeline, so they were wrong for any clip that
  doesn't start at 0:00 untrimmed. Markers are now placed for every instance
  of the file in the sequence (clip start + offset from its in point, scaled
  by speed, trimmed to the visible range). If the file isn't in the sequence,
  no markers are added and the regions are returned with a note; the new
  optional `sequenceOffsetSeconds` places them manually. The description no
  longer mentions a nonexistent `applyCuts` option.
- `clip.list` / `clip.getProperties` now also return the clip's
  `mediaFilePath`.
- Markers added by `workflow_clean_silence`, `analyze_silence`, the other
  analyze tools and `markers_add_many` lost their comment: the tools sent
  `comments` while the plugin reads `comment`. Silence markers now also get
  the silence length as their duration.
- `media_get_info` / `media_analyze_file_info` now return duration
  (`durationTicks`, `durationSeconds`), frame rate and pixel aspect ratio.
- `shape_set_size` sets the exact width and height (non-uniform Motion scale)
  instead of averaging them into one uniform scale.
- `export_frame`, `sequence_export_still` and `sequence_export_frame` now
  export the real sequence frame with Premiere's `Exporter.exportSequenceFrame`
  instead of falling back to a screenshot of the Premiere window.

## [1.2.0] — 2026-10-09

### Added

- **Relative Lumetri adjustments (#4).** `color_adjust` adds a delta to each
  clip's current value (`exposure: 0.3`, `saturation: -10`, any other param
  via `deltas`, keyed by name or `"#<paramIndex>"`), so existing per-clip
  corrections are kept. It works on one clip, a clip list or the timeline
  selection, applies Lumetri where it's missing, clamps to Premiere's limits
  (measured on 26.5.1) and reports what was clamped. Keyframed params are
  skipped with a reason instead of losing their keyframes.
- `effect_adjust_param`: the same relative change for any numeric effect
  param, with optional `min` / `max`.
- `edit_quality_pass` `gradeMode: "relative"` (also passed through
  `polish`): adds the look's offset from Lumetri's defaults instead of
  overwriting existing grades. The default is still `absolute`.
- **Blend modes (#6).** `clip_set_blend_mode` sets any of the 27 Opacity blend
  modes (`screen`, `linear_dodge`, `overlay`, `multiply`, …) plus optional
  opacity, and returns the previous mode. The value table was measured live
  by rendering every mode over a known overlay and matching the blend
  formulas.
- **Automatic releases.** Merging a PR into `main` now bumps the version
  everywhere, dates this CHANGELOG, builds the Setup ZIP and publishes the
  GitHub release (`.github/workflows/release.yml`, `scripts/release-prepare.mjs`).
  Labels pick the bump (`release:patch` by default, `release:minor`,
  `release:major`, `no-release`). Every PR runs it as a dry run first. See
  `docs/RELEASING.md`.

### Changed

- **Lumetri curves (#5): investigated, not reachable through UXP.** On
  26.5.1 the curve data params are opaque and reject every value type, so
  there is no curves tool. `docs/FEATURES.md` lists what Lumetri exposes;
  tone-curve-style changes go through Highlights / Shadows / Whites / Blacks.
- `color_apply_lut` now explains that UXP can't load a LUT by file path
  (Input LUT is a dropdown index) instead of failing with a value-type hint.
- `scripts/check-catalog.mjs` checks that the server's blend-mode list
  matches the plugin's value table.

## [1.1.1] — 2026-10-08

### Fixed

- **Premiere 26.3+ "Requires locked access" (#2).** Since Premiere 26.3 every
  `create*Action()` call must run inside `project.lockedAccess()`. 44 call
  sites built the action before entering `runTransaction()`, so `clip_slip`,
  roll/slide/split/ripple-delete/lift, transitions, track/media/project-item
  ops and keyframed effect writes failed on 26.3+. All actions are now created
  inside the lock. `clip_slip` also keeps in < out during the edit and rejects
  slips past the media start. New CI check:
  `scripts/check-action-lock-scope.mjs`.
- **Bins (#2).** Nested bins are cast with `FolderItem.cast()` and detected by
  `ProjectItem.TYPE_BIN`, so `project_list_items` with `binPath` works, bins
  report `isBin: true`, and media inside bins can be found by id.
- **`effect_set_param` (#2):** new `paramIndex`, value coerced to the param's
  type, duplicate Lumetri names tried in order; the "String text via UXP"
  hint now only appears for text params.
- **`analyze_find_unused_media` (#2):** one plugin-side scan compared by
  `projectItemId` instead of many throttled relay calls (timed out on large
  projects).
- **`sequence_screenshot` (#2):** reports the window-capture error instead of
  only the fallback `export.frame` timeout.
- **Timeline edits, verified live on Premiere 26.5.1.** The lock fix made
  these reachable for the first time on 26.3+, which exposed older bugs:
  - `clip_split` inserted a full-length copy of the clip (and shifted the rest
    of the track) instead of cutting it. It now trims, clones into the freed
    space and re-fits the clone, and splits the linked audio too.
  - `clip_slip` moved the clip on the timeline (the TrackItem in/out setters
    trim). It now trims, moves back and extends, so the clip stays put; large
    slips are done in steps.
  - `clip_slide` passed an absolute time to `createMoveAction`, which takes a
    relative offset, so the clip jumped far down the timeline.
  - `clip_ripple_delete` left the gap open because the linked audio stayed
    behind; the linked half is now removed with it. `clip_lift` also lifts
    the linked half, as Premiere's Lift does.
  - `clip_move` failed with "Invalid parameter" whenever the new start was
    past the clip's old end; it now uses a single relative move.
  - `clip_roll` / `clip_slide` / `clip_slip` accepted edits that ran past the
    start or end of the media; they now return `INVALID_PARAMS`.
  - Several time edits in one transaction are validated against the state
    before it, so these tools now apply one edit per transaction (more undo
    steps, but correct results).
- **Keyframes landed at 0.** `ComponentParam.createKeyframe()` takes only the
  value; the time passed as a second argument was ignored. `effect_set_param`,
  `effect_set_opacity`, `effect_set_transform` and `audio_add_volume_keyframe`
  now set `Keyframe.position`, and `effect_set_param` also switches the param
  to time-varying first. `Keyframe.position` is in the clip's source-media
  time, so `atTicks` (sequence time, as the workflow tools already pass it)
  is mapped across using the clip's start and in-point.
- `audio_add_effect` only accepts display names ("Dynamics"); the tool
  advertised matchNames like "AE.ADBE Dynamics" that always failed. The
  prefix is now ignored, case doesn't matter, and an unknown name returns the
  closest matches.
- `project_create_bin` created the bin but then failed with
  `bin.getId is not a function`.
- Errors the plugin raises for bad arguments (`INVALID_PARAMS`, `NOT_FOUND`)
  are no longer reported as `PREMIERE_API_ERROR`.

### Added

- `effect_list_applied` / `color_get_params` return each param's current
  value, `valueType`, `keyframed` and `duplicateName`.
- `edit_quality_pass` `fadeEdges` option; documented `maxTransitions: 0`
  (hard cuts) and that grading writes absolute Lumetri values.

## [1.1.0] — 2026-09-04

Quality-of-life release. Nothing about how edits are performed changed — this
is about how much the model has to carry, how the project is verified, and how
people connect to it.

### Added

- **Tool-surface profiles — `PPMCP_PROFILE=core|standard|full`.** The server no
  longer registers all 277 schemas in every session. `standard` (the new
  default) registers 109; `core` registers 19 for small models;
  `full` restores the 1.0.x behaviour. Profile membership is derived from
  evidence, not taste: every tool with a recorded live pass in
  `tmp-qa/smoke-all-*.json` plus the atomics exercised in the real ~48 s
  multi-track session documented in the README. See
  `server/src/toolProfiles.ts`.
- **`tool_profile` — the model can widen its own tool surface.** The profile
  is a starting point, not a cap. Every one of the 277 tools is registered
  with the MCP server at boot; the ones outside the profile are merely
  disabled. `tool_profile({ profile: "full" })` turns them all on,
  `{ category: "color" }` turns on one area, `{ enable: [...] }` turns on
  named tools, and calling it with no arguments just reports the current
  state. The server then emits `notifications/tools/list_changed` and the
  client refreshes its own tool list — no restart, no config edit, no asking
  the operator. Naming a profile also clears anything pinned earlier, so
  "back to `core`" really shrinks. The whole switch emits **one**
  notification, not one per tool.
- **Meta-tools: `tool_search` → `tool_schema` → `tool_invoke`.** The full
  catalog stays one call away regardless of profile. `tool_search` ranks by
  name/title/description, `tool_schema` prints a tool's parameters, and
  `tool_invoke` validates arguments against that tool's own zod schema before
  running it through the same rate limiter as a direct call. **Nothing became
  unreachable** — only resident.
- **Continuous integration** (`.github/workflows/ci.yml`). Build, typecheck and
  two catalog checks on Windows and Linux, Node 20 and 22. Linux is there to
  catch the path and case assumptions that would block macOS support later.
- **`scripts/check-profiles.mjs`** — fails if a profile lists a tool that does
  not exist, contains duplicates, or drops one of the documented entry tools.
  A typo used to silently shrink the registered surface.
- **`scripts/check-catalog.mjs`** — fails on duplicate tool names, missing
  handlers/titles/descriptions, unusable zod shapes, or a meta-tool name
  collision. Runs without Premiere, so it can gate every push.
- **`scripts/test-tool-profile.mjs`** — boots a real MCP stdio session and
  exercises the whole surface-switching path end to end: starting profile,
  finding a hidden tool, registering a category, calling the newly registered
  tool, taking the full catalog, shrinking back, and reaching a disabled tool
  through `tool_invoke`. 26 assertions, no Premiere required, runs in CI.
- **`npm run check`** — build + typecheck + all three checks in one command.
- **`PPMCP_NO_AUTOSPAWN=1`** — stops the server from auto-spawning a bridge
  process. For tests and sandboxes.

### Changed

- **Default registered tool count is now 109, not 277.** This is a deliberate
  behaviour change: a full catalog costs thousands of tokens per session before
  a single edit and measurably worsens tool selection. Set
  `PPMCP_PROFILE=full` to get the old surface back.
- **Connection documentation rewritten across all seven READMEs and
  `INSTALL.md`.** Verified, per-client configuration for Claude Desktop
  (including the config file path, which was missing), Claude Code
  (`--scope user`), Cursor (`mcp.json` global/project paths rather than a
  vague menu path), **VS Code / GitHub Copilot** — which uses `servers`, not
  `mcpServers`, and requires `"type": "stdio"` — and Windsurf, plus a generic
  stdio recipe for any other MCP client, a no-client test command, and a
  troubleshooting table. Added an explicit warning about JSON backslash
  escaping, the most common cause of a failed connection.
- **Plugin manifest version bumped** `0.1.0` → `1.1.0` to match the release.
  Cosmetic — the panel is still loaded by path — but if you already have it
  loaded in the UXP Developer Tool, reload it after updating.
- **`server/src/tools/competitive.ts` → `convenience.ts`** (`competitiveTools`
  → `convenienceTools`). Same tools; the name now describes what they do.
- **Documentation is self-contained.** Comparisons against other projects were
  removed from `PLAN.md`, `FEATURES.md`, `ARCHITECTURE.md`, `AGENT.md`,
  `skill/SKILL.md` and the tool descriptions, and replaced with PPMCP's own
  design rules and verification evidence.

### Fixed

- **The meta-tools were rate-limited for no reason.** `tool_search`,
  `tool_schema` and `tool_profile` never touch Premiere — they read the
  in-process catalog and flip registration flags — but they were subject to
  the ~220 ms floor that exists to stop edit spam from crashing the host. A
  model doing `tool_search` → `tool_schema` → `tool_profile` in sequence got
  `RATE_LIMITED` purely for orienting itself. All three are now exempt;
  `tool_invoke` deliberately is not, because it runs a real tool.
- **Stale status banners.** `PLAN.md` still announced "Still pre-implementation
  — 0 production code written" and `FEATURES.md` claimed "0 of these 275 exist
  as working code today", while 277 tools had been shipping since 1.0.0. Both
  now describe what actually exists.
- **`npm run build` failing on a tree without workspace symlinks** — surfaced
  as `Cannot find module '@ppmcp/shared'`. `npm ci` (now run in CI) restores
  them, and CI fails loudly if it ever regresses.

### Docs

- New **[docs/ROADMAP.md](./docs/ROADMAP.md)** — repo audit and prioritized
  work, with the confirmed Adobe platform limits kept in one place so they stop
  being re-proposed. Next up: `.ccx` + UPIA one-click install, an `.mcpb`
  bundle, and a machine-readable verification manifest that generates
  FEATURES.md's status tables.
- Confirmed again on 2026-09-04 against Adobe's `ppro_reference` that
  `Sequence` still exposes no add-track method — **`track_add` remains
  impossible**, plan the track count at `sequence_create`. Also checked
  `CaptionTrack`: no documented write path (only `createSetNameAction` and
  `setMute`), so real caption-track support stays a feasibility question, not
  a promise.

## [1.0.2] — 2026-07-11

Follow-up release after another real Premiere test session.

### Confirmed working

- **`sequence_set_in_out`** — the 1.0.1 fix is now **verified live**: a re-test
  set the in/out points and returned
  `"via": "sequence.createSetInPointAction + sequence.createSetOutPointAction"`.
  Promoted from "fix applied, pending re-test" to confirmed.

### Fixed

- **`app_get_version`** — no longer returns `null`. The old code read `version`
  off the `Application` **class**, but per Adobe's `ppro_reference` `version` is
  an *instance* property (`Promise<string>`, 25.6+), so it never resolved. Now
  reads the version from the UXP **host** object
  (`require("uxp").host.version`) and returns `{ version, host, uxpVersion }`.
  *(Fix applied, pending a live re-test.)*

### Corrected documentation

- **`track_add` workaround retracted.** 1.0.1 suggested "place a clip at a
  higher track index and let Premiere auto-create the track." That was **tested
  and does NOT work** on this build — it fails with `"[INTERNAL_ERROR] BE: An
  invalid track index was passed to the sequence"`. The track count is fixed at
  sequence creation and cannot be increased afterward **by any means**; plan it
  at `sequence_create` (or use a preset with enough tracks). Docs, tool
  descriptions, and the plugin error message updated accordingly.

## [1.0.1] — 2026-07-11

Bug-fix and capability release driven by real end-to-end Premiere testing.
The atomic-transaction core and the wider tool surface held up; the items
below are what changed since 1.0.0.

### Fixed

- **`sequence_set_in_out`** — root cause found and corrected. The in/out
  Action factories live on the **`Sequence` object itself**
  (`sequence.createSetInPointAction` / `createSetOutPointAction`, Premiere
  25.6+), **not** on `SequenceEditor` where the previous attempt looked.
  Both points are now committed in **one compound transaction**, so the
  timeline never passes through an invalid `in > out` intermediate state.
  Old editor/direct-method paths are kept as fallbacks. *(Fix applied,
  pending a live re-test.)*
- **`clip_append`** — **confirmed working** in a real session. It now shares
  `clip_insert`'s multi-variant retry helper and appends clips in the
  correct order (previously failed with `"Script action failed to
  execute"`).
- **`media_get_info` / `media_analyze_file_info`** — opportunistically probe
  duration / frame size / frame rate, feature-detected.

### Added

- **Full Effects panel is now usable by the model, not just the dedicated
  shortcuts.** `effect_list_available` gains a `kind: "video" | "audio"`
  filter so the model can pull the video-only Effects panel (~105 effects);
  `effect_add` now clearly accepts either a friendly `displayName`
  (e.g. `"Lens Distortion"`) or the raw `matchName`. Agent guidance added to
  `skill/SKILL.md`.

### Known limitations

- **`track_add` / `track_add_video` / `track_add_audio`** — confirmed **Adobe
  platform limitation**, not a plugin bug. The Premiere UXP API exposes no
  add-track method on `Sequence` or `SequenceEditor` (verified against
  Adobe's official `ppro_reference`). Plan the track count up front at
  `sequence_create` (or a preset with enough tracks); it cannot be increased
  afterward. This caps `sequence_create` / `sequence_create_from_media` at
  the preset's track count (~3 video + 3–4 audio). *(See 1.0.2 — the
  "higher track index auto-creates a track" idea suggested here was later
  tested and does not work.)*

### Docs

- Tool count corrected to **277** (225 per-category tools + 52 generated
  dedicated effect/audio/transition shortcuts), across ~20 categories.
- Status tables updated across `README.md`, `README.tr.md`,
  `docs/FEATURES.md`, and the short `es/de/fr/ja/zh-CN` READMEs.

## [1.0.0] — 2026-07-10

First public release. UXP-first control of Adobe Premiere Pro over MCP —
sequences, clip editing (overwrite/trim/roll/slip/slide/split/ripple),
titles/shapes, audio with safe gain defaults, color, transitions, quality
pass, export, and screenshots. Atomic multi-step edits via
`Project.executeTransaction()`, rate limiting, and file checkpoints.
Pure-PowerShell Windows Setup with bundled portable Node.

[1.3.2]: https://github.com/CaYatur/PremiereProMCP/releases/tag/v1.3.2
[1.3.1]: https://github.com/CaYatur/PremiereProMCP/releases/tag/v1.3.1
[1.3.0]: https://github.com/CaYatur/PremiereProMCP/releases/tag/v1.3.0
[1.2.0]: https://github.com/CaYatur/PremiereProMCP/releases/tag/v1.2.0
[1.1.1]: https://github.com/CaYatur/PremiereProMCP/releases/tag/v1.1.1
[1.1.0]: https://github.com/CaYatur/PremiereProMCP/releases/tag/v1.1.0
[1.0.2]: https://github.com/CaYatur/PremiereProMCP/releases/tag/v1.0.2
[1.0.1]: https://github.com/CaYatur/PremiereProMCP/releases/tag/v1.0.1
[1.0.0]: https://github.com/CaYatur/PremiereProMCP/releases/tag/v1.0.0
