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
	normalizeEmail,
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
 * `?authuser=` or `/u/N/` from the URL (e.g. GCP Console, Docs, Sheets, Cloud).
 *
 * Strictly read-only, zero network requests, and self-contained (no closures).
 * Retries briefly for late-mounting SPAs (e.g. Angular Pantheon on GCP Console)
 * and returns immediately as soon as the active account is detected.
 *
 * @param {string[]} knownEmails - Normalized known account emails
 */
async function detectActiveAccountInPage(knownEmails = []) {
	const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
	const isTopFrame = (() => {
		try {
			return window === window.top;
		} catch {
			return false;
		}
	})();

	// In subframes, ONLY trust the `ogs.google.com/u/N/` iframe URL itself.
	// Never scrape emails inside account-picker subframes (which list ALL
	// signed-in accounts, not only the active one).
	if (!isTopFrame) {
		try {
			if (location.hostname === "ogs.google.com") {
				const m = location.pathname.match(/^\/u\/(\d+)(?=\/|$)/);
				if (m)
					return { email: "", index: parseInt(m[1], 10), isTopFrame: false };
			}
		} catch {}
		return null;
	}

	const knownSet = new Set(
		Array.isArray(knownEmails)
			? knownEmails.map((e) => String(e || "").toLowerCase()).filter(Boolean)
			: [],
	);

	function collectRoots() {
		const roots = [document];
		const visited = new Set([document]);
		const queue = [document];
		while (queue.length > 0 && roots.length < 40) {
			const root = queue.shift();
			let els;
			try {
				els = root.querySelectorAll("*");
			} catch {
				continue;
			}
			for (const el of els) {
				if (el.shadowRoot && !visited.has(el.shadowRoot)) {
					visited.add(el.shadowRoot);
					roots.push(el.shadowRoot);
					queue.push(el.shadowRoot);
				}
			}
		}
		return roots;
	}

	function scanOnce() {
		const roots = collectRoots();

		// 1. Exact Google One Bar selectors (Docs, Sheets, Drive, Gmail, Cloud,
		//    GCP Console, Calendar, Search, Maps, etc.).
		for (const root of roots) {
			try {
				const candidates = root.querySelectorAll(
					'a[href*="SignOutOptions"], a[aria-label*="Google Account"], button[aria-label*="Google Account"], [role="button"][aria-label*="Google Account"]',
				);
				for (const el of candidates) {
					const sources = [
						el.getAttribute("aria-label"),
						el.getAttribute("title"),
						el.getAttribute("data-tooltip"),
					];
					for (const src of sources) {
						if (!src) continue;
						const m = src.match(EMAIL_RE);
						if (m) {
							return {
								email: m[0].toLowerCase(),
								index: null,
								isTopFrame: true,
							};
						}
					}
				}
			} catch {}
		}

		// 2. Top-banner fallback (< 140px from top of viewport): check interactive
		//    avatar controls against known account emails (catches custom headers
		//    such as GCP Console's Angular platform bar).
		if (knownSet.size > 0) {
			for (const root of roots) {
				try {
					const controls = root.querySelectorAll(
						'a[aria-label], button[aria-label], [role="button"][aria-label], a[title], button[title], img[alt], [data-tooltip]',
					);
					for (const el of controls) {
						const rect = el.getBoundingClientRect?.();
						if (
							!rect ||
							rect.height === 0 ||
							rect.top < -10 ||
							rect.top > 140
						) {
							continue;
						}
						const sources = [
							el.getAttribute("aria-label"),
							el.getAttribute("title"),
							el.getAttribute("alt"),
							el.getAttribute("data-tooltip"),
						];
						for (const src of sources) {
							if (!src) continue;
							const matches = src.match(
								/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi,
							);
							if (!matches) continue;
							for (const candidate of matches) {
								const lower = candidate.toLowerCase();
								if (knownSet.has(lower)) {
									return { email: lower, index: null, isTopFrame: true };
								}
							}
						}
					}
				} catch {}
			}
		}

		// 3. Fallback: inspect authuser query param on SignOutOptions link
		for (const root of roots) {
			try {
				const signOutLink = root.querySelector('a[href*="SignOutOptions"]');
				const href = signOutLink?.getAttribute("href");
				if (href) {
					const u = new URL(href, location.href);
					const au = u.searchParams.get("authuser");
					if (au && /^\d+$/.test(au)) {
						return {
							email: "",
							index: parseInt(au, 10),
							isTopFrame: true,
						};
					}
					if (au && EMAIL_RE.test(au)) {
						return {
							email: au.match(EMAIL_RE)[0].toLowerCase(),
							index: null,
							isTopFrame: true,
						};
					}
				}
			} catch {}
		}

		return null;
	}

	// Retry delays for late-mounting SPAs (e.g. GCP Console Angular shell)
	const delays = [0, 500, 1000, 1500, 1500];
	for (const delay of delays) {
		if (delay > 0) {
			await new Promise((resolve) => setTimeout(resolve, delay));
		}
		const hit = scanOnce();
		if (hit) return hit;
	}
	return null;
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
		const knownEmails = (accounts || [])
			.map((a) => normalizeEmail(a?.email))
			.filter(Boolean);
		const results = await chrome.scripting.executeScript({
			target: { tabId, allFrames: true },
			func: detectActiveAccountInPage,
			args: [knownEmails],
		});
		if (!Array.isArray(results)) return null;

		let topEmail = "";
		let topIndex = null;
		let subEmail = "";
		let subIndex = null;

		for (const frame of results) {
			const res = frame?.result;
			if (!res) continue;
			const isTop = res.isTopFrame === true || frame.frameId === 0;
			if (isTop) {
				if (!topEmail && res.email) topEmail = res.email;
				if (topIndex === null && Number.isInteger(res.index)) {
					topIndex = res.index;
				}
			} else {
				if (!subEmail && res.email) subEmail = res.email;
				if (subIndex === null && Number.isInteger(res.index)) {
					subIndex = res.index;
				}
			}
		}

		// Prefer main-frame email, then main-frame index, then subframe (ogs.google.com/u/N/)
		const preferredEmail = topEmail || subEmail;
		const preferredIndex = topIndex !== null ? topIndex : subIndex;

		if (preferredEmail) {
			const byEmail = buildLastUsedRecord(null, preferredEmail, accounts);
			if (byEmail) return byEmail;
		}
		if (preferredIndex !== null) {
			return buildLastUsedRecord(preferredIndex, preferredEmail, accounts);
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
