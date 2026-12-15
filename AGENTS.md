# Agent notes — private-bookshelf

These rules apply to every agent working in this repository. `HANDOFF.md` and
`docs/design.md` are the authoritative context; this file is the short red-line
checklist to read before making changes.

## Project shape

- Private, self-hosted bookshelf. Books, users, reading progress, character
  analysis and TTS usage live on the user's own server. Clients speak **only**
  this system's own API.
- `server/` — own thin backend (Auth / Books / Users+ACL / Analysis / TTS).
- `client/` — Reader-only fork of `hehetoshang/readest-reader`, vendored at
  pinned commit `ab068bd8afcaadd757a2ca4f724113a4b1067ba2` (P2 Step 1).
  Its three vendor subtrees are **ordinary directories**, not gitlinks; run
  `client/PROVENANCE.md` for the locked commits, licenses and the differences
  from the early design notes. Never run `git submodule` inside `client/`.
- The own-protocol adapter lives at
  `client/apps/readest-app/src/services/privateBookshelf/`; the usable shelf /
  reading pages are `src/pages/{index,read}.moke.tsx` (static export served
  from `scripts/serve-reader.mjs`). `src/components/privateBookshelf/ChapterFoliateView.tsx`
  renders server chapter text through the vendored foliate paginator; its heavy
  imports MUST stay dynamic (foliate `view.js` registers a custom element at
  module scope and would break static prerender).
- `PrivateBookshelfTTSClient` is a full `TTSClient`; it can be injected into
  upstream `TTSController` only via the explicit opt-in in
  `services/privateBookshelf/registerTTSClient.ts`. Never auto-register it at
  import time: the upstream Edge/Native/WebSpeech chain must stay unchanged
  unless a caller opts in.
- Own-protocol contract: `client/contract/private-bookshelf.v1.json`. Upstream
  files are left untouched except the changes enumerated in
  `client/PROVENANCE.md` (Edge token redaction, disabled settings tabs, page
  list in the contract test, default route, minimal TTSController injection).
- Browser clients are served cross-origin from the API: `PBS_CORS_ORIGINS`
  must be an explicit comma-separated list of exact http(s) origins. Never
  use a wildcard; the client uses `Authorization`, not cookies.
- `/api/tts/speak` must never be auto-retried by clients (double provider
  budget). Only idempotent GETs are eligible for bounded retry. Offline book
  caching is deliberately out of scope: the visible-book set and ACL must stay
  authoritative on the server.
- Audit logs are metadata-only (no book text, passwords, tokens or provider
  keys). Backups use `server/scripts/backup.mjs` and are written to the
  gitignored `backups/` directory. See `docs/deployment.md`.
- Sessions are SQLite-backed and store ONLY SHA-256 token hashes. Refresh
  tokens are single-use with family revocation on replay. Never log plaintext
  tokens or add an in-memory-only session path. `GET /api/health` must stay
  public and config-free.
- CI (`.github/workflows/ci.yml`) is local verification only: no deploy step,
  no production contact, no book-source/model/media downloads. The `e2e` job
  runs five Playwright scripts via `tests/e2e/_launch.mjs`; locally they use
  system Chrome, CI sets `PBS_E2E_CHANNEL=chromium`. Run
  `node scripts/scan-hygiene.mjs` before any commit.
- `Dockerfile.server`, `client/Dockerfile.static`, `docker-compose.yml`,
  `deploy/nginx.example.conf` and `.dockerignore` are LOCAL build/documentation
  artifacts: never bake credentials into an image, never publish the API port
  directly. Use the managed test-site workflow below. The only environment is
  the owner's development/test site. There is no production instance or other
  user cohort. Enable new playback functionality site-wide without account
  allowlists. Replace superseded code and delete unused paths. Do not retain
  duplicate implementations for compatibility or rollback. Use Git history
  for code rollback and preserve runtime data backups. `docs/decisions.md` holds the
  closed decisions (offline cache, upstream cleanup, playback chain, Tauri);
  `docs/RELEASE_CHECKLIST.md` is the single handoff list for human-only items.
- Keep deployment settings outside Git. Bind containers to loopback and use a TLS reverse proxy.
- Decisions and phase plan: `docs/design.md` §2 and §9. Start here:
  `HANDOFF.md`.

## License — hard rule

- The **entire work is AGPL-3.0-only** (`LICENSE`). Never describe it as MIT,
  dual-licensed or "can be closed-source later"; never add a second license to
  AGPL-derived files.
- Upstream code copyright stays with Bilingify LLC / Readest contributors and
  the respective third-party authors. Do not claim ownership of upstream code.
- New third-party code requires an entry in `NOTICE.md` (source, license,
  commit/version, copyright) **before** it is copied in. Any upstream update
  must also refresh `client/PROVENANCE.md` and re-verify the three vendor
  LICENSE files at their locked commits.
- AGPL §13: any network-interacting build must expose a clear "Source" link
  pointing at this repository (see `README.md` and `GET /api/capabilities`).

## Never commit (see `.gitignore`)

- Secrets, credentials, subscription URLs, `.env` files, TTS provider keys,
  `tokens.json`, `usage.jsonl`, `SECRETS.sha256`.
- Book-source rules / subscriptions, example books, copyrighted books, covers,
  fonts, sample audio, model weights, real user data.
- Build output, dependency directories, caches, `__pycache__`, databases and
  runtime state (`books/`, `data/`, `covers/`, `state/`).
- `.env.example` is the only allowed env template; it must contain placeholders
  only, never real values.

## Architecture boundaries

- **Clients never see TTS internals**: no endpoint, provider key, model path,
  reader token or raw `voiceName` from a provider in any API response. Voices are
  exposed as sanitized catalog entries (`id`, `label`, `language`, `gender`,
  `provider`, `formats`, `enabled`).
- `/api/tts/speak` with a `book_id` must call `canRead(user, book)` first.
  Analysis results are cached per book but every read still passes through ACL;
  "globally effective" does NOT mean "globally readable".
- One shared ACL layer (`visibleBooks` / `canRead`) for lists, detail, chapters,
  covers, analysis, cast and synthesis. Never filter only in the UI. Admin CRUD
  endpoints under `/api/admin/{books,users}` are a separate management view:
  they must stay `requireAdmin`-gated, write audit entries, invalidate the
  per-book analysis cache on `content_hash` change, and never alter reader ACL
  semantics. Never add book-source/subscription fields to admin input.
- No "custom TTS service" form, no third-party reader config generation, no
  reader-token distribution, no import into 爱阅记 / 阅读 / 源阅读.
- Character analysis, segmentation and alias normalization belong to a
  **server-side** worker behind an `Analyzer` interface with an
  `analyzer_version` cache key. No prompts, models or analysis SDKs in clients.
  The current analyzer is the deterministic `rules-1` rule baseline; the
  client's `multiVoiceQueue.ts` only maps server segments + per-user cast onto
  a serial playback plan. Bump `PBS_ANALYZER_VERSION` when replacing it.
- Legado upstream adapters (if ever) live in a separate private module, off by
  default, and **zero references** in the open-source main repo, CI and README.

## Frontend components — hard rule

- Use components from the frontend libraries already adopted by this project.
  Meet project needs through library options, composition and theming first.
- Handwritten components are prohibited unless the adopted libraries cannot
  meet a specific functional or visual requirement.

## Workflow conventions

- Reply in Chinese (中文). Code, identifiers, paths, commands and logs stay
  verbatim.
- Check open pull requests and remote changes before development and publishing.
- Review contributions for privacy, licensing, regressions and CI results.
- **Do not `git commit`** unless the user explicitly asks.
- Toolchain: Node >= 20.9 (dev machine has Node 24 with native TS type
  stripping, `node:sqlite`, `node:test`). `readest-reader` requires pnpm 11.1.1
  and Rust 1.88+ for the Tauri crate; Web/PWA path does not need Rust.
