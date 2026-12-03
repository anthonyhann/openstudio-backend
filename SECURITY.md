# Security Policy

## Supported versions

OpenStudio is currently beta software. Security fixes are applied to the latest
`0.1.x` release and the `main` branch. Older snapshots are not supported.

## Report a vulnerability

Do not open a public issue for a suspected vulnerability. Use GitHub's private
vulnerability reporting:

<https://github.com/anthonyhann/openstudio-backend/security/advisories/new>

Include:

- The affected version and `contractVersion`.
- Operating system and installation type.
- Reproduction steps or a minimal proof of concept.
- Impact and whether user data, credentials, local files, or network access are
  involved.

Do not include real provider keys, Voicebox profiles, private voice samples,
project media, or personal data in the report. Use redacted examples.

## Security boundaries

- The backend binds to loopback and uses a per-launch local bearer token.
- Provider keys and signing material are never stored in project files or Git.
- The renderer never receives provider secrets.
- Agents may propose candidates but cannot sign gates, approve their own work,
  select a final cover, or publish.
- Publishing creates a local package; uploading remains a manual owner action.
- Local voice profiles, model caches, reference audio, renders, and project data
  stay outside the repository.
- HTML/CSS cover rendering is treated as local trusted code; do not render
  untrusted templates or user-supplied HTML in a privileged context.

## Disclosure

We aim to acknowledge reports within 3 business days and provide a triage
decision within 7 business days. Please allow a reasonable remediation window
before public disclosure.
