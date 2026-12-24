/**
 * Pure helpers for resolving preferred Google accounts using stable email
 * identifiers alongside numeric account indices.
 *
 * Google assigns numeric indices (0, 1, 2, ...) positionally based on sign-in
 * order. When an account is signed out or reordered, numeric indices shift.
 * Keeping an optional email mapping lets preferences follow the intended
 * account and avoids redirecting to an unrelated or signed-out account.
 */
import { getSiteKey, MAX_ACCOUNT_INDEX, SITE_DISABLED } from "./constants.js";

/**
 * Normalize an email address for case-insensitive matching.
 *
 * @param {*} email
 * @returns {string}
 */
export function normalizeEmail(email) {
	return typeof email === "string" ? email.trim().toLowerCase() : "";
}

/**
 * Find an account entry by normalized email address.
 *
 * @param {Array<{index: number, email?: string}>} accounts
 * @param {string} email
 * @returns {Object|null}
 */
export function findAccountByEmail(accounts, email) {
	const target = normalizeEmail(email);
	if (!target || !Array.isArray(accounts)) return null;
	return accounts.find((a) => normalizeEmail(a?.email) === target) ?? null;
}

/**
 * Find an account entry by numeric index.
 *
 * @param {Array<{index: number, email?: string}>} accounts
 * @param {number} index
 * @returns {Object|null}
 */
export function findAccountByIndex(accounts, index) {
	if (!Number.isInteger(index) || !Array.isArray(accounts)) return null;
	return accounts.find((a) => a?.index === index) ?? null;
}

/**
 * Resolve a configured account preference against the currently known accounts.
 *
 * Behavior:
 * - When detected accounts exist and `configuredEmail` is set, resolves by
 *   email so index reordering never targets the wrong account. If that email
 *   is not currently signed in, returns `available: false`.
 * - When detected accounts exist and no email is stored, verifies the numeric
 *   index exists in the detected list.
 * - When no accounts have been detected yet, trusts a valid numeric index
 *   (0..MAX_ACCOUNT_INDEX) for backward compatibility.
 *
 * @param {Object} params
 * @param {number} params.configuredIndex
 * @param {string} [params.configuredEmail]
 * @param {Array<{index: number, email?: string}>} [params.accounts]
 * @returns {{accountNum: number|null, email: string, available: boolean, resolvedBy: "email"|"index"|"unavailable"}}
 */
export function resolveAccountIndex({
	configuredIndex,
	configuredEmail = "",
	accounts = [],
}) {
	const normalizedEmail = normalizeEmail(configuredEmail);
	const hasDetectedAccounts = Array.isArray(accounts) && accounts.length > 0;

	if (hasDetectedAccounts) {
		if (normalizedEmail) {
			const matched = findAccountByEmail(accounts, normalizedEmail);
			if (matched) {
				return {
					accountNum: matched.index,
					email: normalizeEmail(matched.email),
					available: true,
					resolvedBy: "email",
				};
			}
			return {
				accountNum: null,
				email: normalizedEmail,
				available: false,
				resolvedBy: "unavailable",
			};
		}

		const byIndex = findAccountByIndex(accounts, configuredIndex);
		if (byIndex) {
			return {
				accountNum: byIndex.index,
				email: normalizeEmail(byIndex.email),
				available: true,
				resolvedBy: "index",
			};
		}

		return {
			accountNum: null,
			email: "",
			available: false,
			resolvedBy: "unavailable",
		};
	}

	if (
		Number.isInteger(configuredIndex) &&
		configuredIndex >= 0 &&
		configuredIndex <= MAX_ACCOUNT_INDEX
	) {
		return {
			accountNum: configuredIndex,
			email: normalizedEmail,
			available: true,
			resolvedBy: "index",
		};
	}

	return {
		accountNum: null,
		email: normalizedEmail,
		available: false,
		resolvedBy: "unavailable",
	};
}

/**
 * Resolve the preferred account for a matched GOOGLE_DOMAINS entry.
 *
 * Returns null if the site is disabled, unconfigured (with global default off),
 * or its preferred account is currently signed out / unavailable.
 *
 * @param {Object} domain - A GOOGLE_DOMAINS entry
 * @param {Object} settings - Extension settings snapshot
 * @returns {{key: string, accountNum: number, email: string, source: "site"|"global", resolvedBy: "email"|"index"}|null}
 */
export function resolvePreferredAccount(domain, settings) {
	if (!domain || !settings) return null;

	const siteSettings = settings.siteSettings || {};
	const siteAccountEmails = settings.siteAccountEmails || {};
	const accounts = settings.accounts || [];
	const key = getSiteKey(domain);
	const hasSiteSetting = key in siteSettings;

	if (hasSiteSetting) {
		const siteValue = siteSettings[key];
		if (siteValue === SITE_DISABLED) return null;

		const resolved = resolveAccountIndex({
			configuredIndex: siteValue,
			configuredEmail: siteAccountEmails[key],
			accounts,
		});
		if (!resolved.available) return null;

		return {
			key,
			accountNum: resolved.accountNum,
			email: resolved.email,
			source: "site",
			resolvedBy: resolved.resolvedBy,
		};
	}

	if (!settings.globalAccountEnabled) return null;

	const resolved = resolveAccountIndex({
		configuredIndex: settings.defaultAccount,
		configuredEmail: settings.defaultAccountEmail,
		accounts,
	});
	if (!resolved.available) return null;

	return {
		key,
		accountNum: resolved.accountNum,
		email: resolved.email,
		source: "global",
		resolvedBy: resolved.resolvedBy,
	};
}

/**
 * Reconcile stored site/global preferences with freshly detected accounts.
 *
 * - If a preference has a stored email and that email moved to a new index,
 *   updates the numeric index to match.
 * - If a preference has no stored email yet and the configured index matches
 *   a detected account with an email, backfills the email mapping so future
 *   reordering is handled automatically.
 * - If a preferred email is not currently signed in, keeps its email mapping
 *   intact (so signing back in restores it) and reports it as unavailable.
 *
 * @param {Object} settings
 * @param {Array<{index: number, email?: string}>} detectedAccounts
 * @returns {{changed: boolean, updates: Object, unavailableSiteKeys: string[], defaultUnavailable: boolean}}
 */
export function reconcilePreferencesWithAccounts(settings, detectedAccounts) {
	const siteSettings = { ...(settings?.siteSettings || {}) };
	const siteAccountEmails = { ...(settings?.siteAccountEmails || {}) };
	let defaultAccount = settings?.defaultAccount ?? 0;
	let defaultAccountEmail = normalizeEmail(settings?.defaultAccountEmail);
	const globalAccountEnabled = Boolean(settings?.globalAccountEnabled);

	const unavailableSiteKeys = [];
	let defaultUnavailable = false;
	let changed = false;

	if (!Array.isArray(detectedAccounts) || detectedAccounts.length === 0) {
		return {
			changed: false,
			updates: {
				siteSettings,
				siteAccountEmails,
				defaultAccount,
				defaultAccountEmail,
			},
			unavailableSiteKeys,
			defaultUnavailable,
		};
	}

	for (const [key, index] of Object.entries(siteSettings)) {
		if (index === SITE_DISABLED) continue;

		const storedEmail = normalizeEmail(siteAccountEmails[key]);
		if (storedEmail) {
			const matched = findAccountByEmail(detectedAccounts, storedEmail);
			if (matched) {
				if (matched.index !== index) {
					siteSettings[key] = matched.index;
					changed = true;
				}
				if (siteAccountEmails[key] !== storedEmail) {
					siteAccountEmails[key] = storedEmail;
					changed = true;
				}
			} else {
				unavailableSiteKeys.push(key);
			}
		} else {
			const byIndex = findAccountByIndex(detectedAccounts, index);
			const detectedEmail = normalizeEmail(byIndex?.email);
			if (detectedEmail) {
				siteAccountEmails[key] = detectedEmail;
				changed = true;
			} else if (!byIndex) {
				unavailableSiteKeys.push(key);
			}
		}
	}

	if (defaultAccountEmail) {
		const matched = findAccountByEmail(detectedAccounts, defaultAccountEmail);
		if (matched) {
			if (matched.index !== defaultAccount) {
				defaultAccount = matched.index;
				changed = true;
			}
			if (settings?.defaultAccountEmail !== defaultAccountEmail) {
				changed = true;
			}
		} else {
			defaultUnavailable = true;
		}
	} else if (globalAccountEnabled) {
		const byIndex = findAccountByIndex(detectedAccounts, defaultAccount);
		const detectedEmail = normalizeEmail(byIndex?.email);
		if (detectedEmail) {
			defaultAccountEmail = detectedEmail;
			changed = true;
		} else if (!byIndex) {
			defaultUnavailable = true;
		}
	}

	return {
		changed,
		updates: {
			siteSettings,
			siteAccountEmails,
			defaultAccount,
			defaultAccountEmail,
		},
		unavailableSiteKeys,
		defaultUnavailable,
	};
}
