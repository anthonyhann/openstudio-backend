<div align="center">

# OpenStudio backend

**Local-first engine for human + Agent video production — projects, voice, deterministic rendering, covers, G0–G8 gates and publish packages.**

[![status: beta](https://img.shields.io/badge/status-beta-orange)](https://github.com/anthonyhann/openstudio-backend) [![verify](https://github.com/anthonyhann/openstudio-backend/actions/workflows/verify.yml/badge.svg)](https://github.com/anthonyhann/openstudio-backend/actions/workflows/verify.yml) [![API contract](https://img.shields.io/badge/API-2026--12--07.4-blue)](src/contract.ts) [![license: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

[Quickstart](#-quickstart) · [Desktop app](https://github.com/anthonyhann/openstudio-frontend) · [Changelog](CHANGELOG.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [License](LICENSE)

</div>

OpenStudio is a local-first production engine for human + Agent video editing. This repository owns project storage, the operation gateway, candidate workspaces, voice providers, deterministic rendering, gates, covers, content predictions, publish packages and the MCP surface.

> **Status:** beta, macOS Apple Silicon first. Human signoff and manual publishing are deliberate boundaries, not missing automation.

The API contract is `2026-12-08.1`. The project directory is the source of truth; SQLite is not required.

The runtime contract is also published as [OpenAPI 3.1](openapi.json) at `GET /api/v1/openapi.json`. After changing a core Zod schema, run `npm run contract:export`; `npm test` fails when the checked-in snapshot drifts.

## Related repositories

- Desktop app: [anthonyhann/openstudio-frontend](https://github.com/anthonyhann/openstudio-frontend)
- Community rules: [CONTRIBUTING.md](CONTRIBUTING.md) · [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- Security reports: [SECURITY.md](SECURITY.md)

## 🚀 Quickstart

Requirements: Node.js 22.18+, Google Chrome, `ffmpeg` and `ffprobe`.

```sh
git clone https://github.com/anthonyhann/openstudio-backend.git
cd openstudio-backend
npm ci
npm run build
OPENSTUDIO_TOKEN=dev-local-token npm run dev
```

Verify the local API:

```sh
curl http://127.0.0.1:4317/api/v1/health
```

Then start the [desktop app](https://github.com/anthonyhann/openstudio-frontend) beside this repository.

**For AI agents:** paste this into your coding agent:

> Read the OpenStudio backend and frontend READMEs. Clone both repositories as sibling directories, run `npm ci` in each, start the backend on `127.0.0.1:4317` with `OPENSTUDIO_TOKEN=dev-local-token`, start the frontend on `127.0.0.1:5174`, and verify `/api/v1/health` returns contract `2026-12-08.1` before making changes. Never commit provider keys, local projects, voice samples or signing material.

## Project layout

```text
project/
  film.html                 canonical deterministic film page
  storyboard.json           timeline + per-shot look/binding inputs
  script/script.md
  brand/brand.json
  voice/                    takes, audio, word timings
  covers/                   six platform variants across five cover templates + single-frame HTML
  reference/                source video, cut manifest, keyframes, OCR report, replica plan
  exports/                  final renders and publish packages
  .studio/
    ops/                    append-only operation receipts
    undo/                   per-operation prior state
    candidates/             isolated Agent workspaces
    gates/                  G0–G8 evidence
    history/                embedded bare Git history
    previews/               human-reviewed stills
  .content/                 rubric, predictions, publish metadata, T+3 reminder
```

## Implemented runtime

- Fastify + Zod `/api/v1`, local token authentication and version handshake.
- Content-addressed revisions with stale-write rejection.
- Field-level `POST /api/v1/operations`: human and Agent edits to different shots merge; overlapping fields return conflicts.
- Per-operation undo as a new revision.
- Atomic candidate snapshots with diffs and live candidate preview through the same film page.
- Built-in Agent storyboard pass through any OpenAI-compatible Chat Completions endpoint: strict JSON validation, one repair attempt, preserved script/shot IDs/locked shots, ranked-template/capacity/reference-structure context, capacity rejection before candidate creation, run evidence and an isolated `agent` candidate that only a human can accept.
- TemplateDriver pipeline `inspect → plan → prepare → preview → render`: Native Look templates and a read-only OpenMotion Motion.md adapter both produce isolated `template` candidates; render remains gated behind human acceptance.
- Template retrieval: `GET /api/v1/projects/:id/templates/recommendations` hard-filters by aspect, readiness, shot duration, title/body/caption capacity and list limits, then ranks eligible templates by semantic cues, visual match, capacity headroom, structure and project history. Blocked templates keep per-shot reasons instead of being silently omitted.
- Style packs: 61 audited, MIT-derived style packs (44 vibe-knowledge styles, 15 MG motion styles, 2 Canvas knowledge-film worlds) plus six knowledge-storyboard mother templates. `GET /api/v1/style-packs`, `POST /api/v1/style-packs/recommend` and `GET /api/v1/style-packs/storyboard-templates` expose searchable metadata, palette, motion grammar, camera grammar, avoid rules and license boundaries. Agent storyboard and Agent native-shot requests may pass `stylePackId`; the selected pack biases template ranking toward its native look, is injected into the model context, applies to the deterministic native fallback palette/motion, and is bound into the accepted timeline.
- Short-film diagnosis: `POST /api/v1/projects/:id/diagnosis/import`, `POST /diagnosis/analyze` and `GET /diagnosis` analyze shot structure, motion, OCR/layout, loudness/silence, speech rate and optional Agent semantic review. Every finding is bound to `shotId + start/end + evidence + fix + acceptance`; the report exposes the first three fixes and round-based execution order. `analyzer.asrStatus` and `analyzer.asrError` disclose whether speech-rate analysis actually ran, so a missing ASR model is never presented as a successful audio review. PDF, PPTX and MP3 export the full report rather than a truncated subset, and portrait contact sheets preserve the source frame ratio.
- Shot capacity is enforced in `prepare` and G3. Oversized copy or impossible timing returns `TEMPLATE_CAPACITY_BLOCKED`; the renderer never truncates copy to make a template fit.
- Automatic fitting: `POST /api/v1/projects/:id/templates/auto-fit` selects the best eligible or capacity-repairable template, splits overflowing shots at punctuation/capacity boundaries, preserves the narration character-for-character, allocates the original shot duration across children and creates an isolated `template` candidate. If minimum shot duration, a 20-shot ceiling or duration preservation cannot be satisfied, the report is returned as `blocked` with concrete reasons.
- Native code fallback: `openstudio.native-shot/1` is a bounded declarative layer DSL (text, shape, line, badge, deterministic enter animations) rendered directly into `film.html`. No arbitrary JavaScript is executed. `POST /api/v1/projects/:id/shots/:shotId/native-shot/auto` generates a deterministic fallback shot; the manual endpoint accepts a validated spec. Both always create an isolated candidate, and G3 validates the DSL.
- Agent native shot: `POST /api/v1/projects/:id/agent/native-shot` gives the configured model the shot, full script, template ranking, capacity and reference structure, then accepts only a validated `openstudio.native-shot/1` object. Unknown numeric claims are rejected, one repair attempt is allowed, and the candidate remains an isolated Agent candidate.
- Locked shots reject Agent writes; only the owner can unlock.
- Native template family: Signal, Editorial, Paper and Terminal with per-shot parameters.
- Native templates now declare 9:16, 16:9 and 1:1 support; Native Shot text layers auto-shrink to their boxes when the same composition is rendered in a different aspect.
- Format variants: `POST /api/v1/projects/:id/variants` creates an independent project in another aspect. It copies script, timeline labels, voice takes/audio, assets and Brand Kit, strips reference-only bindings, and deliberately does not copy gates, signs, covers, renders, candidates or predictions.
- Platform release matrix: `GET /api/v1/projects/:id/platform-matrix` follows explicit project lineage, maps Douyin/Channels/Xiaohongshu to 9:16, Bilibili/YouTube to preferred 16:9, and X to preferred 16:9. Each platform resolves to a concrete project + aspect or a `needs-project` action, then reports render/cover/signoff/prediction/gate readiness.
- Family publish package: `POST /api/v1/projects/:id/platform-matrix/package` validates each selected platform's resolved project, then writes `platforms/<platform>/video.mp4`, `cover.png`, `metadata.json`, a family manifest and README. Each platform keeps its own revision, render hash, cover hash, signoff and blind prediction. `GET` returns the latest family package.
- MotionGit `.motion` packages are discoverable as opaque user-provided assets. This build does not execute their protected internals.
- Playwright/Chrome frame capture plus FFmpeg H.264/AAC rendering. Custom films are served from an ephemeral read-only `127.0.0.1` server rooted at the project directory, so relative scripts, `fetch()` JSON, images and fonts work without `--allow-file-access-from-files`.
- 16:9 / 9:16 / 1:1 project formats; custom `film.html` entries support `window.film.frame(t)`, `window.renderAt(t)` and `window.seek(t)`, so imported MG/canvas engines render through the same deterministic frame loop.
- Multi-track sound: narration, music and SFX are mixed in FFmpeg with music fades and per-cue SFX delays.
- `noir-longform` custom film driver for E01-family dark/orange 16:9 explainers; it is data-driven from `ShotSpec.visual`.
- Render checks: dimensions, rate, audio, encoded frame count, duration, full decode and black intervals ≥2s.
- Human preview review before G4; owner signoff requires current G0–G7 evidence bound to the current render/cover hashes.
- Covers are deterministic HTML/CSS sub-projects with five reusable skeletons: paper editorial, real-frame ledger, ink verdict, magazine index and vertical method card. Each candidate carries platform size, template id, multiline main copy, evidence provenance, lint errors/warnings, safe-area checks, frame selection and hash binding.
- Immutable blind predictions require a current owner signoff and matching script/video/cover/title hashes.
- Publish packages bind the signed revision and cover hash; upload remains a manual user action.
- SSE project events for project changes, render/voice progress, gates, candidates, covers and signoff.
- `GET /api/v1/diagnostics` reports version, tool availability, local paths, Agent/voice/template configuration and actionable warnings without exposing provider keys.
- One heavy-task queue for voice synthesis, brand extraction, previews, cover rendering and final render (`GET /api/v1/tasks`).
- Durable task journal: interrupted jobs survive backend restarts as explicit `interrupted` records. Safe operations persist a replay descriptor and can be retried through `POST /api/v1/tasks/:taskId/retry`; base64 audio uploads are never written to the journal. Mutation writes use a project-local transaction journal with backup and startup rollback.
- Reference analysis: raw 9:16 upload, FFmpeg cut detection, three keyframes per shot, macOS Vision OCR/face/palette/layout extraction, contact sheet and report.
- Reference plan: distributes the final script across reference beats, preserves reference timing, ranks native Looks from luminance/palette/layout, maps measured motion/transition profiles into deterministic native motion presets, records capacity warnings and creates an isolated candidate timeline with per-shot reference metadata.
- Reference fidelity gate: binds the plan, plan hash, candidate film hash, source hash and current revision; renders per-shot candidate stills, samples candidate motion, measures luma/contrast/text-density/palette deltas plus motion energy/direction/transition relation, writes comparison evidence and requires an Owner signoff before the candidate can be accepted.
- Reference structure report: every replica plan writes `reference/structure-report.json`, comparing reference beats with target ShotSpecs on timing ratio, layout mapping, motion preset/direction/transitions, copy capacity and cut confidence. It returns per-shot match/review/conflict status plus concrete fixes through `GET /api/v1/projects/:id/reference/structure-report`.
- MCP stdio server for project/reference reading, template/voice discovery, gate evidence, candidate creation and reference planning. It deliberately has no candidate acceptance, signoff, cover-selection or publish tools.

## Voice

Supported provider contracts:

- Local Voicebox v0.6.1 sidecar: profiles, reference-sample upload, real `/generate` + SSE status + `/audio` download.
- Local whisper.cpp v1.9.6 ASR: word-level timestamps, script alignment, VTT and character error rate (CER).
- ElevenLabs, Inworld, Cartesia, Doubao, Azure Speech and Google Cloud TTS.
- Imported WAV/MP3/M4A/AAC/OGG/FLAC takes, also pass through local ASR/CER before approval.
- Provider word timings are stored as JSON + VTT. Providers without timings receive ASR timings when ASR passes.
- Project-level pronunciation lexicon (`voice/lexicon.json`): literal `from → to` replacements are applied only to the text sent to TTS. Script, captions and timeline copy remain unchanged; each take records `spokenText`, `spokenTextHash` and `lexiconHash`; changing the lexicon marks affected takes `stale`, and G2 refuses a take whose lexicon hash no longer matches.
- Missing keys, failed providers, missing local models and quota errors never fall back to another voice.

### Local runtime

The desktop app starts the bundled `voicebox-server` on an isolated loopback port and points the backend at it through `OPENSTUDIO_VOICEBOX_URL`. Its database, profiles, generated audio and models stay under the app userData directory. The backend never treats “installed but not healthy” as available.

Local models are not shipped in the app:

- Qwen3-TTS 0.6B (`qwen-tts-0.6B`) is downloaded by Voicebox only after explicit user consent (`POST /api/v1/voice/runtime/voicebox/model`).
- Whisper `ggml-small-q5_1.bin` (190,085,487 bytes, SHA256 `ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb`) is downloaded by the backend only after explicit consent (`POST /api/v1/voice/runtime/asr/model`).
- The ASR model is verified by size + SHA256 before use. Partial or corrupt models are `not_run` and G2 stays blocked.
- No synthesis call silently downloads a model; the UI must show the service, model and download authorization first.

Voicebox profile creation and sample upload:

- `POST /api/v1/voice/clones` requires `name`, `referenceText`, `filename`, `audioBase64` and `consent:true`.
- The sample is uploaded to local Voicebox only. OpenStudio does not send it to a cloud provider.
- A cloned profile appears in `/api/v1/voice/catalog` with `provider:"voicebox"`, `kind:"local-clone"`, `authSource:"local"`.
- Synthesis preflights the selected `qwen-tts-0.6B`/`1.7B` model. Missing or downloading models return `VOICEBOX_MODEL_MISSING` / `VOICEBOX_MODEL_DOWNLOADING` instead of silently downloading or switching providers.

### ASR and G2

Every new or imported take is checked locally:

1. FFmpeg converts the take to mono 16 kHz PCM WAV.
2. `whisper-cli` produces token offsets with `-ojf`.
3. The backend aligns the known script to ASR characters, writes `openstudio.words/2` JSON and a deterministic VTT.
4. CER and script coverage are stored on the take as `asrCer` and `asr`.
5. G2 requires an approved take, `asr.status === "pass"`, `asrCer <= 0.25`, coverage ≥ 0.5 and an existing timing file.

`asrCer` is nullable. A missing ASR runtime or model never writes a fake `0`; the take remains `not_run` and cannot be approved into G2. `timingSource` is `provider` when the provider supplied word timings, `asr` when local alignment supplied them, and `manual` otherwise.

Keys are read from environment variables first, then from `~/.openstudio/secrets.json` (mode `0600`). They never enter project files. Set `OPENSTUDIO_SECRETS_FILE` to relocate the vault.

Provider endpoints can be overridden for testing with `OPENSTUDIO_<PROVIDER>_URL`.

## Agent

The built-in Agent is provider-neutral and uses the OpenAI-compatible `/chat/completions` contract. Configure a local or remote endpoint in the desktop Agent panel, or with:

- `OPENSTUDIO_AGENT_BASE_URL`
- `OPENSTUDIO_AGENT_MODEL`
- `OPENSTUDIO_AGENT_API_KEY` (optional for local endpoints; also falls back to `OPENAI_API_KEY`)

`OPENAI_BASE_URL` and `OPENAI_MODEL` are accepted as fallbacks. Non-secret settings are stored in `~/.openstudio/agent.json`; the key uses the local secret vault. The Agent supports:

- `treatment` mode: preserve existing shot IDs, captions and reference bindings; adjust visual treatment and timing.
- `resegment` mode: create 1–12 new shots only when every shot provides `narration` and the concatenated narration covers the complete script exactly after whitespace normalization. Re-segmentation is blocked when shots are locked or audio is already attached.

Both modes return an isolated `agent` candidate; the Agent cannot accept, sign off, unlock shots, select a cover or publish. Missing configuration, provider errors, rewritten narration and invalid output fail explicitly.

Endpoints:

- `GET /api/v1/agent/config` returns the configured base URL/model and whether a key exists; it never returns the key.
- `PUT /api/v1/agent/config` stores base URL/model and optionally an API key.
- `GET /api/v1/projects/:id/agent/runs` returns recent run evidence.
- `POST /api/v1/projects/:id/agent/storyboard` runs the validated storyboard pass and creates an isolated `agent` candidate.

## Reference analysis

The first R2 slice accepts one 9:16 reference video up to 180 seconds:

- `POST /api/v1/projects/:id/reference/import` accepts raw `video/*` or `application/octet-stream` bytes; pass `x-openstudio-filename` and `?force=1` when replacing an existing source.
- `POST /api/v1/projects/:id/reference/analyze` runs cut detection, keyframe extraction, OCR and contact-sheet rendering.
- `GET /api/v1/projects/:id/reference` returns the source and analysis manifests.
- `GET /api/v1/projects/:id/reference/report` returns the analysis plus Markdown report.
- `POST /api/v1/projects/:id/reference/plan` maps the analyzed shots to a ShotSpec v2 candidate; `createCandidate:false` writes the plan only.
- `GET /api/v1/projects/:id/reference/plan` returns `reference/replica-plan.json`.
- `POST /api/v1/projects/:id/reference/compare` runs the machine fidelity gate and writes `reference/evidence/`, `reference/fidelity/latest.json` and `reference/fidelity/report.md`.
- `GET /api/v1/projects/:id/reference/fidelity` returns the current comparison and Owner signoff.
- `POST /api/v1/projects/:id/reference/signoff` records an Owner review binding the report hash, plan hash, candidate film hash, source hash and statement.

The analysis and plan stay outside the main film revision. They produce `reference/source.json`, `reference/reference.json`, `reference/keyframes/`, `reference/contact-sheet.png`, `reference/report.md` and `reference/replica-plan.json`. Reference shots carry a measured motion profile: energy, dominant direction, coherence, luma motion and cut/fade/dissolve detection. The replica candidate renders the mapped preset through the same deterministic `frame(t)` film page. A reference-origin candidate is accepted only after the comparison passes and the Owner signoff still binds the exact plan, candidate and current revision. Any new comparison clears the prior signoff. OCR uses a locally compiled macOS Vision helper cached under `~/.openstudio/cache/reference-vision`; no video, frame or transcript leaves the machine.

## Template drivers

The template layer is no longer just a catalog:

- `native:*` drivers inspect/plan/prepare a Look-based candidate over the current timeline.
- `openmotion:doc` accepts a `.md`/`.markdown` Motion.md document up to 2 MB and reads timing tables, `motion-demo` JSON blocks, parameters/presets, colors and motion vocabulary.
- Ready Motion.md documents can be saved into a content-addressed local template library (`om-<sha12>`), listed in the template catalog and reused by template ID with hash verification.
- Motion.md copy and timing are not imported as truth; project script, caption, shot IDs and timing stay authoritative.
- The OpenMotion document is mapped into the Native film as a visual template. OpenMotion runtime execution, protected packages and arbitrary `src/media` references remain unsupported.
- `motiongit:*` inspection/execution remains blocked until the official helper adapter exists.

Endpoints:

- `POST /api/v1/projects/:id/templates/inspect`
- `POST /api/v1/projects/:id/templates/plan`
- `POST /api/v1/projects/:id/templates/prepare`
- `POST /api/v1/projects/:id/custom-film` (html + timeline + asset files, driver metadata)
- `GET /api/v1/templates/library`
- `POST /api/v1/templates/library/import`
- `DELETE /api/v1/templates/library/:id`

Candidates carry `origin:"template"` and a `templateBinding` with template ID, adapter, plan hash and source hash. Preview uses the normal candidate film; rendering remains `after-acceptance`.

## Style packs

The style-pack registry distills method—not media—from three audited MIT repositories:

- `vibe-knowledge` (`andyhuo520`): 44 STYLE.md entries across 8 families, 6 storyboard mother templates.
- `vibe-knowledge-film` (`HeyChengC`): Canvas engine contract, visual grammar and the C/B worlds.
- `mg-styles-15` (`Vincentwei1021`): 15 motion-design styles, signature features, key techniques and the independent jury rubric.

Included: metadata, palette, typography notes, motion/camera grammar, best-fit subjects, avoid rules, quality checks and source attribution. Excluded: sample videos, stills, BGM, default voice references, fonts, reference-film subtitles/frames and `examples/info_C` / `examples/stim_B`.

Endpoints:

- `GET /api/v1/style-packs?q=&family=&source=&tier=&nativeLook=&limit=`
- `GET /api/v1/style-packs/:id`
- `POST /api/v1/style-packs/recommend` with `{ text, aspect, limit, templateId? }`
- `GET /api/v1/style-packs/storyboard-templates`
- `GET /api/v1/style-packs/storyboard-templates/:id`

Regenerate the checked-in catalog after changing the distillation rules:

```sh
OPENSTUDIO_STYLE_SOURCES=/path/to/parent npm run style-packs:import
```

The parent directory must contain the three source repositories. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for the full license boundary.

### Importing an external Canvas film

A user-provided page can enter the same deterministic pipeline if it exposes one of:

- `window.film = { frame(t), duration, width, height, ready }`
- `window.renderAt(t)` plus `window.DEMO = { width, height, fps, duration }`
- `window.seek(t)` plus `window.END`, `window.FPS`

Set `window.__ready = true` (or `window.READY = true`) after fonts and assets settle. Send the HTML, a matching timeline and any local asset files to `POST /api/v1/projects/:id/custom-film`; OpenStudio detects `canvas-renderAt` or `canvas-seek` as the driver. Absolute `/assets/...` and `/demos/...` URLs from upstream repositories must be rewritten to project-relative paths or inlined first. Imported pages always remain explicit user assets, pass through G4 stills and G5 render checks, and never grant Agent signoff or publish rights.

`POST /api/v1/custom-film/inspect` powers the desktop import workbench. It accepts a selected folder as `{ root, entry?, files: [{ path, base64 }] }`, then:

- finds `index.html` / `film.html` / the first HTML entry;
- detects `window.film.frame`, `window.renderAt` or `window.seek`;
- reads `window.DEMO`, `window.END`, `window.FPS` and `film.dur` for width/height/fps/duration;
- inlines local scripts, styles and `.json` fetches under 2 MB each;
- rewrites `/demos/<root>/`, `/assets/`, `/node_modules/` and quoted absolute paths;
- returns a self-contained `html`, normalized file list, inlined paths and explicit warnings.

The workbench then installs that report through the normal `custom-film` endpoint. Missing fonts or oversized dependencies are warnings, never silent success; the project still has to pass G4 stills, G5 render and G6 content gates.

## Run

```sh
npm install
npm run dev
```

Defaults:

- API: `http://127.0.0.1:4317/api/v1`
- projects: `~/.openstudio/projects`
- token: `dev-local-token`

Environment:

- `OPENSTUDIO_DATA_DIR`, `OPENSTUDIO_PORT`, `OPENSTUDIO_HOST`, `OPENSTUDIO_TOKEN`
- `OPENSTUDIO_CHROME` for a non-standard Chrome installation
- `OPENSTUDIO_VOICEBOX_URL` (desktop sets this automatically), `OPENSTUDIO_AVIARY_URL`
- `OPENSTUDIO_VOICEBOX_BIN`, `OPENSTUDIO_VOICEBOX_DATA_DIR`, `OPENSTUDIO_VOICEBOX_MODELS_DIR`, `OPENSTUDIO_VOICEBOX_LOG`
- `OPENSTUDIO_VOICEBOX_MODEL_SIZE` (`0.6B` default, `1.7B` optional)
- `OPENSTUDIO_WHISPER_BIN` / `OPENSTUDIO_ASR_BIN`, `OPENSTUDIO_ASR_MODELS_DIR`, `OPENSTUDIO_ASR_MODEL_URL`
- `OPENSTUDIO_ASR_MODEL=medium` selects the higher-accuracy `ggml-medium-q5_0` profile; the default is `small`
- `OPENSTUDIO_HF_ENDPOINT` (passed to the local Voicebox sidecar for Hugging Face mirrors)
- `OPENSTUDIO_VOICE_CATALOG`, `OPENSTUDIO_VOICES_PATH`
- `OPENSTUDIO_MOTIONGIT_PACKAGES`, `OPENSTUDIO_MOTIONGIT_HELPER`
- `OPENSTUDIO_COVER_AUTHOR` (author/series lock rendered on generated covers; default `让AI先试试`)
- `OPENSTUDIO_TASKS_FILE` (durable task journal; desktop defaults to Electron userData)
- `OPENSTUDIO_AGENT_BASE_URL`, `OPENSTUDIO_AGENT_MODEL`, `OPENSTUDIO_AGENT_API_KEY`
- `OPENSTUDIO_ALLOW_MOCK=1` only for development

Render prerequisites: Node 22+, Google Chrome, `ffmpeg` and `ffprobe`. Local voice prerequisites: pinned Voicebox sidecar, `whisper-cli` and their downloaded models. The desktop package supplies both binaries; models are downloaded separately.

`POST /api/v1/projects/:id/voice/takes/:takeId/asr` re-runs ASR against an existing take without changing the audio, timeline or revision. It writes refreshed CER, coverage and word timings; approvals remain an Owner action.

`GET /api/v1/projects/:id/preflight` reports gate/signoff/cover/prediction blockers plus platform aspect, duration and title constraints. It never signs, publishes or upgrades a blocked package to ready.

Freezing the script records its hash and title hash without changing the content revision, so an Owner may freeze the exact cut that was reviewed without invalidating the render, covers or prediction. The desktop app runs the matching gate immediately after each Owner action (freeze/G1, voice approve/G2, still review/G4, cover select/G7, final signoff/G8).

Machine-local proof scripts that depend on private narration, BGM, or media are intentionally excluded from this public repository.

## MCP

```sh
npm run build
OPENSTUDIO_DATA_DIR=~/.openstudio/projects npm run mcp
```

If the data directory contains exactly one project it is selected automatically; otherwise pass `projectId` or set `OPENSTUDIO_PROJECT_ID`.

## Test

```sh
npm run typecheck
npm run build
npm test
```

The suite covers stale revisions, candidate acceptance, human/Agent merge, conflicts, lock enforcement, undo, provider timings, missing-key failure, ASR alignment/CER/VTT, real Voicebox API-shape adapter behavior, explicit model/clone consent, built-in Agent generation/repair/locked-shot preservation/config secrecy, Native/OpenMotion template drivers, Motion.md parsing, content-addressed template library reuse and blocked-template boundaries, reference import/cut detection/Vision OCR/contact sheet, directional motion detection, reference-to-ShotSpec planning, native Look and motion ranking, machine fidelity evidence, Owner signoff gating, Chrome stills, FFmpeg render, preview review, five-template cover generation/lint/staleness, G0–G8, immutable predictions, script-change cascade and publish-package creation.

## Deliberate boundaries

- Reference analysis, structural candidate generation, preset-level motion replay, per-shot fidelity evidence, Owner signoff and the desktop comparison workspace are implemented. Bespoke easing-curve reconstruction, true optical-flow recreation and Motion.md recreation remain later R2 steps.
- The built-in Agent supports a validated exact-coverage re-segmentation pass in addition to treatment over existing shots. It now receives ranked-template, per-shot capacity and reference-structure context, and overflow copy is rejected for one repair attempt. Native code generation, repair-by-rendering and multi-step tool use remain later Agent milestones.
- The OpenMotion adapter is read-only Motion.md mapping to Native film. OpenMotion Studio/MCP runtime, template-to-video and reusable-template generation are not embedded yet.
- MotionGit protected packages are not unpacked or reverse-engineered. Only user-authorized external helper integration belongs in a future adapter.
- Browser-based performance collection, full cheat bump/learn-from/persona workflows and direct platform upload are not part of this backend.
- macOS Apple Silicon is the first target. Windows/Linux packaging is not implemented.

## ⚠️ When not to use it

- You need a hosted, multi-user cloud editor.
- You need unattended publishing or platform API upload.
- You need a general-purpose NLE or pixel-accurate reference clone; this is a gated production container, not an editor replacement.
- You cannot run Chrome and FFmpeg locally.

## 🙋 Who builds it

Built in public by [Anthony Han (@anthonyhann)](https://github.com/anthonyhann), alongside the desktop app and agent tooling. Issues with reproducible projects, evidence and redacted logs are the fastest way to improve it.

## Security

- Bind to loopback and use a per-launch token; never expose the backend to a LAN.
- Keep provider keys in the local secret store or process environment, never in the repository.
- Do not render untrusted HTML templates in a privileged context.
- Report vulnerabilities privately through [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).
