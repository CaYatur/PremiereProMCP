---
name: premiere-pro-mcp-editing
description: Quality-first automatic Premiere editing for weak and strong models (PPMCP)
---

# PPMCP agent skill — automatic systems over tool count

## Quality bar

A long chain of atomic calls is not a better cut than one playbook that already
knows the professional defaults. **Optimize for cut quality, not call count:**

| Capability | Use |
|------------|-----|
| Automatic edit | `edit_auto` + playbooks — one call, complete structure |
| Editable titles | text engine: UXP → hybrid → CEP → PNG fallback |
| Delivery polish | `quality_pass` / `edit_delivery` — grade + transitions + fades |
| QA gate | `edit_verify` before export |
| Failures | `recovery` hint, then continue the plan |
| Token cost | playbooks + `compact: true` + the `standard` tool profile |

**Never sacrifice quality for “one more atomic tool.”** Prefer automatic playbooks that already include grade + transitions + fades (+ normalize).

## Session flow

```
edit_bootstrap
  → edit_auto (intent)  OR  edit_playbook_run (named pack)
  → edit_verify
  → (strong model) atomic polish
  → export / save
```

## Prompt templates (copy-paste)

**Full system + user prompts:** [`docs/PROMPTS.md`](../docs/PROMPTS.md)

| Track | Tools | Use when |
|-------|-------|----------|
| **Weak** | only `edit_bootstrap` + `edit_auto` + `edit_help` | small models, low token |
| **Strong / premium** | playbooks first → atomics + vision QA | client review, trim, captions |

### Weak model (cheap, still good)

Only:

1. `edit_bootstrap`
2. `edit_auto` with intent + media args  
3. `edit_help` if stuck

```json
{
  "intent": "youtube episode",
  "args": {
    "paths": ["C:\\\\media\\\\clip.mp4"],
    "title": "Episode 1",
    "lowerThird": "Alex Host",
    "musicPath": "C:\\\\music\\\\bed.mp3",
    "look": "warm"
  }
}
```

```json
{
  "intent": "tiktok",
  "args": {
    "paths": ["C:\\\\media\\\\clip.mp4"],
    "title": "WAIT FOR IT",
    "sfxHits": [{ "path": "C:\\\\sfx\\\\whoosh.wav", "atSeconds": 1.2 }],
    "look": "warm"
  }
}
```

### Strong model (premium)

1. Same automatic pack for structure + polish (`edit_auto` / `edit_playbook_run`)  
2. Then atomics: `clip_trim`, `workflow_ken_burns`, `color_set_param`, `audio_set_gain`, silence/captions  
3. Vision: `sequence_screenshot` / `edit_verify`  
4. Export with explicit path/preset when user asks  

Phases: **structure → premium polish → verify** (see PROMPTS.md §B).

## Playbooks (automatic systems)

| id | Quality | What it does |
|----|---------|----------------|
| `full_cut` | **high** | import → sequence → title → sfx → quality_pass → save |
| `youtube` | **high** | title + lower-third + music + chapters + polish + end card |
| `social` | **high** | punchy title + SFX + Ken Burns + warm grade |
| `trailer` | **high** | film look + title + end card + delivery polish |
| `music_video` | **high** | music bed + SFX + quality |
| `podcast` | **high** | lower-thirds + chapters + normalize + grade |
| `animation_pack` | **high** | video + title + sfxHits + quality_pass |
| `delivery` | **high** | polish active sequence (no import) |
| `polish_export` | **high** | quality_pass + optional export |
| `assemble` | solid | import → sequence |
| `title_card` | high | editable text (PNG if no bridge) |
| `sfx_hits` | solid | place SFX at seconds/ticks |
| `qa_pass` | solid | verify only |
| `chapters` | solid | markers at every V cut |

## Transcript, beat and reframe workflows (1.3.2)

`transcript_edit`, `workflow_duck_music_under_speech`, `analyze_beat_grid`, `workflow_snap_cuts_to_beats`, `workflow_beat_montage` and `workflow_reframe_sequence` are in `standard` (verified live on Premiere Pro 27.0). `workflow_cut_fillers` and `workflow_reframe_preview` are in `full`: from `standard` reach them with `tool_search` → `tool_invoke`. Filler, stutter and retake detection has not been tested on real speech, so review its dry run. Always dry-run first and show the plan; the cutting tools need the dry run's `planToken`.

| Goal | Calls, in order |
|------|-----------------|
| Remove fillers / stutters | `workflow_cut_fillers` (dry run, `addMarkers: true` to review) → same params + `confirm: true` + `planToken` |
| Paper edit | `transcript_get` (level `segments`) → `transcript_edit` (dry run, read `resultingTranscript`) → `confirm: true` + `planToken`; one `reorder` per call |
| Music under a voice-over | `workflow_duck_music_under_speech { dryRun: true }` → run without `dryRun` |
| Cut to the beat | `analyze_beat_grid` (check `confidence`) → `workflow_snap_cuts_to_beats { dryRun: true }` → run with `planToken` |
| Beat montage | music already placed → `workflow_beat_montage { dryRun: true }` → run with `planToken` |
| Vertical / square version | `workflow_reframe_preview` on the key shots (pick focus x/y) → `workflow_reframe_sequence { dryRun: true }` → run; the source sequence stays as it is |

If `workflow_reframe_sequence` fails with `[UNSUPPORTED_SEQUENCE_CREATE]`, the error names the clone it made: ask the user to set its frame size in Sequence Settings, then run again with `targetSequenceId`.

## Custom `edit_run` ops

Core: `bootstrap`, `import`, `sequence_from_media`, `set_active`, `summarize`, `text`, `sfx`, `marker`, `transition_all`, `fade_video`, `grade`, `grade_all`, `quality_pass`, `export`, `save`

**Automatic systems:** `lower_third`, `end_card`, `titles`, `music_bed`, `duck`, `chapter_markers`, `polish`, `ken_burns`, `film_look`, `normalize_audio`, `audio_fade_all`, `verify`, `pip`

- Times: `atTicks` **or** `atSeconds`  
- Paths: absolute; missing files fail fast with recovery (no thrash)

## Failure rules (mandatory)

1. Read `recovery` — act once  
2. Same error twice → skip that op  
3. Never loop `text_*` / `PLUGIN_NOT_CONNECTED`  
4. Prefer continuing plan (`stopOnError: false`) so one miss does not kill the cut  
5. **`RATE_LIMITED` / `invalid: true`** → wait `retryAfterMs`, do **not** spam; use `edit_run` batches (Premiere crashes if flooded)  

## Rate limits (Premiere-safe)

| Limit | Default |
|-------|---------|
| Min gap between MCP tools | ~220 ms (main crash guard; hard reject if faster) |
| Soft gap between plugin calls | ~100 ms (auto-wait) |
| Max tools / min | ~400 (very high; gap is real limit) |
| Max heavy edits / min | ~300 |
| `edit_run` plan max | 30 ops, default `throttleMs: 120` |

Too fast → **INVALID** response (`code: RATE_LIMITED`). Slow down.

## Read first

**`docs/AGENT_USAGE.md`** — mandatory for every model (text, shape, SFX, crash safety).

## Text design system (corners first)

Deep design: `docs/TEXT_SYSTEM.md` + `server/src/textEngine.ts`.

| style | Default anchor | Use when |
|-------|----------------|----------|
| `title` | **top_left** | Episode/show name on B-roll — NOT dead center |
| `lower_third` | **bottom_left** | Names / guests |
| `caption` | **bottom_center** | Subtitles |
| `title_center` / `end_card` | **center** | Only intentional cards / “COMING SOON” |

**Always (defaults):** large scale, **fitted dark rounded PNG plate** (same px center as text), soft ~0.5s fade-in.  
`trackIndex` ≥ 2 (plate = track−1). Never invent 960,480.

```
// Good — one call text+plate
text_write { style: "title", trackIndex: 2, colorHex: "FFFFFF" }

// Good — REC blink as GENERIC objects (not magic tool)
text_write { text: "BACKROOMS REC", style: "title", trackIndex: 2 }
shape_add { trackIndex: 2, fillColor: {r:220,g:20,b:20}, width: 36, height: 36, x: 0.5, y: 0.16 }
effect_set_opacity { trackIndex: 2, clipIndex: <shape>, opacity: 100, atTicks: "..." }
effect_set_opacity { ... opacity: 10, atTicks: "..." }  // blink

// Bad
center every title; hand-align shape under text as plate; invent 960,480
```

### Shapes / colors / opacity

| Need | Tool |
|------|------|
| Fill color | `shape_set_fill_color` or `shape_add.fillColor` |
| Size | `shape_set_size` (square ≈ dot) — no real Size property; always approximates via uniform Scale %, not independent W×H |
| Position | `shape_set_position` / `effect_set_transform` 0–1 |
| Opacity over time | `effect_set_opacity` + **`atTicks`** keyframes |
| Text color | `text_write.colorHex` |

Match colors to picture (cool backrooms → white titles; danger → red REC).

### Video effects — the WHOLE Effects panel is available

You are not limited to the `effect_apply_*` shortcuts. The full Premiere Effects panel (~105 video effects) is usable:

```
// 1. Discover (video only, filtered — keeps tokens low)
effect_list_available { kind: "video", query: "distort" }
// 2. Apply ANY of them by its friendly displayName (no cryptic matchName needed)
effect_add { trackIndex, clipIndex, matchName: "Lens Distortion" }
// 3. Tune / keyframe
effect_list_applied { trackIndex, clipIndex }
effect_set_param { effectIndex, paramName: "Curvature", value: 30, atTicks?: "..." }
```

Prefer a dedicated `effect_apply_*` when one exists (fewer tokens); reach for `effect_list_available` + `effect_add` for anything else. Always pass `query`/`kind` — don't dump the whole catalog.

## Audio (frame-controlled)

- Default gain **0 dB** if model omits `gainDb`  
- UXP Level linear 0..1 maps rubber-band (−∞ … **+15 dB**): **0 dB ≈ linear 0.178**, not 1.0  
- Model may boost: `gainDb: 6` … max **+15**  
- Intentional quiet: `gainDb: -6` or `soft: true`  
- Do not force Channel Volume L/R  



## Checkpoint / undo (project snapshot)

Premiere undo stack is unreliable for agents. Use **file checkpoints**:

```
checkpoint_create { label: "before-risky" }
// … cuts / deletes / sfx …
// if ruined:
checkpoint_restore { id: "<from create/list>" }
checkpoint_list
```

Stored under `~/.ppmcp/checkpoints/`. Call **before** mass edits.


## Your tool list is a starting point — you can extend it yourself

All 291 tools are loaded. The session *registers* a profile (default
`standard` = 118) only to keep your tool list small. **A tool you cannot see
is not missing, and you do not need the user's permission to get it.**

**One-off call** — cheapest, works regardless of client:

```
tool_search { query: "warp stabilizer" }      // find the exact name
tool_schema { name: "effect_apply_warp_stabilizer" }   // see its params
tool_invoke { name: "effect_apply_warp_stabilizer", args: { trackIndex: 1, clipIndex: 0 } }
```

**Register it for real** — when you expect to use that area repeatedly, or
the job is complex and varied enough that you want everything visible:

```
tool_profile { category: "color" }    // register one area, additive
tool_profile { enable: ["clip_reverse", "media_relink"] }  // specific tools
tool_profile { profile: "full" }      // register all 291 — take it if you want it
tool_profile { }                      // just report the current state
```

The tools then appear in your own tool list (the server emits
`tools/list_changed`). If your client does not refresh, `tool_invoke` still
works — it never depends on registration.

**When to take the whole catalog.** `profile: "full"` costs tokens on every
later turn, so it is not free — but if you are doing varied work and keep
hitting tools you cannot see, take it. One `tool_profile` call beats ten
`tool_invoke` round-trips. Shrink back with `tool_profile { profile: "core" }`
when the exploratory phase is over (naming a profile also clears anything you
pinned earlier).

**Never tell the user a capability is unsupported before running
`tool_search`.** `tool_search`, `tool_schema` and `tool_profile` are exempt
from the rate limiter, so orienting yourself costs no waiting.

Operator-side: `PPMCP_PROFILE=core` (19) / `standard` (118, default) /
`full` (291) sets only where the session *starts*.

## Token hygiene

- `compact: true` default on orchestration tools  
- One `edit_auto` > ten atomics  
- Avoid dumping full effect catalogs unless needed  
- Prefer `tool_search` / `tool_profile` over asking the user to change config  
