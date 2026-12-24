import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { MODES } from "../src/lib/constants.js";
import { _resetForTests } from "../src/lib/tab-state.js";
import { installChrome, uninstallChrome } from "./helpers/chrome-mock.js";

let importSeq = 0;
async function loadBackground() {
	importSeq++;
	await import(`../src/background.js?test=${importSeq}`);
	// Allow initialize() microtasks + mock DNR tick to settle
	await new Promise((r) => setTimeout(r, 20));
}

function sendMessage(mock, msg) {
	return new Promise((resolve) => {
		for (const listener of mock.events.runtimeMessage.listeners) {
			listener(msg, {}, resolve);
		}
	});
}

const originalLog = console.log;
let mock;

beforeEach(() => {
	_resetForTests();
	mock = installChrome();
	console.log = () => {};
});

afterEach(() => {
	console.log = originalLog;
	uninstallChrome();
});

describe("background service worker integration", () => {
	it("installs zero DNR rules in default-only mode and handles fresh visit + manual switch + reset", async () => {
		mock.localData.enabled = true;
		mock.localData.mode = MODES.DEFAULT_ONLY;
		mock.localData.accounts = [
			{ index: 0, email: "a@example.com" },
			{ index: 1, email: "b@example.com" },
		];
		mock.localData.siteSettings = { "www.youtube.com": 1 };
		mock.localData.siteAccountEmails = { "www.youtube.com": "b@example.com" };

		await loadBackground();

		// Zero DNR rules in Default Only mode
		assert.equal(mock.dnr.rules.length, 0);

		// Fresh YouTube tab redirects to Account B (index 1)
		await mock.events.tabsUpdated.emit(
			10,
			{ url: "https://www.youtube.com/watch?v=abc" },
			{},
		);
		assert.equal(mock.tabUpdates.length, 1);
		assert.equal(
			mock.tabUpdates[0].url,
			"https://www.youtube.com/watch?v=abc&authuser=1",
		);

		// User manually switches to Account A (index 0)
		await mock.events.tabsUpdated.emit(
			10,
			{
				url: "https://www.youtube.com/signin?action_handle_signin=true&authuser=0&next=%2Fwatch%3Fv%3Dabc",
			},
			{},
		);
		await mock.events.tabsUpdated.emit(
			10,
			{ url: "https://www.youtube.com/watch?v=def" },
			{},
		);
		// Must NOT redirect back to B
		assert.equal(mock.tabUpdates.length, 1);

		// Popup queries getTabContext -> sees manual override
		mock.tabsById[10] = { id: 10, url: "https://www.youtube.com/watch?v=def" };
		const ctx = await sendMessage(mock, { type: "getTabContext", tabId: 10 });
		assert.equal(ctx.success, true);
		assert.equal(ctx.status.hasManualOverride, true);
		assert.equal(ctx.status.preferredAccount, 1);

		// User clicks "Reset temporary account override" in popup
		const reset = await sendMessage(mock, {
			type: "resetTabOverride",
			tabId: 10,
		});
		assert.equal(reset.success, true);
		assert.equal(mock.tabUpdates.length, 2);
		assert.equal(
			mock.tabUpdates[1].url,
			"https://www.youtube.com/watch?v=def&authuser=1",
		);
	});

	it("toggles DNR rules cleanly when switching between proactive, passive, and default-only modes", async () => {
		mock.localData.enabled = true;
		mock.localData.mode = MODES.PROACTIVE;
		mock.localData.siteSettings = { "www.youtube.com": 1 };

		await loadBackground();
		assert.equal(mock.dnr.rules.length, 1);

		// Switch to default-only -> removes DNR rules
		mock.localData.mode = MODES.DEFAULT_ONLY;
		await mock.events.storageChanged.emit(
			{ mode: { oldValue: MODES.PROACTIVE, newValue: MODES.DEFAULT_ONLY } },
			"local",
		);
		assert.equal(mock.dnr.rules.length, 0);

		// Switch to passive -> restores DNR rules, ignores bare URLs on tabs.onUpdated
		mock.localData.mode = MODES.PASSIVE;
		await mock.events.storageChanged.emit(
			{ mode: { oldValue: MODES.DEFAULT_ONLY, newValue: MODES.PASSIVE } },
			"local",
		);
		assert.equal(mock.dnr.rules.length, 1);

		await mock.events.tabsUpdated.emit(
			20,
			{ url: "https://www.youtube.com/" },
			{},
		);
		assert.equal(mock.tabUpdates.length, 0);
	});
});
