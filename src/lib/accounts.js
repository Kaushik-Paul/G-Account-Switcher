/**
 * Account detection via Google's ListAccounts endpoint.
 *
 * IMPORTANT: The fetch must run inside a Google web page (via
 * chrome.scripting.executeScript) because the service worker's fetch()
 * does NOT send the browser's first-party cookies for accounts.google.com.
 * Content scripts share the host page's cookie jar, so a fetch injected
 * into any *.google.com tab will include the auth cookies (SID, HSID, etc.)
 * that the ListAccounts endpoint requires.
 *
 * The injected function only fetches and returns the raw text. All parsing
 * happens here in the background (see parse-accounts.js), where it can be
 * tested without a browser.
 *
 * PERFORMANCE: We try to reuse an existing Google/YouTube tab first.
 * Only when the user explicitly asks (the popup's Detect button) and no
 * such tab exists do we open a temporary background tab. Automatic
 * refreshes (install, cookie changes) never open tabs; they fall back to
 * the cached accounts instead.
 */
import {
	buildLastUsedRecord,
	reconcilePreferencesWithAccounts,
} from "./account-resolver.js";
import { LIST_ACCOUNTS_URL, STORAGE_KEYS } from "./constants.js";
import { mergeAccounts, parseAccounts } from "./parse-accounts.js";
import { getStorage, setStorage } from "./storage.js";

const DETECTION_CONFIG = {
	TAB_LOAD_TIMEOUT: 5000, // Max time to wait for tab load (ms)
	SCRIPT_EXEC_TIMEOUT: 10000, // Max time for script execution (ms)
};

/**
 * Wait for a tab to finish loading.
 * @param {number} tabId
 * @param {number} timeoutMs
 * @returns {Promise<void>}
 */
function waitForTabLoad(tabId, timeoutMs = DETECTION_CONFIG.TAB_LOAD_TIMEOUT) {
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			chrome.tabs.onUpdated.removeListener(listener);
			resolve(); // Resolve anyway on timeout — tab may already be usable
		}, timeoutMs);

		function listener(updatedTabId, changeInfo) {
			if (updatedTabId === tabId && changeInfo.status === "complete") {
				clearTimeout(timer);
				chrome.tabs.onUpdated.removeListener(listener);
				setTimeout(resolve, 200); // Brief delay for page scripts to initialize
			}
		}

		chrome.tabs.onUpdated.addListener(listener);
	});
}

/**
 * The function injected into a web page to fetch the account list.
 * Must be self-contained (no closures over external variables).
 */
async function fetchListAccountsInPage(url) {
	try {
		const response = await fetch(url, { credentials: "include" });
		if (!response.ok) return { error: `HTTP ${response.status}` };
		return { text: await response.text() };
	} catch (e) {
		return { error: e.message };
	}
}

async function getCachedAccounts() {
	const cached = await getStorage("accounts");
	return cached.accounts || [];
}

/**
 * Fetch logged-in Google accounts from the ListAccounts endpoint.
 *
 * Strategy:
 *   1. Find an existing, fully loaded Google/YouTube tab
 *   2. Inject the fetch into it (fast, invisible)
 *   3. No such tab: with `allowTabCreation`, open a temporary background tab
 *      on accounts.google.com; otherwise return the cached accounts
 *
 * @param {Object} [options]
 * @param {boolean} [options.allowTabCreation=false] - Only set this for
 *   user-initiated detection. Automatic refreshes must not open tabs.
 * @returns {Promise<Array<{index: number, email: string, name: string, photo: string}>>}
 */
export async function detectAccounts({ allowTabCreation = false } = {}) {
	let createdTabId = null;

	try {
		// 1. Look for an existing Google/YouTube tab
		let tabs = await chrome.tabs.query({
			url: ["*://*.google.com/*", "*://*.youtube.com/*"],
		});

		// Filter to usable tabs: fully loaded, not on login flows, not discarded
		tabs = tabs.filter(
			(t) =>
				t.status === "complete" &&
				!t.url.includes("/AddSession") &&
				!t.url.includes("accounts.google.com/signin") &&
				!t.discarded,
		);

		let targetTab = tabs.find((t) => t.active) || tabs[0];

		// 2. No suitable tab
		if (!targetTab) {
			if (!allowTabCreation) {
				// Return cached accounts rather than creating a disruptive tab
				return await getCachedAccounts();
			}

			const newTab = await chrome.tabs.create({
				url: "https://accounts.google.com/",
				active: false,
			});
			createdTabId = newTab.id;
			await waitForTabLoad(newTab.id);
			targetTab = await chrome.tabs.get(newTab.id);
		}

		// 3. Execute the fetch with a timeout
		let timeoutId;
		const timeout = new Promise((_, reject) => {
			timeoutId = setTimeout(
				() => reject(new Error("Script execution timeout")),
				DETECTION_CONFIG.SCRIPT_EXEC_TIMEOUT,
			);
		});
		let results;
		try {
			results = await Promise.race([
				chrome.scripting.executeScript({
					target: { tabId: targetTab.id, frameIds: [0] },
					func: fetchListAccountsInPage,
					args: [LIST_ACCOUNTS_URL],
				}),
				timeout,
			]);
		} finally {
			clearTimeout(timeoutId);
		}

		// 4. Parse the response
		const result = results?.[0]?.result;

		if (result?.error) {
			console.warn(
				"[G-Account Switcher] In-page detection error:",
				result.error,
			);
		}
		if (result?.text) {
			return parseAccounts(result.text);
		}
		return [];
	} catch (error) {
		console.error("[G-Account Switcher] Failed to detect accounts:", error);
		// Return cached accounts on error
		return await getCachedAccounts();
	} finally {
		// Always close the temporary tab, whichever way we got here
		if (createdTabId !== null) {
			try {
				await chrome.tabs.remove(createdTabId);
			} catch {
				/* already closed */
			}
		}
	}
}

/**
 * Injected into a Google page (all frames) to detect which Google account is
 * currently active in the Google One Bar, even when the service stripped
 * `?authuser=` or `/u/N/` from the URL (e.g. Docs, Sheets, Slides, Cloud).
 *
 * Strictly read-only, zero network requests, and self-contained (no closures).
 */
function detectActiveAccountInPage() {
	const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
	let email = "";
	let index = null;

	// 1. Google One Bar widget iframe URL often carries `/u/N/` directly
	//    (e.g. https://ogs.google.com/u/2/widget/account?...).
	try {
		if (location.hostname === "ogs.google.com") {
			const m = location.pathname.match(/^\/u\/(\d+)(?=\/|$)/);
			if (m) index = parseInt(m[1], 10);
		}
	} catch {}

	// 2. Google One Bar account button (Docs, Sheets, Slides, Drive, Gmail,
	//    Cloud, Cloud Console, Calendar, Search, Maps, etc.).
	try {
		const candidates = document.querySelectorAll(
			'a[href*="SignOutOptions"], a[aria-label*="Google Account"], button[aria-label*="Google Account"], [role="button"][aria-label*="Google Account"]',
		);
		for (const el of candidates) {
			const sources = [
				el.getAttribute("aria-label"),
				el.getAttribute("title"),
				el.textContent,
			];
			for (const src of sources) {
				if (!src) continue;
				const m = src.match(EMAIL_RE);
				if (m) {
					email = m[0].toLowerCase();
					break;
				}
			}
			if (email) break;
		}
	} catch {}

	// 3. Fallback: inspect authuser query param on SignOutOptions link
	if (!email && index === null) {
		try {
			const signOutLink = document.querySelector('a[href*="SignOutOptions"]');
			const href = signOutLink?.getAttribute("href");
			if (href) {
				const u = new URL(href, location.href);
				const au = u.searchParams.get("authuser");
				if (au && /^\d+$/.test(au)) {
					index = parseInt(au, 10);
				} else if (au && EMAIL_RE.test(au)) {
					email = au.match(EMAIL_RE)[0].toLowerCase();
				}
			}
		} catch {}
	}

	if (!email && index === null) return null;
	return { email, index };
}

/**
 * Inspect a loaded Google tab to determine its active Google account record
 * (`{ index, email }`). Returns null if undetectable or inaccessible.
 *
 * @param {number} tabId
 * @param {Array<{index: number, email?: string}>} [accounts]
 * @returns {Promise<{index: number, email: string}|null>}
 */
export async function detectActiveTabAccount(tabId, accounts = []) {
	if (!tabId || !chrome.scripting?.executeScript) return null;
	try {
		const results = await chrome.scripting.executeScript({
			target: { tabId, allFrames: true },
			func: detectActiveAccountInPage,
		});
		if (!Array.isArray(results)) return null;

		let foundEmail = "";
		let foundIndex = null;

		for (const frame of results) {
			const res = frame?.result;
			if (!res) continue;
			if (!foundEmail && res.email) foundEmail = res.email;
			if (foundIndex === null && Number.isInteger(res.index)) {
				foundIndex = res.index;
			}
		}

		// Prefer resolving by email when present (immune to index reordering)
		if (foundEmail) {
			const byEmail = buildLastUsedRecord(null, foundEmail, accounts);
			if (byEmail) return byEmail;
		}
		if (foundIndex !== null) {
			return buildLastUsedRecord(foundIndex, foundEmail, accounts);
		}
		return null;
	} catch {
		return null;
	}
}

/**
 * Detect accounts and merge with existing stored accounts (preserving labels).
 *
 * @param {Object} [options]
 * @param {boolean} [options.allowTabCreation=false] - See detectAccounts()
 * @returns {Promise<Array|null>} Updated accounts list, or null if detection failed
 */
export async function detectAndMergeAccounts(options) {
	const detected = await detectAccounts(options);
	if (detected.length === 0) {
		return null; // Signal that detection failed
	}

	const stored = await getStorage([
		STORAGE_KEYS.ACCOUNTS,
		STORAGE_KEYS.SITE_SETTINGS,
		STORAGE_KEYS.SITE_ACCOUNT_EMAILS,
		STORAGE_KEYS.SITE_LAST_USED_ACCOUNTS,
		STORAGE_KEYS.DEFAULT_ACCOUNT,
		STORAGE_KEYS.DEFAULT_ACCOUNT_EMAIL,
		STORAGE_KEYS.GLOBAL_ACCOUNT_ENABLED,
	]);
	const merged = mergeAccounts(detected, stored.accounts || []);
	const reconciled = reconcilePreferencesWithAccounts(stored, merged);

	const payload = { [STORAGE_KEYS.ACCOUNTS]: merged };
	if (reconciled.changed) {
		Object.assign(payload, reconciled.updates);
	}

	await setStorage(payload);
	return merged;
}
