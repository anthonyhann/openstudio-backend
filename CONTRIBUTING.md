# Contributing to OpenStudio backend

Thanks for improving OpenStudio. This repository is the local production
engine; the desktop shell lives in
[openstudio-frontend](https://github.com/anthonyhann/openstudio-frontend).

By participating, you agree to the [Code of Conduct](CODE_OF_CONDUCT.md).
Security issues must follow [SECURITY.md](SECURITY.md), not a public issue.

## Development setup

Requirements:

- macOS on Apple Silicon for the supported desktop path.
- Node.js 22.18 or newer.
- Google Chrome.
- `ffmpeg` and `ffprobe` on `PATH`.

```sh
git clone https://github.com/anthonyhann/openstudio-backend.git
cd openstudio-backend
npm ci
npm run typecheck
npm run build
npm test
```

After changing a core Zod schema or exported route contract, regenerate the
checked-in OpenAPI snapshot and run the suite again:

```sh
npm run contract:export
npm test
```

Tests use mock providers where possible. Some integration tests exercise local
Chrome and FFmpeg; missing system tools should fail loudly rather than silently
switch providers.

## What not to commit

- `.env` files, API keys, tokens, certificates, signing identities, or keychains.
- Voicebox profiles, reference voice samples, generated takes, or ASR models.
- Project data, renders, exports, or user media.
- Machine-local absolute paths and personal documents.
- `node_modules/`, `dist/`, `coverage/`, logs, `voices.json`, or generated ISO
  artifacts. `openapi.json` is the intentional, reviewed contract snapshot and
  must be committed.

Use `.env.example` for variable names only. Redact secrets from logs and bug
reports.

## Code expectations

- Keep the project directory as the source of truth; do not add a hidden
  database-only state.
- Human and Agent writes must pass through the same operation gateway.
- New rendering or provider paths must fail explicitly, never silently fall
  back to a different provider.
- Any new cover template must retain deterministic HTML/CSS text rendering,
  safe-area checks, evidence provenance, and G7 ownership rules.
- Add or update tests for changed behavior. Security-sensitive paths need a
  negative test.

## Pull requests

1. Open an issue for behavior changes or new providers.
2. Create a focused branch.
3. Run `npm run typecheck`, `npm run build`, and `npm test`.
4. Describe the change, tests, security impact, and any migration notes.
5. Do not commit generated artifacts or secrets.

Commits should be clear and scoped. Conventional Commit prefixes are welcome
but not required.

## License

Contributions are accepted under the repository's MIT License.
