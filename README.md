# G-Account Switcher

A lightweight Manifest V3 browser extension for **Chrome, other Chromium-based browsers (Edge, Brave) and Firefox** that lets you assign specific Google accounts to individual Google services — Gmail, YouTube, Drive, Docs, Calendar, AI Studio, Gemini, Gemini Notebook (NotebookLM), Firebase, Google Ads, Analytics, and 30+ more. Optionally set a global default across all services.

## How It Works

Google identifies accounts by a numeric index (0, 1, 2, ...) in URLs via two patterns:

| Pattern                      | Example                        | Services                                                                                                                                                                                                                 |
| ---------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Path-based** `/u/X/`       | `mail.google.com/mail/u/1/`    | Gmail, Drive (folders), Calendar, Contacts, Keep, Chat, Tasks, Photos, Groups, Gemini, AI Studio, Admin Console, My Account, Google One, Notifications, Translate                                                         |
| **Query-based** `authuser=X` | `google.com/search?authuser=1` | Search, Maps, AI Mode, Cloud Console, Docs, Sheets, Slides, Forms, Drawings, YouTube (+ Studio), Drive (file links), Meet, NotebookLM, Play Store, Analytics, Tag Manager, Looker Studio, Search Console, Ads, AdSense, AdMob, Firebase |

This extension supports two redirection strategies depending on the selected mode (details in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)):

1. **`declarativeNetRequest`** (Proactive & Passive modes) — Rewrites `/u/X/` and `authuser=X` in URLs **before** the HTTP request is made. Zero flicker, zero double-loading.
2. **Tab-aware navigation** (Proactive & Default Only modes) — Applies your preferred account to bare Google URLs in a tab. In **Default Only** mode, network-level DNR rules are disabled so Google's native account switcher and explicitly targeted URLs are never overridden.

### Per-Site First

By default, the extension only activates based on **specific per-site configurations**. The global default account is optional and disabled on fresh installs. This means:

- **No redirects** until you explicitly configure a site or enable the global default
- Each Google service can use a **different account** independently
- The global default acts as a **fallback** for unconfigured sites (when enabled)

## Features

- **Per-site account settings** — Assign a specific account (e.g., Account A for Google Cloud Console), **↻ Last used** (remember whichever account you last switched to on that site only, e.g., `docs.google.com`), or **Off** to individual services. Setting `docs.google.com` covers Docs, Sheets, Slides, Forms, and Drawings together while still allowing per-app overrides (`docs.google.com/spreadsheets`, etc.)
- **Icon-based account selector** — Current site panel shows clickable account avatars with profile pictures, index badges, and labels for quick switching
- **Optional global default** — When enabled, unconfigured sites fall back to a single default account
- **Auto-detect accounts** — Discovers logged-in account emails, names, and profile pictures via Google's ListAccounts endpoint
- **Profile pictures** — Popup shows account avatars with initials fallback across all sections
- **Inline editing** — Change site account assignments directly in the site settings list without deleting and re-adding
- **Auto-refresh** — Current tab automatically refreshes after switching accounts for immediate effect
- **Automatic account sync** — Refreshes the account list when you sign in or out of Google
- **Fast detection** — Reuses an open Google/YouTube tab; if you click **Detect** with none open, a short-lived background tab is used and closed again
- **Manual account management** — Add accounts with custom labels (Work, Personal, etc.). Labels follow the account's e-mail address, so they stay with the right account when Google renumbers your accounts
- **gmail.com redirect** — `gmail.com` and `www.gmail.com` are redirected to `mail.google.com/mail/u/X/`
- **Per-site disable** — Disable redirection entirely for specific sites
- **Three modes:**
  - **Proactive** (default) — Forces configured account on ALL matching Google URLs, even bare ones
  - **Passive** — Only rewrites URLs that already have `/u/X/` or `authuser=X`
  - **Default Only** — Automatically opens Google services using your preferred account while respecting subsequent manual account changes (via Google's native account switcher) and explicitly targeted URLs. Includes a **Reset override** button in the popup to return an overridden tab to its preferred account.
- **Email-backed preference tracking** — Saved per-site and global preferences store the chosen account's email alongside its index, so preferences automatically follow the right account if Google renumbers accounts after sign-in/out and skip redirection if the preferred account is signed out
- **Dark / Light theme** — Automatically matches your system or browser color scheme via `prefers-color-scheme`
- **Per-tab redirect tracking** — Proactive redirects only fire on first visit to a domain in each tab, so you don't lose progress on YouTube, Play Store, Docs and similar services
- **30+ Google domains covered** — Including all Workspace, Developer, Ads, and AI services. Sub-service disambiguation for Maps and AI mode on `www.google.com`, and all Docs suite services on `docs.google.com`
- **Near-zero performance impact** — Account rewriting happens in the browser's network layer, not in JavaScript
- **Local-only settings** — Your settings and account list stay in this browser and are not synced to other devices. If you used a version before 3.3.0, settings start fresh after updating: pick your accounts again (**Detect** re-fetches the account list)

## Installation

### Firefox

Install directly from [Firefox Add-ons (AMO)](https://addons.mozilla.org/en-US/firefox/addon/g-account-switcher/).

For manual/development loading:

1. Clone or download this repository
2. Run `node build.js`
3. Open `about:debugging#/runtime/this-firefox`
4. Click "Load Temporary Add-on..."
5. Select `dist/firefox/manifest.json`

### Chrome / Edge / Brave (Unpacked)

1. Clone or download this repository
2. Run `node build.js` (or use the `dist/chrome/` folder)
3. Open `chrome://extensions/`
4. Enable "Developer mode"
5. Click "Load unpacked" → select the `dist/chrome/` folder

### Browser support

| Browser               | Minimum version | Manifest used           |
| --------------------- | --------------- | ----------------------- |
| Chrome / Edge / Brave | 102             | `manifest.json`         |
| Firefox               | 142             | `manifest.firefox.json` |

## Usage

1. Click the extension icon in the toolbar
2. Click **🔍 Detect** to auto-discover your logged-in Google accounts (with profile pictures)
3. Navigate to a Google site — the **Current Site** panel appears with clickable account avatars
4. Click an avatar to assign that account to the current site — the page auto-refreshes
5. Configure additional sites via the **Site Settings** section (click **+ Add** to pick a site and account — including **↻ Last used (remember per-site)** — or use inline editing):
   - **Pin a site to a fixed account:** e.g. add `console.cloud.google.com` → **Account A** so Google Cloud Console opens in Account A even when your Global Default is Account B.
   - **Remember last switched account per site:** e.g. add `docs.google.com` → **↻ Last used (remember per-site)** so switching accounts on Docs/Sheets/Slides remembers that account for future Docs tabs without affecting other sites.
6. (Optional) Expand the **Global Default** section and enable it to set a fallback account for all unconfigured sites
7. Choose between **Proactive**, **Passive**, and **Default Only** mode at the bottom of the popup:
   - Choose **Default Only** if you keep one Google account connected to Chrome Sync (Account A) and want YouTube, Google One, Gmail, or **any** Google service to open with a different preferred account (Account B) by default **without** blocking manual switches back to Account A via Google's native account switcher. Enable **Global Default** with Account B so every Google site (including unlisted `*.google.com` services and fresh-tab `/u/0/` redirects) opens on Account B on first visit.
   - If you temporarily switch accounts in a tab while in **Default Only** mode, open the popup and click **Reset override** to jump that tab back to its configured preferred account.

## Permissions

| Permission                                                   | Why                                                                                              |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `storage`                                                    | Save account settings and preferences; keep per-tab redirect state for the browser session       |
| `tabs`                                                       | Detect bare Google URLs for proactive mode; find existing Google tabs for fast account detection |
| `scripting`                                                  | Inject account detection fetch into a Google tab (required for first-party cookie access)        |
| `declarativeNetRequest`                                      | Rewrite `/u/X/` and `authuser=X` pre-request                                                     |
| `cookies`                                                    | Monitor Google auth cookie changes to auto-refresh the account list on sign-in/out               |
| `host_permissions: *.google.com, *.youtube.com, *.gmail.com` | Match and redirect Google service URLs                                                           |

## Covered Services

**Workspace:** Gmail, Google Drive, Google Docs, Sheets, Slides, Drawings, Google Calendar, Google Contacts, Google Keep, Google Tasks, Google Chat, Google Meet, Google Groups, Google Forms.

**AI:** Gemini, Google AI Studio, Gemini Notebook (NotebookLM), Google AI Mode (Search with `udm=50`).

**Developer & Cloud:** Google Cloud Console, Firebase Console, Google Tag Manager, Looker Studio, Google Search Console.

**Ads & Monetization:** Google Ads, AdSense, AdMob.

**Other:** YouTube, YouTube Studio, Google Search, Google Maps, Google Photos, Google Translate, Google Play Store, Google Admin Console, My Account, Google One, Google Analytics, Google Notifications.

**Excluded:**

- `accounts.google.com` — Login/logout flows are never modified.
- `music.youtube.com` — YouTube Music uses cookie-based sessions and does not support `authuser` parameter switching.

**Special Redirects:**

- `gmail.com` / `www.gmail.com` → `mail.google.com/mail/u/X/`

## Known Limitations

- **Shared Google session cookies across tabs (especially YouTube):** Within a single Chrome profile, Google services such as YouTube store the active session in profile-wide cookies rather than isolating each tab. In **Default Only** mode, the extension tracks each tab independently (`chrome.storage.session`) and never forces a manually switched tab back to the default, and opening a fresh tab applies your preferred default account. However, Google's own cookie update from one tab can affect subsequent page loads in another open YouTube tab. Strict per-tab cookie isolation is not possible within a single Chrome profile without modifying authentication cookies (which this extension intentionally does not do).
- **Direct navigation vs. server redirects:** In **Default Only** mode, network-level DNR rules are intentionally turned off so explicit `/u/N/` and `authuser=N` URLs from native switchers are respected. Bare URLs (`youtube.com`, `one.google.com`, `gmail.com`, `mail.google.com/`, etc.) redirect once on initial navigation via `chrome.tabs.onUpdated`, which causes a brief redirect on that first load.
- **Chrome Sync:** The extension never touches Chrome Sync, Chrome's browser profile account, `chrome.storage.sync`, or Google auth cookie values.

## Manual Verification Checklist (Two-Account Chrome Profile)

Automated unit tests cover URL matching, email-based resolution, loop prevention, tab context persistence, DNR toggling, and background worker routing, but real two-account Google session behavior should be verified manually in Chrome:

1. Build and load `dist/chrome/` via `chrome://extensions/` (**Developer mode** → **Load unpacked**).
2. Keep Chrome Sync signed into Account A and sign into Account B as a secondary Google web account in the same profile.
3. Click **🔍 Detect**, assign Account B to YouTube, Google One, and Gmail, and select **Default Only** mode.
4. Verify:
   - Chrome Sync settings remain connected to Account A.
   - Opening `youtube.com`, a direct YouTube video link, `one.google.com`, and `mail.google.com` in fresh tabs opens Account B.
   - Switching to Account A via YouTube's native account switcher stays on Account A across subsequent video clicks, searches, reloads, and back/forward navigation.
   - Switching back to Account B via the native switcher or clicking **Reset override** in the popup returns to Account B.
   - After letting the MV3 service worker go idle (~35s), navigating in the overridden tab still respects the manual selection.
   - Switching modes back to **Proactive** and **Passive** preserves their existing behavior.

## Maintaining This Fork & Syncing Upstream

This repository tracks `origin` (your fork) and `upstream` (`https://github.com/zaxx-q/G-Account-Switcher.git`):

```bash
git fetch upstream
git checkout main
git pull origin main
git checkout -b chore/sync-upstream
git merge upstream/main   # resolve any conflicts, then test
npm run check
```

## Contributing

Build, test and release instructions are in [CONTRIBUTING.md](CONTRIBUTING.md); how the extension works internally is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Privacy

The extension has no server, analytics or telemetry. Its only network request is Google's own `ListAccounts` endpoint, fetched from inside a Google page with your existing session. See [PRIVACY.md](PRIVACY.md) for what is stored and why each permission is needed.

## License

[MIT](LICENSE)
