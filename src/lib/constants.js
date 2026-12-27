/**
 * Google domain configuration.
 *
 * Each domain entry specifies:
 *   - type: 'path' (uses /u/X/) or 'query' (uses authuser=X) or 'excluded'
 *   - pathPrefix: where /u/X/ appears in the URL path (for path-type)
 *   - queryMatch: (optional) { key, value } — requires a specific query parameter
 *     for this entry to match (e.g., { key: 'udm', value: '50' } for AI mode).
 *     Entries with queryMatch take precedence over generic entries for the same host.
 *   - siteKey: (optional) custom key for siteSettings storage when multiple entries
 *     share the same host (e.g., 'www.google.com/maps', 'www.google.com/ai').
 *   - stripsParam: (optional, informational) true if the site strips the
 *     authuser= parameter from the URL after reading it (e.g., YouTube, Play
 *     Store, Docs). Nothing branches on it: every site gets the same per-tab
 *     anti-loop tracking (see tab-state.js), which is what copes with this.
 *
 * Based on real-world URL patterns:
 *   https://mail.google.com/mail/u/1/
 *   https://aistudio.google.com/u/3/prompts/new_chat
 *   https://gemini.google.com/u/3/app
 *   https://docs.google.com/document/u/3/
 *   https://photos.google.com/u/3/
 *   https://www.google.com/maps?authuser=1
 *   https://www.google.com/search?q=test&authuser=3
 *   https://www.google.com/search?q=test&udm=50&authuser=2  (AI mode)
 *   https://docs.google.com/forms/d/e/1FA.../viewform?authuser=1
 *   https://meet.google.com/meet/ccx-hyqb-nse?pli=1&authuser=2
 */

// Domains where /u/X/ appears right after a known path segment
// e.g., mail.google.com/mail/u/0/  → pathPrefix = '/mail'
//       docs.google.com/document/u/0/ → pathPrefix = '/document'
export const GOOGLE_DOMAINS = [
	// ── Path-based domains (/u/X/ in path) ──

	// Gmail & Workspace
	{ host: "mail.google.com", type: "path", pathPrefix: "/mail" },
	{ host: "drive.google.com", type: "path", pathPrefix: "/drive" },
	// Google Drive file viewer uses ?authuser=X (strips it after reading, like Google Docs)
	{
		host: "drive.google.com",
		type: "query",
		pathPrefix: "/file",
		stripsParam: true,
	},
	{ host: "calendar.google.com", type: "path", pathPrefix: "/calendar" },
	{ host: "contacts.google.com", type: "path", pathPrefix: "" },
	{ host: "keep.google.com", type: "path", pathPrefix: "" },
	{ host: "chat.google.com", type: "path", pathPrefix: "" },
	{ host: "tasks.google.com", type: "path", pathPrefix: "" },
	{ host: "photos.google.com", type: "path", pathPrefix: "" },
	{ host: "groups.google.com", type: "path", pathPrefix: "" },

	// Admin & Account
	{ host: "myaccount.google.com", type: "path", pathPrefix: "" },
	{ host: "one.google.com", type: "path", pathPrefix: "" },
	{ host: "admin.google.com", type: "path", pathPrefix: "" },
	{ host: "notifications.google.com", type: "path", pathPrefix: "" },

	// Communication
	// Google Meet identifies the account with ?authuser=X on every URL (the
	// home page and meeting links alike), not with /u/X/
	{ host: "meet.google.com", type: "query" },

	// AI / ML
	{ host: "aistudio.google.com", type: "path", pathPrefix: "" },
	{ host: "gemini.google.com", type: "path", pathPrefix: "" },

	// Developer & Cloud (uses ?authuser=X in query string)
	{ host: "cloud.google.com", type: "query" },
	{ host: "console.cloud.google.com", type: "query" },

	// Play Store (uses ?authuser=X, strips it after load like YouTube)
	{ host: "play.google.com", type: "query", stripsParam: true },

	// Google Docs suite — each service uses ?authuser=X (strips it after reading).
	// Each gets its own siteKey for independent per-site account settings.
	{
		host: "docs.google.com",
		type: "query",
		pathPrefix: "/document",
		siteKey: "docs.google.com/document",
		stripsParam: true,
	},
	{
		host: "docs.google.com",
		type: "query",
		pathPrefix: "/spreadsheets",
		siteKey: "docs.google.com/spreadsheets",
		stripsParam: true,
	},
	{
		host: "docs.google.com",
		type: "query",
		pathPrefix: "/presentation",
		siteKey: "docs.google.com/presentation",
		stripsParam: true,
	},
	{
		host: "docs.google.com",
		type: "query",
		pathPrefix: "/forms",
		siteKey: "docs.google.com/forms",
		stripsParam: true,
	},
	{
		host: "docs.google.com",
		type: "query",
		pathPrefix: "/drawings",
		siteKey: "docs.google.com/drawings",
		stripsParam: true,
	},
	{ host: "docs.google.com", type: "path", pathPrefix: "" }, // Docs homepage fallback (supports /u/X/)

	// ── Query-based domains (authuser=X in query string) ──

	// AI mode (identified by udm=50 query param; must come before generic www.google.com)
	{
		host: "www.google.com",
		type: "query",
		queryMatch: { key: "udm", value: "50" },
		siteKey: "www.google.com/aimode",
	},

	// Maps (must come before the generic www.google.com entry)
	{
		host: "www.google.com",
		type: "query",
		pathPrefix: "/maps",
		siteKey: "www.google.com/maps",
	},

	// Search & other www.google.com services
	{ host: "www.google.com", type: "query" },

	// YouTube (strips authuser= after reading it into session cookies)
	{ host: "www.youtube.com", type: "query", stripsParam: true },
	{ host: "studio.youtube.com", type: "query", stripsParam: true },

	// Gemini Notebook / NotebookLM
	{ host: "notebook.google.com", type: "query" },
	{ host: "notebooklm.google.com", type: "query" },

	// Analytics & Marketing
	{ host: "analytics.google.com", type: "query" },
	{ host: "tagmanager.google.com", type: "query" },
	{ host: "lookerstudio.google.com", type: "query" },
	{ host: "search.google.com", type: "query", pathPrefix: "/search-console" },

	// Ads & Monetization
	{ host: "ads.google.com", type: "query" },
	{ host: "adsense.google.com", type: "query" },
	{ host: "admob.google.com", type: "query" },

	// Developer
	{ host: "console.firebase.google.com", type: "query" },

	// Other
	{ host: "translate.google.com", type: "path", pathPrefix: "" },

	// ── Excluded — never rewrite ──
	{ host: "music.youtube.com", type: "excluded" }, // Cookie-based session, doesn't support authuser
	{ host: "accounts.google.com", type: "excluded" }, // Login flows — must not interfere
];

/**
 * Get the site-settings key for a domain entry.
 *
 * Most domains use just `domain.host` as the key. Domains that share a host
 * but need independent settings (e.g., Maps vs Search on www.google.com)
 * use an explicit `siteKey` property to disambiguate.
 *
 * @param {Object} domain - A GOOGLE_DOMAINS entry
 * @returns {string} The key used in siteSettings storage
 */
export function getSiteKey(domain) {
	return domain.siteKey || domain.host;
}

/**
 * Supported redirection modes.
 */
export const MODES = {
	PROACTIVE: "proactive",
	PASSIVE: "passive",
	DEFAULT_ONLY: "default-only",
};

/**
 * Default storage values.
 */
export const STORAGE_DEFAULTS = {
	enabled: true,
	mode: MODES.PROACTIVE, // 'proactive', 'passive', or 'default-only'
	defaultAccount: 0,
	defaultAccountEmail: "",
	globalAccountEnabled: false, // Global default is OFF by default (per-site first)
	accounts: [], // [{ index: 0, email: '', label: '' }, ...]
	siteSettings: {}, // { 'www.youtube.com': 2, 'mail.google.com': 0, ... }
	siteAccountEmails: {}, // { 'www.youtube.com': 'user@example.com', ... }
	siteLastUsedAccounts: {}, // { 'docs.google.com': { index: 2, email: 'user@example.com' }, ... }
};

/**
 * Storage keys enum.
 */
export const STORAGE_KEYS = {
	ENABLED: "enabled",
	MODE: "mode",
	DEFAULT_ACCOUNT: "defaultAccount",
	DEFAULT_ACCOUNT_EMAIL: "defaultAccountEmail",
	GLOBAL_ACCOUNT_ENABLED: "globalAccountEnabled",
	ACCOUNTS: "accounts",
	SITE_SETTINGS: "siteSettings",
	SITE_ACCOUNT_EMAILS: "siteAccountEmails",
	SITE_LAST_USED_ACCOUNTS: "siteLastUsedAccounts",
};

/**
 * Maximum Google account index supported.
 */
export const MAX_ACCOUNT_INDEX = 9;

/**
 * Sentinel value for per-site settings meaning "disable redirection entirely for this site".
 * When a site setting is set to this value, no declarativeNetRequest rules are generated
 * and proactive mode skips the redirect.
 */
export const SITE_DISABLED = -1;

/**
 * Sentinel value for per-site settings meaning "remember and reuse the last
 * account manually selected on this site". Scoped strictly to that site key.
 */
export const SITE_LAST_USED = -2;

/**
 * URL for the Google ListAccounts endpoint.
 */
export const LIST_ACCOUNTS_URL =
	"https://accounts.google.com/ListAccounts?gpsia=1&source=ogb&mo=1";
