/**
 * Service worker — main background entry point.
 *
 * Responsibilities:
 * 1. On install/startup: load settings and apply declarativeNetRequest rules
 * 2. On storage change: regenerate rules and update badge
 * 3. In proactive mode: listen to tabs.onUpdated for bare Google URLs
 * 4. In default-only mode: listen to tabs.onUpdated for tab-aware default
 *    redirection that respects manual account switches
 * 5. Handle messages from popup (detect accounts, tab override status/reset)
 * 6. Cookie-based automatic account list refresh
 * 7. Remove data older versions left in storage.sync on install/update
 *
 * MV3 lifecycle: this worker is unloaded after ~30s of inactivity and woken
 * by the next event. Listeners are registered synchronously at top level (so
 * the waking event is delivered), but they must not assume settings are
 * loaded yet: they `await settingsReady` first.
 */

import {
	detectActiveTabAccount,
	detectAndMergeAccounts,
} from "./lib/accounts.js";
import { MODES, STORAGE_KEYS } from "./lib/constants.js";
import {
	getGoogleSiteKeyFromUrl,
	getTabOverrideStatus,
	handleDefaultOnlyNavigation,
	recordLastUsedFromPendingUrl,
	recordLastUsedFromTabLoad,
	resetTabOverride,
	restoreDefaultOnlyTabStates,
} from "./lib/default-only.js";
import { isGoogleHost } from "./lib/domains.js";
import {
	applyForceSwitch,
	cleanupTab,
	clearSyncedState,
	handleProactiveRedirect,
	restoreTabSyncStates,
} from "./lib/proactive.js";
import { applyRules } from "./lib/rules.js";
import { getAllSettings, removeLegacySyncData } from "./lib/storage.js";

// Track current settings in memory for the tabs.onUpdated listener
let currentSettings = null;

// Resolves once the first read of storage has finished. If a storage change
// lands first, its (newer) value is kept.
const settingsReady = getAllSettings()
	.then((settings) => {
		currentSettings ??= settings;
	})
	.catch((error) => {
		console.error("[G-Account Switcher] Could not load settings:", error);
	});

// ========== COOKIE-BASED ACCOUNT CHANGE DETECTION ==========

// Cookie names that indicate Google account sign-in/sign-out events
const GOOGLE_AUTH_COOKIES = ["SID", "SSID", "HSID", "LSID", "ACCOUNT_CHOOSER"];

// Debounce timer — Google sets multiple cookies at once during sign-in/out
let cookieRefreshTimeout = null;

chrome.cookies.onChanged.addListener(({ cookie }) => {
	// Only care about Google auth cookies
	if (!isGoogleHost(cookie.domain)) return;
	if (!GOOGLE_AUTH_COOKIES.includes(cookie.name)) return;

	// Debounce — wait for all cookie changes to settle
	if (cookieRefreshTimeout) clearTimeout(cookieRefreshTimeout);
	cookieRefreshTimeout = setTimeout(async () => {
		cookieRefreshTimeout = null;
		console.log(
			"[G-Account Switcher] Refreshing accounts due to auth cookie change",
		);
		try {
			// Never opens a tab: automatic refreshes use existing tabs only
			await detectAndMergeAccounts();
		} catch (error) {
			console.error("[G-Account Switcher] Account refresh failed:", error);
		}
		// Badge updates via storage.onChanged listener
	}, 2000);
});

// ========== INITIALIZATION ==========

/**
 * Load settings and apply rules + badge.
 */
async function initialize() {
	try {
		await settingsReady;
		if (!currentSettings) return;

		// Apply declarativeNetRequest rules (cleared automatically in default-only mode)
		await applyRules(
			currentSettings.defaultAccount,
			currentSettings.siteSettings,
			currentSettings.enabled,
			currentSettings.globalAccountEnabled,
			currentSettings.mode,
		);

		// Update badge
		updateBadge(currentSettings);

		console.log("[G-Account Switcher] Initialized");
	} catch (error) {
		console.error("[G-Account Switcher] Init error:", error);
	}
}

/**
 * Update the action badge text and color.
 */
function updateBadge(settings) {
	if (!settings.enabled) {
		chrome.action.setBadgeText({ text: "OFF" });
		chrome.action.setBadgeBackgroundColor({ color: "#888888" });
		return;
	}

	if (settings.globalAccountEnabled) {
		chrome.action.setBadgeText({ text: settings.defaultAccount.toString() });
		chrome.action.setBadgeBackgroundColor({ color: "#1a73e8" });
	} else {
		// Per-site only mode — show number of configured sites
		const siteCount = Object.keys(settings.siteSettings || {}).length;
		chrome.action.setBadgeText({
			text: siteCount > 0 ? siteCount.toString() : "",
		});
		chrome.action.setBadgeBackgroundColor({ color: "#34a853" });
	}
}

/**
 * True when the ordered list of account identities (index + email) changed.
 */
function accountsIdentityChanged(oldAccounts, newAccounts) {
	const serialize = (list) =>
		(Array.isArray(list) ? list : [])
			.map((a) => `${a?.index}:${(a?.email || "").toLowerCase()}`)
			.join("|");
	return serialize(oldAccounts) !== serialize(newAccounts);
}

/**
 * Handle storage changes — re-apply rules when relevant settings change.
 */
chrome.storage.onChanged.addListener(async (changes, areaName) => {
	if (areaName !== "local") return;

	const relevantKeys = [
		STORAGE_KEYS.ENABLED,
		STORAGE_KEYS.DEFAULT_ACCOUNT,
		STORAGE_KEYS.DEFAULT_ACCOUNT_EMAIL,
		STORAGE_KEYS.GLOBAL_ACCOUNT_ENABLED,
		STORAGE_KEYS.SITE_SETTINGS,
		STORAGE_KEYS.SITE_ACCOUNT_EMAILS,
		STORAGE_KEYS.MODE,
	];

	const hasRelevantChange = relevantKeys.some((key) => key in changes);
	const accountsChanged = STORAGE_KEYS.ACCOUNTS in changes;
	const lastUsedChanged = STORAGE_KEYS.SITE_LAST_USED_ACCOUNTS in changes;
	if (!hasRelevantChange && !accountsChanged && !lastUsedChanged) return;

	// Detect enabled transition (false → true) BEFORE updating currentSettings
	const wasJustEnabled =
		STORAGE_KEYS.ENABLED in changes &&
		changes[STORAGE_KEYS.ENABLED].newValue === true &&
		changes[STORAGE_KEYS.ENABLED].oldValue === false;

	const didAccountsShift =
		accountsChanged &&
		accountsIdentityChanged(
			changes[STORAGE_KEYS.ACCOUNTS].oldValue,
			changes[STORAGE_KEYS.ACCOUNTS].newValue,
		);

	// Reload all settings
	currentSettings = await getAllSettings();

	// Re-apply rules if a rule-relevant setting changed
	if (hasRelevantChange) {
		try {
			await applyRules(
				currentSettings.defaultAccount,
				currentSettings.siteSettings,
				currentSettings.enabled,
				currentSettings.globalAccountEnabled,
				currentSettings.mode,
			);
		} catch (error) {
			console.error("[G-Account Switcher] Could not apply rules:", error);
		}
		updateBadge(currentSettings);
		// Clear global state tracker so that new target accounts / mode apply cleanly
		clearSyncedState();
		// In Default Only mode, keep already-open Google tabs marked initialized
		// so editing settings in the popup (e.g. selecting Last used on GCP Console)
		// does not cause the active tab to be hijacked on its next navigation.
		if (
			currentSettings.enabled &&
			currentSettings.mode === MODES.DEFAULT_ONLY
		) {
			await restoreDefaultOnlyTabStates(currentSettings);
		}
		// Broadcast that rules have updated so popup can refresh tabs safely
		chrome.runtime.sendMessage({ type: "rulesUpdated" }).catch(() => {});
	} else if (didAccountsShift) {
		// Accounts were added, removed, or reordered — clear stale tab state
		clearSyncedState();
	}

	// When re-enabled in proactive mode, redirect the active tab immediately
	// so the user doesn't need to open a new tab for rules to take effect.
	if (wasJustEnabled && currentSettings.mode === MODES.PROACTIVE) {
		try {
			const [activeTab] = await chrome.tabs.query({
				active: true,
				currentWindow: true,
			});
			if (activeTab?.id && activeTab?.url) {
				await handleProactiveRedirect(
					activeTab.id,
					activeTab.url,
					currentSettings.defaultAccount,
					currentSettings.siteSettings,
					currentSettings.globalAccountEnabled,
					currentSettings,
				);
			}
		} catch {
			/* best-effort — popup already refreshes the tab */
		}
	}
});

async function getOpenerGoogleContext(openerTabId) {
	if (openerTabId === undefined) {
		return { openedFromGoogleTab: false, openerSiteKey: null };
	}
	try {
		const opener = await chrome.tabs.get(openerTabId);
		if (opener?.url) {
			return {
				openedFromGoogleTab: isGoogleHost(new URL(opener.url).hostname),
				openerSiteKey: getGoogleSiteKeyFromUrl(opener.url),
			};
		}
	} catch {
		/* opener tab may already be closed */
	}
	return { openedFromGoogleTab: false, openerSiteKey: null };
}

/**
 * Capture explicit account switches from newly opened tabs' pendingUrl before
 * Google's server-side 302 strips `?authuser=` or `/u/N/`.
 */
chrome.tabs.onCreated.addListener(async (tab) => {
	const initialUrl = tab?.pendingUrl || tab?.url;
	if (!tab?.id || !initialUrl) return;

	await settingsReady;
	if (!currentSettings?.enabled) return;

	const { openedFromGoogleTab, openerSiteKey } = await getOpenerGoogleContext(
		tab.openerTabId,
	);

	await recordLastUsedFromPendingUrl(tab.id, initialUrl, currentSettings, {
		openedFromGoogleTab,
		openerSiteKey,
	});
});

/**
 * Tab navigation listener for Proactive and Default Only modes.
 */
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
	// A worker woken by this very event may not have loaded settings yet
	await settingsReady;
	if (!currentSettings?.enabled) return;

	// When a SITE_LAST_USED tab finishes loading, inspect its Google One Bar to
	// record the active account even when Google stripped ?authuser= / /u/N/.
	if (changeInfo.status === "complete" && tab?.url) {
		await recordLastUsedFromTabLoad(
			tabId,
			tab.url,
			currentSettings,
			detectActiveTabAccount,
		);
	}

	// Only redirect on actual URL changes (new navigations, link clicks, pushState).
	// Ignore status-only updates (F5 reload, loading state changes) — those
	// should never cause a redirect since the user is already on the page.
	if (!changeInfo.url) return;
	const url = changeInfo.url;

	if (currentSettings.mode === MODES.PROACTIVE) {
		await handleProactiveRedirect(
			tabId,
			url,
			currentSettings.defaultAccount,
			currentSettings.siteSettings,
			currentSettings.globalAccountEnabled,
			currentSettings,
		);
		return;
	}

	if (currentSettings.mode === MODES.DEFAULT_ONLY) {
		const { openedFromGoogleTab, openerSiteKey } = await getOpenerGoogleContext(
			tab?.openerTabId,
		);
		await handleDefaultOnlyNavigation(tabId, url, currentSettings, {
			openedFromGoogleTab,
			openerSiteKey,
		});
	}
});

/**
 * Clean up per-tab state when a tab is closed.
 */
chrome.tabs.onRemoved.addListener((tabId) => {
	cleanupTab(tabId);
});

/**
 * Handle messages from popup.
 */
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
	if (message.type === "detectAccounts") {
		// User clicked Detect: opening a temporary tab is acceptable here
		detectAndMergeAccounts({ allowTabCreation: true })
			.then((accounts) => {
				sendResponse({ success: accounts !== null, accounts });
			})
			.catch((error) => {
				sendResponse({ success: false, error: error.message });
			});
		return true; // Keep the message channel open for async response
	}

	if (message.type === "getSettings") {
		getAllSettings()
			.then((settings) => sendResponse(settings))
			.catch((error) => sendResponse({ error: error.message }));
		return true;
	}

	if (message.type === "detectTabAccount") {
		(async () => {
			await settingsReady;
			const settings = currentSettings || (await getAllSettings());
			if (!message.tabId) return null;
			return detectActiveTabAccount(message.tabId, settings.accounts || []);
		})()
			.then((record) => sendResponse({ success: Boolean(record), record }))
			.catch((error) => sendResponse({ success: false, error: error.message }));
		return true;
	}

	if (message.type === "getTabContext") {
		(async () => {
			await settingsReady;
			const settings = currentSettings || (await getAllSettings());
			if (!message.tabId) return null;
			const tab = await chrome.tabs.get(message.tabId);
			if (!tab?.url) return null;
			return getTabOverrideStatus(message.tabId, tab.url, settings);
		})()
			.then((status) => sendResponse({ success: true, status }))
			.catch((error) => sendResponse({ success: false, error: error.message }));
		return true;
	}

	if (message.type === "resetTabOverride") {
		(async () => {
			await settingsReady;
			const settings = currentSettings || (await getAllSettings());
			if (!message.tabId) return false;
			const tab = await chrome.tabs.get(message.tabId);
			if (!tab?.url) return false;
			const switched = await resetTabOverride(message.tabId, tab.url, settings);
			if (!switched) {
				await chrome.tabs.reload(message.tabId).catch(() => {});
			}
			return true;
		})()
			.then((ok) => sendResponse({ success: ok }))
			.catch((error) => sendResponse({ success: false, error: error.message }));
		return true;
	}

	if (message.type === "refreshTab") {
		if (message.tabId) {
			chrome.tabs
				.get(message.tabId)
				.then(async (tab) => {
					if (!tab.url) {
						chrome.tabs.reload(message.tabId).catch(() => {});
						return;
					}
					await settingsReady;
					const settings = currentSettings || (await getAllSettings());
					const switched =
						settings.mode === MODES.DEFAULT_ONLY
							? await resetTabOverride(message.tabId, tab.url, settings)
							: await applyForceSwitch(
									message.tabId,
									tab.url,
									settings.defaultAccount,
									settings.siteSettings || {},
									settings.globalAccountEnabled || false,
									settings,
								);
					if (!switched) {
						chrome.tabs.reload(message.tabId).catch(() => {});
					}
				})
				.catch(() => {});
		}
		sendResponse({ success: true });
		return false;
	}
});

/**
 * On install or update: clear legacy synced data, detect accounts, and initialize.
 */
chrome.runtime.onInstalled.addListener(async (details) => {
	// Versions before 3.3.0 kept their data in storage.sync; it is not carried
	// over, so remove it rather than leave e-mail addresses behind.
	try {
		await removeLegacySyncData();
	} catch (error) {
		console.error("[G-Account Switcher] Could not remove legacy data:", error);
	}
	// Detect accounts on install/update (fresh detection)
	await detectAndMergeAccounts();
	await initialize();

	// The per-tab tracker starts empty after an install or update. Mark the
	// Google tabs that are already open as initialized so they are not redirected
	// (and lose their place) on their next navigation.
	if (details.reason === "install" || details.reason === "update") {
		const settings = await getAllSettings();
		if (settings.enabled && settings.mode === MODES.PROACTIVE) {
			await restoreTabSyncStates(
				settings.defaultAccount,
				settings.siteSettings,
				settings.globalAccountEnabled,
				settings,
			);
		} else if (settings.enabled && settings.mode === MODES.DEFAULT_ONLY) {
			await restoreDefaultOnlyTabStates(settings);
		}
	}
});

/**
 * On service worker start: initialize.
 */
initialize();
