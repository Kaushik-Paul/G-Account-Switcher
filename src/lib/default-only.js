/**
 * Default Only mode navigation engine.
 *
 * Core principle:
 *   Apply the preferred Google account as an initial default when opening a
 *   Google service in a browsing context (tab), but NEVER force it back after
 *   the user explicitly selects another account via Google's native account
 *   switcher or navigates to an explicitly account-targeted URL.
 *
 * In Default Only mode, declarativeNetRequest rules are disabled so network
 * requests are never unconditionally rewritten. Instead, this tab-aware
 * handler coordinates with chrome.storage.session-backed tab context state.
 */
import {
	buildLastUsedRecord,
	getSiteSettingEntry,
	normalizeEmail,
	resolvePreferredAccount,
} from "./account-resolver.js";
import { buildAccountUrl, extractAccount } from "./account-url.js";
import { GOOGLE_DOMAINS, getSiteKey, SITE_LAST_USED } from "./constants.js";
import {
	findMatchingDomain,
	isGoogleHost,
	pathMatchesPrefix,
} from "./domains.js";
import { saveSiteLastUsedAccount } from "./storage.js";
import {
	cleanupOtherSitesForTab,
	cleanupTabState,
	clearTabAuthFlow,
	forgetTabSiteContext,
	getTabAuthFlow,
	getTabSiteContext,
	getTabSiteContexts,
	loadTabState,
	markTabAuthFlow,
	setTabSiteContext,
} from "./tab-state.js";

const AUTH_FLOW_HOSTS = new Set([
	"accounts.google.com",
	"accounts.youtube.com",
]);

const EXCLUDED_FALLBACK_HOSTS = new Set([
	"accounts.google.com",
	"accounts.youtube.com",
	"music.youtube.com",
	"consent.google.com",
	"consent.youtube.com",
	"ogs.google.com",
	"apis.google.com",
	"safebrowsing.google.com",
	"pki.google.com",
	"dl.google.com",
]);

const AUTH_FLOW_TTL_MS = 5 * 60 * 1000;

const SERVICE_AUTH_PATH_RE =
	/^\/(signin|logout|channel_switcher|account_switcher|ServiceLogin|AccountChooser|SignOutOptions|AddSession)(\/|$)/i;

const MAIL_LOGOUT_PATH_RE = /^\/mail\/(logout|u\/\d+\/logout)(\/|$)/i;

const GENERIC_PATH_ACCOUNT_RE = /^((?:\/[^/]+)?\/u\/)(\d+)(?=\/|$)/;

/**
 * Extract `/u/N/` right after `domain.pathPrefix` on a query-type domain that
 * also supports path-based switcher URLs (e.g. `docs.google.com/document/u/1/`).
 *
 * @param {URL} parsed
 * @param {Object} domain
 * @returns {number|null}
 */
function extractPrefixedPathAccount(parsed, domain) {
	if (!domain?.pathPrefix) return null;
	if (!pathMatchesPrefix(parsed.pathname, domain.pathPrefix)) return null;
	const after = parsed.pathname.slice(domain.pathPrefix.length);
	const match = after.match(/^\/u\/(\d+)(?=\/|$)/);
	return match ? parseInt(match[1], 10) : null;
}

/**
 * True if `hostname` is an intermediate Google authentication/session-handoff
 * host visited during native account switching or sign-in.
 *
 * @param {string} hostname
 * @returns {boolean}
 */
export function isAuthFlowHost(hostname) {
	if (!hostname) return false;
	return AUTH_FLOW_HOSTS.has(hostname.toLowerCase());
}

/**
 * Resolve a URL to a GOOGLE_DOMAINS entry for Default Only navigation.
 *
 * Extends `findMatchingDomain` with:
 * - `gmail.com` / `*.gmail.com` alias resolution (needed because DNR rules are
 *   disabled in Default Only mode)
 * - Bare root `/` on path-prefixed primary services (e.g. `mail.google.com/`,
 *   `drive.google.com/`, `calendar.google.com/`), which Google would otherwise
 *   302-redirect to `/u/0/` before the user sees the page.
 * - Optional generic fallback for any other non-excluded Google/YouTube host
 *   when `allowGenericGoogleFallback` (global default) is enabled.
 *
 * @param {string} url
 * @param {Object} [options]
 * @param {boolean} [options.allowGenericGoogleFallback=false]
 * @returns {{domain: Object, isBareRoot: boolean, isGmailAlias: boolean}|null}
 */
export function resolveDefaultOnlyDomain(
	url,
	{ allowGenericGoogleFallback = false } = {},
) {
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}

	const host = parsed.hostname.toLowerCase();
	if (host === "gmail.com" || host.endsWith(".gmail.com")) {
		const mailDomain = findMatchingDomain(url, { resolveGmailAlias: true });
		if (!mailDomain) return null;
		return { domain: mailDomain, isBareRoot: false, isGmailAlias: true };
	}

	const direct = findMatchingDomain(url);
	if (direct) {
		return { domain: direct, isBareRoot: false, isGmailAlias: false };
	}

	// Bare root `/` on hosts whose primary entry uses a pathPrefix
	// (mail.google.com → /mail, drive.google.com → /drive, calendar.google.com → /calendar)
	if (parsed.pathname === "/") {
		const primaryPathEntry = GOOGLE_DOMAINS.find(
			(d) =>
				d.host === host &&
				d.type === "path" &&
				Boolean(d.pathPrefix) &&
				!d.siteKey &&
				!d.queryMatch,
		);
		if (primaryPathEntry) {
			return {
				domain: primaryPathEntry,
				isBareRoot: true,
				isGmailAlias: false,
			};
		}
	}

	// Generic fallback for any other non-excluded *.google.com / *.youtube.com
	// service when Global Default is enabled.
	if (
		allowGenericGoogleFallback &&
		isGoogleHost(host) &&
		!EXCLUDED_FALLBACK_HOSTS.has(host) &&
		!GOOGLE_DOMAINS.some((d) => d.host === host && d.type === "excluded")
	) {
		return {
			domain: {
				host,
				type: "query",
				stripsParam: true,
				isGenericFallback: true,
			},
			isBareRoot: false,
			isGmailAlias: false,
		};
	}

	return null;
}

/**
 * Inspect whether a URL represents an explicit account selection or a native
 * account-switching / authentication endpoint.
 *
 * @param {string} url
 * @param {Object} domain
 * @returns {{explicit: boolean, accountNum: number|null, accountEmail: string, reason: string|null}}
 */
export function isExplicitAccountSwitchUrl(url, domain) {
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		return {
			explicit: false,
			accountNum: null,
			accountEmail: "",
			reason: null,
		};
	}

	const extracted = extractAccount(url, domain);

	// Native switcher / sign-in / sign-out paths on a Google service host
	if (
		SERVICE_AUTH_PATH_RE.test(parsed.pathname) ||
		MAIL_LOGOUT_PATH_RE.test(parsed.pathname) ||
		parsed.searchParams.get("action_handle_signin") === "true" ||
		parsed.searchParams.has("pageid")
	) {
		const rawAuthuser = parsed.searchParams.get("authuser");
		const authuserNum =
			rawAuthuser !== null && /^\d+$/.test(rawAuthuser)
				? parseInt(rawAuthuser, 10)
				: extracted;
		const authuserEmail = rawAuthuser?.includes("@")
			? normalizeEmail(rawAuthuser)
			: "";
		return {
			explicit: true,
			accountNum: authuserNum,
			accountEmail: authuserEmail,
			reason: "service-auth-switch",
		};
	}

	if (domain.type === "path" && extracted !== null) {
		return {
			explicit: true,
			accountNum: extracted,
			accountEmail: "",
			reason: "path-account",
		};
	}

	if (domain.isGenericFallback) {
		const pathMatch = parsed.pathname.match(GENERIC_PATH_ACCOUNT_RE);
		if (pathMatch) {
			return {
				explicit: true,
				accountNum: parseInt(pathMatch[2], 10),
				accountEmail: "",
				reason: "path-account",
			};
		}
	}

	if (domain.type === "query") {
		const raw = parsed.searchParams.get("authuser");
		if (raw !== null) {
			if (/^\d+$/.test(raw)) {
				return {
					explicit: true,
					accountNum: parseInt(raw, 10),
					accountEmail: "",
					reason: "query-account",
				};
			}
			return {
				explicit: true,
				accountNum: null,
				accountEmail: raw.includes("@") ? normalizeEmail(raw) : "",
				reason: "query-account-non-numeric",
			};
		}

		// Docs suite apps (and other prefixed query domains) also accept /u/N/
		// right after their pathPrefix when switching via Google's account picker
		// (e.g. https://docs.google.com/document/u/2/).
		const prefixedPathNum = extractPrefixedPathAccount(parsed, domain);
		if (prefixedPathNum !== null) {
			return {
				explicit: true,
				accountNum: prefixedPathNum,
				accountEmail: "",
				reason: "path-account",
			};
		}
	}

	return {
		explicit: false,
		accountNum: null,
		accountEmail: "",
		reason: null,
	};
}

/**
 * Build the target URL for a Default Only redirect.
 *
 * @param {string} url
 * @param {{domain: Object, isBareRoot: boolean, isGmailAlias: boolean}} match
 * @param {number} accountNum
 * @param {Object} [options]
 * @param {boolean} [options.force=false]
 * @returns {string|null}
 */
export function buildDefaultOnlyTargetUrl(
	url,
	match,
	accountNum,
	{ force = false } = {},
) {
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}

	if (match.isGmailAlias) {
		return `https://mail.google.com/mail/u/${accountNum}/${parsed.hash}`;
	}

	if (match.isBareRoot) {
		return `${parsed.origin}${match.domain.pathPrefix}/u/${accountNum}/${parsed.search}${parsed.hash}`;
	}

	if (match.domain.isGenericFallback) {
		const pathMatch = parsed.pathname.match(GENERIC_PATH_ACCOUNT_RE);
		if (pathMatch) {
			if (parseInt(pathMatch[2], 10) === accountNum) return null;
			parsed.pathname = parsed.pathname.replace(
				GENERIC_PATH_ACCOUNT_RE,
				`$1${accountNum}`,
			);
			return parsed.toString();
		}
	}

	// Query-type domains with a pathPrefix that already contain `/u/N/` right
	// after the prefix (e.g. `docs.google.com/document/u/0/`): rewrite the `/u/N/`
	// segment instead of leaving conflicting `/u/0/` + `?authuser=N`.
	if (
		match.domain.type === "query" &&
		match.domain.pathPrefix &&
		pathMatchesPrefix(parsed.pathname, match.domain.pathPrefix)
	) {
		const after = parsed.pathname.slice(match.domain.pathPrefix.length);
		const pathMatch = after.match(/^\/u\/(\d+)(?=\/|$)/);
		if (pathMatch) {
			if (parseInt(pathMatch[1], 10) === accountNum) return null;
			parsed.pathname = `${match.domain.pathPrefix}/u/${accountNum}${after.slice(pathMatch[0].length)}`;
			parsed.searchParams.delete("authuser");
			return parsed.toString();
		}
	}

	return buildAccountUrl(url, match.domain, accountNum, { force });
}

/**
 * Handle a tab URL navigation in Default Only mode.
 *
 * @param {number} tabId
 * @param {string} url
 * @param {Object} settings - Full settings snapshot from storage
 * @param {Object} [options]
 * @param {number} [options.now=Date.now()] - Injectable clock for deterministic tests
 * @param {boolean} [options.openedFromGoogleTab=false] - True when this tab was
 *   opened from an existing Google tab (e.g. native account switcher opening a
 *   new tab to /u/0/).
 * @returns {Promise<Object>} Result describing the action taken
 */
export async function handleDefaultOnlyNavigation(
	tabId,
	url,
	settings,
	{ now = Date.now(), openedFromGoogleTab = false } = {},
) {
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		return { action: "none" };
	}

	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return { action: "none" };
	}

	await loadTabState();

	// Auth-flow hosts (accounts.google.com, accounts.youtube.com): preserve
	// existing tab context and record the hop so returning from a native account
	// switch is never mistaken for a fresh visit.
	if (isAuthFlowHost(parsed.hostname)) {
		const contexts = getTabSiteContexts(tabId).sort(
			(a, b) => (b.updatedAt || 0) - (a.updatedAt || 0),
		);
		const fromSiteKey = contexts[0]?.siteKey ?? null;
		markTabAuthFlow(tabId, fromSiteKey, now);
		return { action: "preserved-auth-flow", fromSiteKey };
	}

	const match = resolveDefaultOnlyDomain(url, {
		allowGenericGoogleFallback: Boolean(settings?.globalAccountEnabled),
	});
	if (!match) {
		// Tab navigated away from Google services — clean up its context state
		await cleanupTabState(tabId);
		return { action: "cleaned" };
	}

	const { domain } = match;
	const siteKey = getSiteKey(domain);

	// Clean up contexts from any previous Google service in this tab
	cleanupOtherSitesForTab(tabId, siteKey);

	// Consume any pending auth-flow hop
	const authFlow = getTabAuthFlow(tabId);
	if (authFlow) clearTabAuthFlow(tabId);
	const isFreshAuthReturn =
		Boolean(authFlow) && now - authFlow.startedAt <= AUTH_FLOW_TTL_MS;

	const siteEntry = getSiteSettingEntry(domain, settings?.siteSettings);
	const isLastUsedSite = siteEntry?.value === SITE_LAST_USED;
	const lastUsedKey = isLastUsedSite ? siteEntry.key : null;

	const target = resolvePreferredAccount(domain, settings);
	if (!target && !isLastUsedSite) {
		return { action: "none", siteKey };
	}

	const existing = getTabSiteContext(tabId, siteKey);
	const explicitCheck = isExplicitAccountSwitchUrl(url, domain);

	// 1. Explicit account URL or native switcher/auth endpoint.
	//    Exception: on a brand-new tab NOT opened from another Google tab,
	//    Google's servers frequently 302-redirect bare path-based URLs
	//    (mail.google.com/, one.google.com/, drive.google.com/, docs.google.com/document/...)
	//    directly to /u/0/ before tabs.onUpdated fires. Treat that first /u/0/
	//    hit as an uninitialized entry and redirect once to the preferred account.
	const isFreshDefaultServerRedirect =
		target !== null &&
		!existing?.initialized &&
		!openedFromGoogleTab &&
		!isFreshAuthReturn &&
		explicitCheck.reason === "path-account" &&
		explicitCheck.accountNum === 0 &&
		target.accountNum !== 0;

	if (explicitCheck.explicit && !isFreshDefaultServerRedirect) {
		// If this navigation is the completion of our own initial redirect,
		// clear redirectInProgress without marking it as a manual override.
		if (
			target !== null &&
			existing?.redirectInProgress &&
			explicitCheck.reason !== "service-auth-switch" &&
			explicitCheck.accountNum === target.accountNum
		) {
			setTabSiteContext(tabId, siteKey, {
				...existing,
				preferredAccount: target.accountNum,
				activeAccount: target.accountNum,
				initialized: true,
				manualOverride: false,
				redirectInProgress: false,
				updatedAt: now,
			});
			return {
				action: "preserved-session",
				siteKey,
				accountNum: target.accountNum,
				manualOverride: false,
			};
		}

		// For sites configured as "Last used", remember this switched account
		// strictly for that site key so future tabs of that site open with it.
		if (isLastUsedSite && lastUsedKey) {
			const record = buildLastUsedRecord(
				explicitCheck.accountNum,
				explicitCheck.accountEmail,
				settings?.accounts,
			);
			if (record) {
				try {
					const updated = await saveSiteLastUsedAccount(
						lastUsedKey,
						record,
						settings?.siteLastUsedAccounts,
					);
					if (updated && settings) {
						settings.siteLastUsedAccounts = updated;
					}
				} catch (error) {
					console.error(
						"[G-Account Switcher] Could not save site last-used account:",
						error,
					);
				}

				setTabSiteContext(tabId, siteKey, {
					preferredAccount: record.index,
					activeAccount: record.index,
					initialized: true,
					manualOverride: false,
					redirectInProgress: false,
					updatedAt: now,
				});

				return {
					action: "recorded-last-used",
					siteKey,
					lastUsedKey,
					accountNum: record.index,
					manualOverride: false,
					reason: explicitCheck.reason,
				};
			}
		}

		let manualOverride = true;
		if (target !== null) {
			if (explicitCheck.reason === "service-auth-switch") {
				if (explicitCheck.accountNum !== null) {
					manualOverride = explicitCheck.accountNum !== target.accountNum;
				} else if (explicitCheck.accountEmail && target.email) {
					manualOverride = explicitCheck.accountEmail !== target.email;
				} else {
					manualOverride = true;
				}
			} else if (explicitCheck.accountNum !== null) {
				manualOverride = explicitCheck.accountNum !== target.accountNum;
			} else if (explicitCheck.accountEmail && target.email) {
				manualOverride = explicitCheck.accountEmail !== target.email;
			}
		}

		setTabSiteContext(tabId, siteKey, {
			preferredAccount: target?.accountNum ?? null,
			activeAccount: explicitCheck.accountNum,
			initialized: true,
			manualOverride,
			redirectInProgress: false,
			updatedAt: now,
		});

		return {
			action: "respected-explicit",
			siteKey,
			accountNum: explicitCheck.accountNum,
			manualOverride,
			reason: explicitCheck.reason,
		};
	}

	// 2. Bare URL immediately after an accounts.google.com / accounts.youtube.com
	//    round-trip (e.g. YouTube switching cookies via accounts.youtube.com and
	//    returning to bare youtube.com). Respect the completed auth flow.
	if (isFreshAuthReturn) {
		setTabSiteContext(tabId, siteKey, {
			preferredAccount: target?.accountNum ?? null,
			activeAccount: existing?.activeAccount ?? null,
			initialized: true,
			manualOverride: !isLastUsedSite,
			redirectInProgress: false,
			updatedAt: now,
		});
		return {
			action: "respected-explicit",
			siteKey,
			accountNum: existing?.activeAccount ?? null,
			manualOverride: !isLastUsedSite,
			reason: "auth-flow-return",
		};
	}

	// 3. Already initialized in this tab (covers SPA navigations, stripped
	//    authuser= on YouTube/Docs/Play, reloads, back/forward, and overrides).
	if (existing?.initialized) {
		if (existing.redirectInProgress) {
			setTabSiteContext(tabId, siteKey, {
				...existing,
				redirectInProgress: false,
				updatedAt: now,
			});
		}
		return {
			action: "preserved-session",
			siteKey,
			accountNum: existing.activeAccount,
			manualOverride: Boolean(existing.manualOverride),
		};
	}

	// 4. SITE_LAST_USED with no recorded account yet — wait for user's first switch
	if (!target) {
		setTabSiteContext(tabId, siteKey, {
			preferredAccount: null,
			activeAccount: null,
			initialized: true,
			manualOverride: false,
			redirectInProgress: false,
			updatedAt: now,
		});
		return { action: "none", siteKey };
	}

	// 5. Fresh bare navigation to a configured service → apply preferred account once
	const newUrl = buildDefaultOnlyTargetUrl(url, match, target.accountNum);
	if (!newUrl || newUrl === url) {
		setTabSiteContext(tabId, siteKey, {
			preferredAccount: target.accountNum,
			activeAccount: target.accountNum,
			initialized: true,
			manualOverride: false,
			redirectInProgress: false,
			updatedAt: now,
		});
		return { action: "none", siteKey };
	}

	// Record context BEFORE calling tabs.update so concurrent events or
	// parameter-stripping redirects never loop.
	setTabSiteContext(tabId, siteKey, {
		preferredAccount: target.accountNum,
		activeAccount: target.accountNum,
		initialized: true,
		manualOverride: false,
		redirectInProgress: true,
		updatedAt: now,
	});

	try {
		await chrome.tabs.update(tabId, { url: newUrl });
		console.log(`[G-Account Switcher] Default Only: ${url} → ${newUrl}`);
		return {
			action: "redirected",
			siteKey,
			accountNum: target.accountNum,
			url: newUrl,
		};
	} catch (error) {
		forgetTabSiteContext(tabId, siteKey);
		console.error("[G-Account Switcher] Default Only redirect failed:", error);
		return { action: "none", siteKey };
	}
}

/**
 * Reset a tab's temporary manual override for its current Google service and
 * navigate it back to the configured preferred account.
 *
 * @param {number} tabId
 * @param {string} url
 * @param {Object} settings
 * @returns {Promise<boolean>} True if the tab was navigated to its preferred account
 */
export async function resetTabOverride(tabId, url, settings) {
	const match = resolveDefaultOnlyDomain(url, {
		allowGenericGoogleFallback: Boolean(settings?.globalAccountEnabled),
	});
	if (!match) return false;

	const target = resolvePreferredAccount(match.domain, settings);
	if (!target) return false;

	await loadTabState();
	const siteKey = target.key;
	clearTabAuthFlow(tabId);
	forgetTabSiteContext(tabId, siteKey);

	const newUrl = buildDefaultOnlyTargetUrl(url, match, target.accountNum, {
		force: true,
	});
	if (!newUrl || newUrl === url) {
		setTabSiteContext(tabId, siteKey, {
			preferredAccount: target.accountNum,
			activeAccount: target.accountNum,
			initialized: true,
			manualOverride: false,
			redirectInProgress: false,
			updatedAt: Date.now(),
		});
		return false;
	}

	setTabSiteContext(tabId, siteKey, {
		preferredAccount: target.accountNum,
		activeAccount: target.accountNum,
		initialized: true,
		manualOverride: false,
		redirectInProgress: true,
		updatedAt: Date.now(),
	});

	try {
		await chrome.tabs.update(tabId, { url: newUrl });
		console.log(`[G-Account Switcher] Reset override: ${url} → ${newUrl}`);
		return true;
	} catch (error) {
		forgetTabSiteContext(tabId, siteKey);
		console.error("[G-Account Switcher] Reset override failed:", error);
		return false;
	}
}

/**
 * Read the current tab's Default Only context and override status for popup UI.
 *
 * @param {number} tabId
 * @param {string} url
 * @param {Object} settings
 * @returns {Promise<Object|null>}
 */
export async function getTabOverrideStatus(tabId, url, settings) {
	const match = resolveDefaultOnlyDomain(url, {
		allowGenericGoogleFallback: Boolean(settings?.globalAccountEnabled),
	});
	if (!match) return null;

	const siteKey = getSiteKey(match.domain);
	const siteEntry = getSiteSettingEntry(match.domain, settings?.siteSettings);
	const target = resolvePreferredAccount(match.domain, settings);
	await loadTabState();
	const context = getTabSiteContext(tabId, siteKey);

	return {
		siteKey,
		settingKey: siteEntry?.key ?? siteKey,
		inherited: Boolean(siteEntry?.inherited),
		isLastUsed: siteEntry?.value === SITE_LAST_USED,
		configured: target !== null || siteEntry?.value === SITE_LAST_USED,
		preferredAccount: target?.accountNum ?? null,
		preferredEmail: target?.email ?? "",
		context,
		hasManualOverride: Boolean(context?.manualOverride),
	};
}

/**
 * Mark already-open configured Google tabs as initialized after extension
 * install/update so they are not disrupted on their next navigation.
 *
 * @param {Object} settings
 */
export async function restoreDefaultOnlyTabStates(settings) {
	try {
		await loadTabState();
		const tabs = await chrome.tabs.query({});
		let restored = 0;

		for (const tab of tabs) {
			if (!tab.url || !tab.id) continue;

			const match = resolveDefaultOnlyDomain(tab.url, {
				allowGenericGoogleFallback: Boolean(settings?.globalAccountEnabled),
			});
			if (!match) continue;

			const target = resolvePreferredAccount(match.domain, settings);
			if (!target) continue;

			const extracted = extractAccount(tab.url, match.domain);
			const manualOverride =
				extracted !== null && extracted !== target.accountNum;

			setTabSiteContext(tab.id, target.key, {
				preferredAccount: target.accountNum,
				activeAccount: extracted,
				initialized: true,
				manualOverride,
				redirectInProgress: false,
				updatedAt: Date.now(),
			});
			restored++;
		}

		if (restored > 0) {
			console.log(
				`[G-Account Switcher] Restored Default Only state for ${restored} open tab(s)`,
			);
		}
	} catch (error) {
		console.error(
			"[G-Account Switcher] Failed to restore Default Only tab states:",
			error,
		);
	}
}
