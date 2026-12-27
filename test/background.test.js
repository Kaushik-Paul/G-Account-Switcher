import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { MODES, SITE_LAST_USED } from "../src/lib/constants.js";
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

	it("respects new tabs opened from a Google tab switcher while redirecting fresh /u/0/ tabs to Account B", async () => {
		mock.localData.enabled = true;
		mock.localData.mode = MODES.DEFAULT_ONLY;
		mock.localData.globalAccountEnabled = true;
		mock.localData.defaultAccount = 1;
		mock.localData.defaultAccountEmail = "b@example.com";
		mock.localData.accounts = [
			{ index: 0, email: "a@example.com" },
			{ index: 1, email: "b@example.com" },
		];
		mock.localData.siteSettings = {};

		await loadBackground();

		// Tab 30 opened fresh (no openerTabId) -> Google 302'd to /u/0/ -> redirects to /u/1/
		await mock.events.tabsUpdated.emit(
			30,
			{ url: "https://mail.google.com/mail/u/0/#inbox" },
			{ id: 30 },
		);
		assert.equal(mock.tabUpdates.length, 1);
		assert.equal(
			mock.tabUpdates[0].url,
			"https://mail.google.com/mail/u/1/#inbox",
		);

		// Tab 31 opened from Tab 30 (Gmail native switcher) -> stays on /u/0/
		mock.tabsById[30] = {
			id: 30,
			url: "https://mail.google.com/mail/u/1/#inbox",
		};
		await mock.events.tabsUpdated.emit(
			31,
			{ url: "https://mail.google.com/mail/u/0/#inbox" },
			{ id: 31, openerTabId: 30 },
		);
		assert.equal(mock.tabUpdates.length, 1);

		// Tab 32 opens an unlisted Google service (Colab) -> redirects to Account B
		await mock.events.tabsUpdated.emit(
			32,
			{ url: "https://colab.research.google.com/" },
			{ id: 32 },
		);
		assert.equal(mock.tabUpdates.length, 2);
		assert.equal(
			mock.tabUpdates[1].url,
			"https://colab.research.google.com/?authuser=1",
		);
	});

	it("persists per-site Last Used for docs.google.com without wiping other tabs' overrides", async () => {
		mock.localData.enabled = true;
		mock.localData.mode = MODES.DEFAULT_ONLY;
		mock.localData.globalAccountEnabled = true;
		mock.localData.defaultAccount = 1;
		mock.localData.defaultAccountEmail = "b@example.com";
		mock.localData.accounts = [
			{ index: 0, email: "a@example.com" },
			{ index: 1, email: "b@example.com" },
			{ index: 2, email: "c@example.com" },
		];
		mock.localData.siteSettings = {
			"docs.google.com": SITE_LAST_USED,
			"console.cloud.google.com": 0,
		};
		mock.localData.siteAccountEmails = {
			"console.cloud.google.com": "a@example.com",
		};

		await loadBackground();

		// Tab 40 manually switches YouTube to Account A
		await mock.events.tabsUpdated.emit(
			40,
			{ url: "https://www.youtube.com/?authuser=0" },
			{ id: 40 },
		);

		// Tab 41 switches Docs to Account C -> records siteLastUsedAccounts["docs.google.com"]
		await mock.events.tabsUpdated.emit(
			41,
			{ url: "https://docs.google.com/document/u/2/" },
			{ id: 41 },
		);
		await mock.events.storageChanged.emit(
			{
				siteLastUsedAccounts: {
					oldValue: {},
					newValue: {
						"docs.google.com": { index: 2, email: "c@example.com" },
					},
				},
			},
			"local",
		);

		// Tab 40's YouTube manual override must still be preserved (not cleared!)
		await mock.events.tabsUpdated.emit(
			40,
			{ url: "https://www.youtube.com/watch?v=still-account-a" },
			{ id: 40 },
		);
		assert.equal(mock.tabUpdates.length, 0);

		// Tab 42 opens bare Google Docs -> uses remembered Account C
		await mock.events.tabsUpdated.emit(
			42,
			{ url: "https://docs.google.com/document/d/doc1/edit" },
			{ id: 42 },
		);
		assert.equal(mock.tabUpdates.length, 1);
		assert.equal(
			mock.tabUpdates[0].url,
			"https://docs.google.com/document/d/doc1/edit?authuser=2",
		);

		// Tab 43 opens GCP Console -> always uses Account A
		await mock.events.tabsUpdated.emit(
			43,
			{ url: "https://console.cloud.google.com/welcome" },
			{ id: 43 },
		);
		assert.equal(mock.tabUpdates.length, 2);
		assert.equal(
			mock.tabUpdates[1].url,
			"https://console.cloud.google.com/welcome?authuser=0",
		);
	});

	it("records Last Used on status=complete DOM inspection and tabs.onCreated pendingUrl, and answers detectTabAccount", async () => {
		mock.localData.enabled = true;
		mock.localData.mode = MODES.DEFAULT_ONLY;
		mock.localData.accounts = [
			{ index: 0, email: "a@example.com" },
			{ index: 1, email: "b@example.com" },
			{ index: 2, email: "c@example.com" },
		];
		mock.localData.siteSettings = {
			"docs.google.com/spreadsheets": SITE_LAST_USED,
			"cloud.google.com": SITE_LAST_USED,
		};

		await loadBackground();

		// 1. Tab 50 finishes loading bare Google Sheets -> One Bar reports c@example.com
		mock.scriptResultsByTab[50] = [
			{ result: { email: "c@example.com", index: null } },
		];
		await mock.events.tabsUpdated.emit(
			50,
			{ status: "complete" },
			{ id: 50, url: "https://docs.google.com/spreadsheets/d/abc/edit" },
		);
		assert.deepEqual(
			mock.localData.siteLastUsedAccounts["docs.google.com/spreadsheets"],
			{ index: 2, email: "c@example.com" },
		);

		// 2. Popup asks detectTabAccount for tab 50 -> gets Account 2
		const detected = await sendMessage(mock, {
			type: "detectTabAccount",
			tabId: 50,
		});
		assert.equal(detected.success, true);
		assert.deepEqual(detected.record, { index: 2, email: "c@example.com" });

		// 3. New tab created on cloud.google.com with pendingUrl ?authuser=0 records it immediately
		await mock.events.tabsCreated.emit({
			id: 51,
			pendingUrl: "https://cloud.google.com/?authuser=0",
		});
		assert.deepEqual(mock.localData.siteLastUsedAccounts["cloud.google.com"], {
			index: 0,
			email: "a@example.com",
		});
	});

	it("preserves open GCP Console tab after enabling Last Used and remembers switch from Account B to Account A", async () => {
		mock.localData.enabled = true;
		mock.localData.mode = MODES.DEFAULT_ONLY;
		mock.localData.globalAccountEnabled = true;
		mock.localData.defaultAccount = 1;
		mock.localData.defaultAccountEmail = "b@example.com";
		mock.localData.accounts = [
			{ index: 0, email: "a@example.com" },
			{ index: 1, email: "b@example.com" },
		];
		mock.localData.siteSettings = {};

		await loadBackground();

		// 1. User opens GCP Console -> redirected to Global Default Account B
		await mock.events.tabsUpdated.emit(
			60,
			{ url: "https://console.cloud.google.com/" },
			{ id: 60 },
		);
		assert.equal(mock.tabUpdates.length, 1);
		assert.equal(
			mock.tabUpdates[0].url,
			"https://console.cloud.google.com/?authuser=1",
		);
		mock.openTabs = [
			{
				id: 60,
				url: "https://console.cloud.google.com/welcome?project=demo",
			},
		];

		// 2. User clicks Last Used in popup -> seeds Account B & fires storage.onChanged
		mock.localData.siteSettings = {
			"console.cloud.google.com": SITE_LAST_USED,
		};
		mock.localData.siteLastUsedAccounts = {
			"console.cloud.google.com": { index: 1, email: "b@example.com" },
		};
		await mock.events.storageChanged.emit(
			{
				siteSettings: {
					oldValue: {},
					newValue: { "console.cloud.google.com": SITE_LAST_USED },
				},
				siteLastUsedAccounts: {
					oldValue: {},
					newValue: {
						"console.cloud.google.com": { index: 1, email: "b@example.com" },
					},
				},
			},
			"local",
		);

		// 3. User switches from Account B to Account A inside GCP Console; even if
		//    GCP strips ?authuser=0 to a bare URL, Tab 60 must NOT be hijacked back to B!
		await mock.events.tabsUpdated.emit(
			60,
			{ url: "https://console.cloud.google.com/welcome" },
			{ id: 60 },
		);
		assert.equal(mock.tabUpdates.length, 1);

		// 4. Page completes loading as Account A (top frame wins over any subframe)
		mock.scriptResultsByTab[60] = [
			{
				frameId: 1,
				result: { email: "", index: 1, isTopFrame: false },
			},
			{
				frameId: 0,
				result: { email: "a@example.com", index: null, isTopFrame: true },
			},
		];
		await mock.events.tabsUpdated.emit(
			60,
			{ status: "complete" },
			{ id: 60, url: "https://console.cloud.google.com/welcome" },
		);
		assert.deepEqual(
			mock.localData.siteLastUsedAccounts["console.cloud.google.com"],
			{ index: 0, email: "a@example.com" },
		);

		// 5. Re-opening GCP Console in a fresh Tab 61 opens in Account A (index 0), NOT Account B!
		await mock.events.tabsUpdated.emit(
			61,
			{ url: "https://console.cloud.google.com/" },
			{ id: 61 },
		);
		assert.equal(mock.tabUpdates.length, 2);
		assert.equal(
			mock.tabUpdates[1].url,
			"https://console.cloud.google.com/?authuser=0",
		);
	});

	it("overrides Google Search's outgoing ?authuser=1 when clicking into a site with Last Used or pinned account", async () => {
		mock.localData.enabled = true;
		mock.localData.mode = MODES.DEFAULT_ONLY;
		mock.localData.globalAccountEnabled = true;
		mock.localData.defaultAccount = 1;
		mock.localData.defaultAccountEmail = "b@example.com";
		mock.localData.accounts = [
			{ index: 0, email: "a@example.com" },
			{ index: 1, email: "b@example.com" },
		];
		mock.localData.siteSettings = {
			"cloud.google.com": SITE_LAST_USED,
			"console.cloud.google.com": 0,
		};
		mock.localData.siteAccountEmails = {
			"console.cloud.google.com": "a@example.com",
		};
		mock.localData.siteLastUsedAccounts = {
			"cloud.google.com": { index: 1, email: "b@example.com" },
		};

		await loadBackground();

		// 1. User is on cloud.google.com and switches via Google switcher to Account 0
		await mock.events.tabsUpdated.emit(
			70,
			{ url: "https://cloud.google.com/?authuser=0&pageId=none" },
			{ id: 70 },
		);
		assert.deepEqual(mock.localData.siteLastUsedAccounts["cloud.google.com"], {
			index: 0,
			email: "a@example.com",
		});

		// 2. User returns to Google Search (signed in as Account 1) and clicks the
		//    search result link `https://cloud.google.com/?authuser=1` in the same tab
		await mock.events.tabsUpdated.emit(
			71,
			{ url: "https://www.google.com/search?q=gcp" },
			{ id: 71 },
		);
		mock.tabUpdates.length = 0;

		await mock.events.tabsUpdated.emit(
			71,
			{ url: "https://cloud.google.com/?authuser=1" },
			{ id: 71 },
		);
		// Must rewrite Search's ?authuser=1 to cloud.google.com's Last Used Account 0
		// AND must NOT overwrite siteLastUsedAccounts["cloud.google.com"] back to 1!
		assert.equal(mock.tabUpdates.length, 1);
		assert.equal(
			mock.tabUpdates[0].url,
			"https://cloud.google.com/?authuser=0",
		);
		assert.deepEqual(mock.localData.siteLastUsedAccounts["cloud.google.com"], {
			index: 0,
			email: "a@example.com",
		});

		// 3. Ctrl+Click from Google Search into a new tab for cloud.google.com/?authuser=1
		//    must neither clobber Last Used on tabs.onCreated nor stay on Account 1
		mock.tabsById[72] = { id: 72, url: "https://www.google.com/search?q=gcp" };
		await mock.events.tabsCreated.emit({
			id: 73,
			openerTabId: 72,
			pendingUrl: "https://cloud.google.com/?authuser=1",
		});
		assert.deepEqual(mock.localData.siteLastUsedAccounts["cloud.google.com"], {
			index: 0,
			email: "a@example.com",
		});
		await mock.events.tabsUpdated.emit(
			73,
			{ url: "https://cloud.google.com/?authuser=1" },
			{ id: 73, openerTabId: 72 },
		);
		assert.equal(mock.tabUpdates.length, 2);
		assert.equal(
			mock.tabUpdates[1].url,
			"https://cloud.google.com/?authuser=0",
		);

		// 4. Clicking Console from Google Search (?authuser=1) opens pinned Account 0
		await mock.events.tabsUpdated.emit(
			74,
			{ url: "https://console.cloud.google.com/?authuser=1" },
			{ id: 74, openerTabId: 72 },
		);
		assert.equal(mock.tabUpdates.length, 3);
		assert.equal(
			mock.tabUpdates[2].url,
			"https://console.cloud.google.com/?authuser=0",
		);
	});
});
