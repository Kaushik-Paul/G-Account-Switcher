/**
 * Per-tab state tracker, persisted in `chrome.storage.session`.
 *
 * Manages three session-scoped maps:
 *   1. `tabSyncedStates`  — Proactive mode anti-loop tracker ("tabId:siteKey" → accountNum)
 *   2. `tabContextStates` — Default Only mode per-tab context ("tabId:siteKey" → context object)
 *   3. `tabAuthFlows`     — Pending auth-host hops ("tabId" → { fromSiteKey, startedAt })
 *
 * Why storage.session: MV3 service workers (and Firefox event pages) are
 * unloaded after ~30 seconds of inactivity, which wipes any in-memory state.
 * Session storage survives that, but is cleared when the browser closes —
 * which is right, because tab IDs are not stable across restarts.
 *
 * The in-memory Maps act as write-through caches. If `storage.session` is not
 * available, the tracker degrades to memory-only.
 */

const SESSION_KEY = "tabSyncedStates";
const CONTEXT_SESSION_KEY = "tabContextStates";
const AUTH_FLOW_SESSION_KEY = "tabAuthFlows";
const LAST_SITE_SESSION_KEY = "tabLastSites";

const states = new Map();
const contextStates = new Map();
const authFlows = new Map();
const lastSites = new Map();
let loading = null;
// Bumped by clearTabState() so a storage read that was already in flight
// when the tracker was cleared cannot merge its stale snapshot back in.
let generation = 0;

function sessionArea() {
	try {
		return globalThis.chrome?.storage?.session ?? null;
	} catch {
		return null;
	}
}

function persistKey(key, map) {
	const area = sessionArea();
	if (!area) return;
	try {
		Promise.resolve(area.set({ [key]: Object.fromEntries(map) })).catch(
			(error) => {
				console.warn(
					"[G-Account Switcher] Could not persist tab state:",
					error,
				);
			},
		);
	} catch (error) {
		console.warn("[G-Account Switcher] Could not persist tab state:", error);
	}
}

function persist() {
	persistKey(SESSION_KEY, states);
}

function persistContexts() {
	persistKey(CONTEXT_SESSION_KEY, contextStates);
}

function persistAuthFlows() {
	persistKey(AUTH_FLOW_SESSION_KEY, authFlows);
}

function persistLastSites() {
	persistKey(LAST_SITE_SESSION_KEY, lastSites);
}

function trackingKey(tabId, siteKey) {
	return `${tabId}:${siteKey}`;
}

/**
 * Load persisted state into memory. Safe to call many times; the work runs
 * once. Event handlers must `await` this before reading state, otherwise the
 * first event after a service-worker restart would see an empty tracker.
 *
 * @returns {Promise<void>}
 */
export function loadTabState() {
	loading ??= (async () => {
		const area = sessionArea();
		if (!area) return;
		const startedAt = generation;
		try {
			const [syncedRes, contextRes, authFlowRes, lastSiteRes] =
				await Promise.all([
					area.get(SESSION_KEY),
					area.get(CONTEXT_SESSION_KEY),
					area.get(AUTH_FLOW_SESSION_KEY),
					area.get(LAST_SITE_SESSION_KEY),
				]);
			if (startedAt !== generation) return; // cleared while we were reading

			const storedSynced = syncedRes?.[SESSION_KEY] ?? {};
			for (const [key, value] of Object.entries(storedSynced)) {
				if (!states.has(key)) states.set(key, value);
			}

			const storedContexts = contextRes?.[CONTEXT_SESSION_KEY] ?? {};
			for (const [key, value] of Object.entries(storedContexts)) {
				if (!contextStates.has(key)) contextStates.set(key, value);
			}

			const storedAuthFlows = authFlowRes?.[AUTH_FLOW_SESSION_KEY] ?? {};
			for (const [key, value] of Object.entries(storedAuthFlows)) {
				if (!authFlows.has(key)) authFlows.set(key, value);
			}

			const storedLastSites = lastSiteRes?.[LAST_SITE_SESSION_KEY] ?? {};
			for (const [key, value] of Object.entries(storedLastSites)) {
				if (!lastSites.has(key)) lastSites.set(key, value);
			}
		} catch (error) {
			console.warn("[G-Account Switcher] Could not load tab state:", error);
		}
	})();
	return loading;
}

// ─── Proactive Mode Sync Tracker ───

/**
 * Has this tab already been synced to `accountNum` for `siteKey`?
 * Call `loadTabState()` first.
 */
export function isTabSynced(tabId, siteKey, accountNum) {
	return states.get(trackingKey(tabId, siteKey)) === accountNum;
}

/**
 * Record that a tab has been synced. Call `loadTabState()` first.
 */
export function recordTabSync(tabId, siteKey, accountNum) {
	states.set(trackingKey(tabId, siteKey), accountNum);
	persist();
}

/**
 * Forget a tab's sync record (used to roll back a failed redirect).
 */
export function forgetTabSync(tabId, siteKey) {
	if (states.delete(trackingKey(tabId, siteKey))) persist();
}

// ─── Default Only Mode Context Tracker ───

/**
 * Get the Default Only context for a tab+siteKey.
 * Call `loadTabState()` first.
 *
 * @param {number} tabId
 * @param {string} siteKey
 * @returns {Object|null}
 */
export function getTabSiteContext(tabId, siteKey) {
	return contextStates.get(trackingKey(tabId, siteKey)) ?? null;
}

/**
 * Get all Default Only contexts tracked for a tab.
 * Call `loadTabState()` first.
 *
 * @param {number} tabId
 * @returns {Array<Object>}
 */
export function getTabSiteContexts(tabId) {
	const prefix = `${tabId}:`;
	const out = [];
	for (const [key, value] of contextStates.entries()) {
		if (key.startsWith(prefix)) out.push(value);
	}
	return out;
}

/**
 * Save Default Only context for a tab+siteKey.
 * Call `loadTabState()` first.
 *
 * @param {number} tabId
 * @param {string} siteKey
 * @param {Object} context
 */
export function setTabSiteContext(tabId, siteKey, context) {
	contextStates.set(trackingKey(tabId, siteKey), {
		...context,
		tabId,
		siteKey,
	});
	persistContexts();
}

/**
 * Forget a single tab+siteKey Default Only context.
 *
 * @param {number} tabId
 * @param {string} siteKey
 */
export function forgetTabSiteContext(tabId, siteKey) {
	if (contextStates.delete(trackingKey(tabId, siteKey))) {
		persistContexts();
	}
}

/**
 * Remove Default Only contexts for other Google services in the same tab
 * when the tab navigates to a different service.
 * Call `loadTabState()` first.
 *
 * @param {number} tabId
 * @param {string} keepSiteKey
 */
export function cleanupOtherSitesForTab(tabId, keepSiteKey) {
	const prefix = `${tabId}:`;
	const keepKey = trackingKey(tabId, keepSiteKey);
	let changed = false;
	for (const key of [...contextStates.keys()]) {
		if (key.startsWith(prefix) && key !== keepKey) {
			contextStates.delete(key);
			changed = true;
		}
	}
	if (changed) persistContexts();
}

/**
 * Record that a tab entered a Google auth/account-switcher host
 * (e.g. accounts.google.com or accounts.youtube.com).
 * Call `loadTabState()` first.
 *
 * @param {number} tabId
 * @param {string|null} fromSiteKey
 * @param {number} [startedAt=Date.now()]
 * @param {{accountNum?: number|null, accountEmail?: string}} [extra]
 */
export function markTabAuthFlow(
	tabId,
	fromSiteKey = null,
	startedAt = Date.now(),
	extra = {},
) {
	const existing = authFlows.get(String(tabId));
	authFlows.set(String(tabId), {
		fromSiteKey: fromSiteKey ?? existing?.fromSiteKey ?? null,
		startedAt,
		accountNum:
			extra.accountNum !== undefined && extra.accountNum !== null
				? extra.accountNum
				: (existing?.accountNum ?? null),
		accountEmail: extra.accountEmail || existing?.accountEmail || "",
	});
	persistAuthFlows();
}

/**
 * Read a pending auth-flow record for a tab.
 * Call `loadTabState()` first.
 *
 * @param {number} tabId
 * @returns {{fromSiteKey: string|null, startedAt: number}|null}
 */
export function getTabAuthFlow(tabId) {
	return authFlows.get(String(tabId)) ?? null;
}

/**
 * Clear a pending auth-flow record for a tab.
 *
 * @param {number} tabId
 */
export function clearTabAuthFlow(tabId) {
	if (authFlows.delete(String(tabId))) {
		persistAuthFlows();
	}
}

/**
 * Record the most recent Google service `siteKey` visited in a tab (even for
 * unconfigured services like Google Search) so cross-service navigations can
 * distinguish incoming Search `?authuser=N` links from same-service switches.
 * Call `loadTabState()` first.
 *
 * @param {number} tabId
 * @param {string} siteKey
 */
export function setTabLastSite(tabId, siteKey) {
	if (!siteKey) return;
	const k = String(tabId);
	if (lastSites.get(k) === siteKey) return;
	lastSites.set(k, siteKey);
	persistLastSites();
}

/**
 * Read the most recent Google service `siteKey` visited in a tab.
 * Call `loadTabState()` first.
 *
 * @param {number} tabId
 * @returns {string|null}
 */
export function getTabLastSite(tabId) {
	return lastSites.get(String(tabId)) ?? null;
}

// ─── Global & Per-Tab Cleanup ───

/**
 * Forget everything across both trackers, so every tab starts fresh.
 * Called whenever settings change or extension is disabled.
 */
export function clearTabState() {
	// Anything still unloaded in storage.session is about to be overwritten,
	// so there is nothing left to load, and a read already in flight is stale.
	generation++;
	loading = Promise.resolve();
	const hadContexts = contextStates.size > 0;
	const hadAuthFlows = authFlows.size > 0;
	const hadLastSites = lastSites.size > 0;
	states.clear();
	contextStates.clear();
	authFlows.clear();
	lastSites.clear();
	persist();
	if (hadContexts) persistContexts();
	if (hadAuthFlows) persistAuthFlows();
	if (hadLastSites) persistLastSites();
}

/**
 * Forget every record for one tab. Called when the tab is closed or navigates
 * away from Google services.
 * @param {number} tabId
 */
export async function cleanupTabState(tabId) {
	await loadTabState();
	const prefix = `${tabId}:`;

	let syncedChanged = false;
	for (const key of [...states.keys()]) {
		if (key.startsWith(prefix)) {
			states.delete(key);
			syncedChanged = true;
		}
	}
	if (syncedChanged) persist();

	let contextsChanged = false;
	for (const key of [...contextStates.keys()]) {
		if (key.startsWith(prefix)) {
			contextStates.delete(key);
			contextsChanged = true;
		}
	}
	if (contextsChanged) persistContexts();

	if (authFlows.delete(String(tabId))) {
		persistAuthFlows();
	}

	if (lastSites.delete(String(tabId))) {
		persistLastSites();
	}
}

/**
 * Test hook: reset module state between tests.
 * @private
 */
export function _resetForTests() {
	states.clear();
	contextStates.clear();
	authFlows.clear();
	lastSites.clear();
	loading = null;
	generation = 0;
}
