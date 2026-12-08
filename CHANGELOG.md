# Changelog

## Unreleased

### Added

- AI short-film diagnosis: import a film, detect shots, measure motion/OCR/layout, analyze loudness/silence and speech rate, merge rule and optional Agent semantic findings, bind every fix to a shot and time range, select the first three fixes, and export PDF/PPTX/MP3 from the same report.
- Diagnosis exports now keep every finding and paginate long shot ledgers; portrait contact sheets preserve the source aspect ratio. `analyzer.asrStatus`/`asrError` expose skipped or failed speech transcription instead of silently claiming a full audio review.
- Diagnostic evidence: keyframes, contact sheet, transcript/VTT, audio metrics, execution plan and explicit export status.
- API contract `2026-12-08.1`; PPTX export uses `pptxgenjs` with an audited `image-size` override.

## 0.1.0 — 2026-12-07

First public beta of the OpenStudio local production engine.

### Added

- Project container, operation gateway, candidates, embedded history, locks, undo and human signoff.
- Script freeze, ShotSpec v1/v2, template retrieval/ranking, hard capacity filters and auto-fit.
- Native Look templates, constrained Native Shot DSL and Agent storyboard/native-shot generation.
- Local Voicebox cloning, OpenFilm provider voices, ASR alignment, pronunciation lexicon and CER checks.
- Deterministic Chrome/FFmpeg rendering, multi-track audio, render checks and G0–G8 evidence.
- Cover candidates, platform variants, family publish packages and content predictions.
- Reference analysis, replica plans, motion/layout structure reports and fidelity signoff.
- 61 audited style packs and six knowledge-storyboard mother templates, with style-aware template ranking and deterministic native fallback.
- Canvas import inspection for `window.renderAt(t)` / `window.seek(t)` / `window.film.frame(t)` projects.
- Read-only loopback project server for custom-film rendering, without broad file-access flags.
- OpenAPI contract `2026-12-07.4`, MCP read/candidate tools and 74 backend tests.

### License boundaries

- Third-party style metadata is distilled under MIT with attribution in `THIRD_PARTY_NOTICES.md`.
- No sample videos, stills, BGM, voice references, fonts or reference-film frames are redistributed.
