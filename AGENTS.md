# AGENTS.md

Instructions for AI coding agents working in `G-Account-Switcher`.

## Project Overview

G-Account Switcher is a zero-runtime-dependency, Manifest V3 browser extension for Chrome/Chromium and Firefox that assigns preferred Google accounts to individual Google services (and optionally a global default).

- **Runtime:** Plain ES modules in `src/` (no bundler or compile step).
- **Tooling:** Node.js 20+ (`node --test` for unit tests, `node build.js` for packaging, `@biomejs/biome` for lint/format).
- **Manifests:** `manifest.json` (Chrome) and `manifest.firefox.json` (Firefox).

## Git & Pull Request Workflow (Required)

- **Remotes:**
  - `origin`: `https://github.com/Kaushik-Paul/G-Account-Switcher.git` (the fork — target all PRs and merges here).
  - `upstream`: `https://github.com/zaxx-q/G-Account-Switcher.git` (upstream reference — never push directly to `upstream`).
- **Default branch:** `main` (tracks `origin/main`).
- **Small PRs only:** Never bundle a large multi-part feature or refactor into one giant PR. Break work into small, focused, reviewable PRs (one logical concern per PR: e.g., domain registry, state/account resolution, redirect engine, background wiring, popup UI, docs/packaging).
- **Self-merge each PR to `origin/main`:** For every slice of work:
  1. Start from the latest `main`:

     ```bash
     git checkout main && git pull origin main
     git checkout -b <type>/<short-slug>
     ```
  2. Implement only that focused slice and its unit tests.
  3. Run verification before pushing:

     ```bash
     npm test
     npm run build
     npx --yes @biomejs/biome check <modified-files>
     ```
  4. Push the branch to `origin`, open a PR against `Kaushik-Paul/G-Account-Switcher` `main`, and merge it yourself once checks pass:

     ```bash
     git push -u origin <branch>
     gh pr create --repo Kaushik-Paul/G-Account-Switcher --base main --fill
     gh pr merge <pr-number> --repo Kaushik-Paul/G-Account-Switcher --squash --delete-branch
     git checkout main && git pull origin main
     ```

- Never commit `plans/`, `dist/`, or `node_modules/` (already ignored in `.gitignore`).

## Codebase Map

| Path                          | Responsibility                                                                               | Browser APIs?     |
| ----------------------------- | -------------------------------------------------------------------------------------------- | ----------------- |
| `src/lib/constants.js`        | `GOOGLE_DOMAINS`, `getSiteKey()`, `STORAGE_DEFAULTS`, `STORAGE_KEYS`, sentinels              | No                |
| `src/lib/domains.js`          | Pure URL → domain entry matching (`isGoogleHost`, `pathMatchesPrefix`, `findMatchingDomain`) | No                |
| `src/lib/account-url.js`      | Pure read/rewrite of `/u/N/` and `authuser=N` (`extractAccount`, `buildAccountUrl`)          | No                |
| `src/lib/account-resolver.js` | Pure email-backed preferred account resolution & stale-index reconciliation                  | No                |
| `src/lib/parse-accounts.js`   | Pure `ListAccounts` parser and email-preserving merge                                        | No                |
| `src/lib/rules.js`            | `declarativeNetRequest` rule generation (`generateRules`) and serialized `applyRules()`      | Only `applyRules` |
| `src/lib/tab-state.js`        | Per-tab session state (sync, Default Only context, auth flows) in `chrome.storage.session`   | Yes               |
| `src/lib/proactive.js`        | Proactive mode bare-URL redirection and force-switch                                         | Yes               |
| `src/lib/default-only.js`     | Default Only mode tab-aware navigation, manual switch handling, and override reset           | Yes               |
| `src/lib/accounts.js`         | In-page `ListAccounts` fetch via `chrome.scripting.executeScript`                            | Yes               |
| `src/lib/storage.js`          | `chrome.storage.local` helpers (and legacy sync cleanup)                                     | Yes               |
| `src/background.js`           | MV3 service worker entry point, listeners, messaging, badge                                  | Yes               |
| `src/popup/`                  | Popup UI (`popup.html`, `popup.css`, `popup.js`)                                             | Yes               |
| `test/`                       | `node:test` unit tests + `test/helpers/chrome-mock.js`                                       | Mocked            |

## Architecture Invariants & Gotchas

1. **MV3 service worker lifecycle:** The worker suspends after ~30s idle. Register all `chrome.*` listeners synchronously at top level in `src/background.js`. Every listener must `await settingsReady` (and `await loadTabState()` when touching tab state) before acting. Never store critical cross-event state solely in memory.
2. **Storage:** Always use `chrome.storage.local` via `src/lib/storage.js` for persistent settings/accounts and `chrome.storage.session` via `src/lib/tab-state.js` for ephemeral per-tab state. Never write to `chrome.storage.sync`.
3. **Rule updates & RE2:** Always update DNR rules through `applyRules()` (serialized queue to avoid duplicate-ID races). DNR `regexFilter` uses RE2 — no lookarounds or backreferences. Keep priorities explicit (`tier + specificity`) so overlapping rules never tie.
4. **Manifest parity:** Keep `manifest.json`, `manifest.firefox.json`, and `package.json` versions identical, and keep shared permissions/host_permissions identical between both manifests. `test/config.test.js` asserts that `permissions` matches the exact `chrome.<api>` namespaces used in `src/`.
5. **Account identity & renumbering:** Google `authuser` / `/u/N/` indices are positional and shift when accounts are added/removed. Never hardcode personal emails, account indices, or user data. Resolve email-keyed preferences dynamically against detected accounts when available.
6. **Privacy & security:** No external servers, no telemetry, no reading/modifying auth cookie values, no Chrome sync modification, and minimum necessary permissions.
7. **Style:** Tabs for indentation, double quotes, trailing commas (`biome.json` / `.editorconfig`). Keep pure logic in `src/lib/` so it stays testable under plain Node.

## Verification Commands

```bash
npm test                                    # Run all node:test unit tests
npm run build                               # Validate + build dist/chrome, dist/firefox, and ZIPs
npm run check                               # Run tests then build
npx --yes @biomejs/biome check <files...>   # Lint & format check on touched files
```
