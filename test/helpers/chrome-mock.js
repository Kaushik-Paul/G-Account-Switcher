/**
 * Minimal in-memory stand-in for the parts of the `chrome` API the
 * extension's logic touches. Install with `installChrome()`; it returns the
 * mock so tests can inspect calls and tweak behaviour.
 */
function makeArea(data, mock) {
	return {
		async get(keys) {
			if (mock.failStorageReads) throw new Error("storage unavailable");
			if (keys === null || keys === undefined) return structuredClone(data);
			if (typeof keys === "string") keys = [keys];
			const out = {};
			if (Array.isArray(keys)) {
				for (const key of keys)
					if (key in data) out[key] = structuredClone(data[key]);
			} else {
				// object form: the values are defaults
				for (const [key, fallback] of Object.entries(keys)) {
					out[key] = key in data ? structuredClone(data[key]) : fallback;
				}
			}
			return out;
		},
		async set(items) {
			Object.assign(data, structuredClone(items));
		},
		async remove(keys) {
			for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key];
		},
	};
}

function makeEvent() {
	const listeners = [];
	return {
		addListener(fn) {
			listeners.push(fn);
		},
		removeListener(fn) {
			const idx = listeners.indexOf(fn);
			if (idx !== -1) listeners.splice(idx, 1);
		},
		async emit(...args) {
			const results = [];
			for (const fn of [...listeners]) {
				results.push(await fn(...args));
			}
			return results;
		},
		listeners,
	};
}

export function installChrome({ withSession = true } = {}) {
	const sessionData = {};

	const events = {
		cookiesChanged: makeEvent(),
		storageChanged: makeEvent(),
		tabsCreated: makeEvent(),
		tabsUpdated: makeEvent(),
		tabsRemoved: makeEvent(),
		runtimeMessage: makeEvent(),
		runtimeInstalled: makeEvent(),
	};

	const mock = {
		tabUpdates: [],
		tabReloads: [],
		openTabs: [],
		tabsById: {},
		scriptResultsByTab: {},
		messages: [],
		badge: { text: "", color: "" },
		failNextTabUpdate: false,
		failStorageReads: false,
		sessionGetDelay: 0,
		sessionData,
		localData: {},
		syncData: {},
		events,
		dnr: {
			rules: [],
			inFlight: 0,
			maxInFlight: 0,
			errors: [],
		},
	};

	const chrome = {
		action: {
			setBadgeText({ text }) {
				mock.badge.text = text;
			},
			setBadgeBackgroundColor({ color }) {
				mock.badge.color = color;
			},
		},
		cookies: {
			onChanged: events.cookiesChanged,
		},
		runtime: {
			onMessage: events.runtimeMessage,
			onInstalled: events.runtimeInstalled,
			async sendMessage(msg) {
				mock.messages.push(msg);
			},
		},
		scripting: {
			async executeScript({ target }) {
				return mock.scriptResultsByTab[target?.tabId] || [];
			},
		},
		tabs: {
			onCreated: events.tabsCreated,
			onUpdated: events.tabsUpdated,
			onRemoved: events.tabsRemoved,
			async get(tabId) {
				if (tabId in mock.tabsById) return mock.tabsById[tabId];
				const found = mock.openTabs.find((t) => t.id === tabId);
				if (found) return found;
				throw new Error(`No tab with id ${tabId}`);
			},
			async reload(tabId) {
				mock.tabReloads.push(tabId);
			},
			async update(tabId, props) {
				if (mock.failNextTabUpdate) {
					mock.failNextTabUpdate = false;
					throw new Error("No tab with id");
				}
				mock.tabUpdates.push({ tabId, ...props });
				if (tabId in mock.tabsById && props.url) {
					mock.tabsById[tabId] = { ...mock.tabsById[tabId], url: props.url };
				}
			},
			async query() {
				return mock.openTabs;
			},
		},
		declarativeNetRequest: {
			async getDynamicRules() {
				await tick();
				return structuredClone(mock.dnr.rules);
			},
			async updateDynamicRules({ removeRuleIds = [], addRules = [] }) {
				mock.dnr.inFlight++;
				mock.dnr.maxInFlight = Math.max(
					mock.dnr.maxInFlight,
					mock.dnr.inFlight,
				);
				try {
					await tick();
					// Behave like Chrome: ids must be unique after removal
					const remaining = mock.dnr.rules.filter(
						(r) => !removeRuleIds.includes(r.id),
					);
					for (const rule of addRules) {
						if (remaining.some((r) => r.id === rule.id)) {
							const error = new Error(
								`Rule with id ${rule.id} does not have a unique ID.`,
							);
							mock.dnr.errors.push(error);
							throw error;
						}
						remaining.push(rule);
					}
					mock.dnr.rules = remaining;
				} finally {
					mock.dnr.inFlight--;
				}
			},
		},
	};

	chrome.storage = {
		local: makeArea(mock.localData, mock),
		sync: makeArea(mock.syncData, mock),
		onChanged: events.storageChanged,
	};

	if (withSession) {
		chrome.storage.session = {
			async get(key) {
				// Like a real read, the snapshot is taken when the call is made
				const snapshot =
					key in sessionData
						? { [key]: structuredClone(sessionData[key]) }
						: {};
				if (mock.sessionGetDelay) {
					await new Promise((r) => setTimeout(r, mock.sessionGetDelay));
				}
				return snapshot;
			},
			async set(items) {
				Object.assign(sessionData, structuredClone(items));
			},
		};
	}

	globalThis.chrome = chrome;
	return mock;
}

export function uninstallChrome() {
	delete globalThis.chrome;
}

function tick() {
	return new Promise((resolve) => setTimeout(resolve, 2));
}
