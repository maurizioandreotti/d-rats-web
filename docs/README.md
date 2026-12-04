# Documentation — D-RATS Web

| Document | Purpose |
|----------|---------|
| [`architecture.md`](architecture.md) | System architecture: layers, engine, stores, UI flows, PWA |
| [`protocols.md`](protocols.md) | Wire formats: DDT2, control, chat, file, RPC, GPS, ratflector |
| [`api-reference.md`](api-reference.md) | Symbol-level API (engine, stores, hooks, components) |
| [`development.md`](development.md) | Setup, scripts, structure, conventions |
| [`deployment.md`](deployment.md) | Build, PWA install, static hosting, bridge |
| [`testing.md`](testing.md) | Vitest layout, patterns, manual radio tests, CI |
| [`../CONTRIBUTING.md`](../CONTRIBUTING.md) | Contribution rules & PR checklist |
| [`../SECURITY.md`](../SECURITY.md) | Reporting, threat model, deployment hardening |
| [`../CHANGELOG.md`](../CHANGELOG.md) | Release history |
| [`wiki/index.md`](wiki/index.md) | User wiki: features, radio setup, technical, troubleshooting |

User-facing wiki pages live under `wiki/`; developer docs live alongside them here so both are versioned together. Only the `wiki/` pages are part of the app: `src/components/WikiPanel.tsx` embeds those six, because they are the pages a field machine needs without network. The developer pages are read here or on GitHub, not inside the app — and since the repo is private, the GitHub links only open for the maintainer's logged-in session.
