import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { MODES, SITE_DISABLED, SITE_LAST_USED } from "../src/lib/constants.js";
import {
	getTabOverrideStatus,
	handleDefaultOnlyNavigation,
	isAuthFlowHost,
	isExplicitAccountSwitchUrl,
	recordLastUsedFromPendingUrl,
	recordLastUsedFromTabLoad,
	resetTabOverride,
	resolveDefaultOnlyDomain,
	restoreDefaultOnlyTabStates,
} from "../src/lib/default-only.js";
import {
	_resetForTests,
	cleanupTabState,
	clearTabState,
	getTabSiteContext,
	loadTabState,
} from "../src/lib/tab-state.js";
import { installChrome, uninstallChrome } from "./helpers/chrome-mock.js";

const ACCOUNTS = [
	{ index: 0, email: "account-a@example.com", name: "Account A" },
	{ index: 1, email: "account-b@example.com", name: "Account B" },
];

function makeSettings(overrides = {}) {
	return {
		enabled: true,
		mode: MODES.DEFAULT_ONLY,
		defaultAccount: 1,
		defaultAccountEmail: "account-b@example.com",
		globalAccountEnabled: false,
		accounts: ACCOUNTS,
		siteSettings: {
			"www.youtube.com": 1,
			"one.google.com": 1,
			"mail.google.com": 1,
			"drive.google.com": 0,
			"calendar.google.com": 1,
			"gemini.google.com": 1,
		},
		siteAccountEmails: {
			"www.youtube.com": "account-b@example.com",
			"one.google.com": "account-b@example.com",
			"mail.google.com": "account-b@example.com",
			"drive.google.com": "account-a@example.com",
			"calendar.google.com": "account-b@example.com",
			"gemini.google.com": "account-b@example.com",
		},
		...overrides,
	};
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

function restartWorker() {
	_resetForTests();
}

describe("Default Only helpers", () => {
	it("recognises Google auth-flow hosts", () => {
		assert.equal(isAuthFlowHost("accounts.google.com"), true);
		assert.equal(isAuthFlowHost("accounts.youtube.com"), true);
		assert.equal(isAuthFlowHost("www.youtube.com"), false);
		assert.equal(isAuthFlowHost("example.com"), false);
	});

	it("resolves gmail.com alias and bare roots for path-prefixed services", () => {
		const gmail = resolveDefaultOnlyDomain("https://gmail.com/");
		assert.equal(gmail.domain.host, "mail.google.com");
		assert.equal(gmail.isGmailAlias, true);

		const mailRoot = resolveDefaultOnlyDomain("https://mail.google.com/");
		assert.equal(mailRoot.domain.host, "mail.google.com");
		assert.equal(mailRoot.isBareRoot, true);

		const driveRoot = resolveDefaultOnlyDomain("https://drive.google.com/");
		assert.equal(driveRoot.domain.host, "drive.google.com");
		assert.equal(driveRoot.isBareRoot, true);

		const oneRoot = resolveDefaultOnlyDomain("https://one.google.com/");
		assert.equal(oneRoot.domain.host, "one.google.com");
		assert.equal(oneRoot.isBareRoot, false);
	});

	it("identifies explicit account URLs and YouTube switcher endpoints", () => {
		const yt = resolveDefaultOnlyDomain("https://www.youtube.com/").domain;
		const mail = resolveDefaultOnlyDomain(
			"https://mail.google.com/mail/",
		).domain;

		assert.equal(
			isExplicitAccountSwitchUrl("https://www.youtube.com/?authuser=0", yt)
				.explicit,
			true,
		);
		assert.equal(
			isExplicitAccountSwitchUrl(
				"https://www.youtube.com/signin?action_handle_signin=true&authuser=0&next=%2F",
				yt,
			).reason,
			"service-auth-switch",
		);
		assert.equal(
			isExplicitAccountSwitchUrl(
				"https://www.youtube.com/signin?action_handle_signin=true&pageid=12345&next=%2F",
				yt,
			).explicit,
			true,
		);
		assert.equal(
			isExplicitAccountSwitchUrl("https://www.youtube.com/watch?v=abc", yt)
				.explicit,
			false,
		);
		assert.equal(
			isExplicitAccountSwitchUrl(
				"https://mail.google.com/mail/u/0/#inbox",
				mail,
			).accountNum,
			0,
		);
	});
});

describe("Default Only — initial navigation and loop prevention", () => {
	it("redirects fresh YouTube tab and video links to preferred Account B without looping", async () => {
		const settings = makeSettings();

		// Fresh YouTube homepage
		const r1 = await handleDefaultOnlyNavigation(
			1,
			"https://www.youtube.com/",
			settings,
		);
		assert.equal(r1.action, "redirected");
		assert.equal(mock.tabUpdates[0].url, "https://www.youtube.com/?authuser=1");

		// Extension's own redirect lands with authuser=1
		const r2 = await handleDefaultOnlyNavigation(
			1,
			"https://www.youtube.com/?authuser=1",
			settings,
		);
		assert.equal(r2.action, "preserved-session");
		assert.equal(r2.manualOverride, false);

		// YouTube strips authuser=1 back to bare URL — must NOT loop
		const r3 = await handleDefaultOnlyNavigation(
			1,
			"https://www.youtube.com/",
			settings,
		);
		assert.equal(r3.action, "preserved-session");
		assert.equal(mock.tabUpdates.length, 1);

		// Fresh external video link in tab 2 preserves v and t query params
		const r4 = await handleDefaultOnlyNavigation(
			2,
			"https://www.youtube.com/watch?v=xyz&t=42#top",
			settings,
		);
		assert.equal(r4.action, "redirected");
		assert.equal(
			mock.tabUpdates[1].url,
			"https://www.youtube.com/watch?v=xyz&t=42&authuser=1#top",
		);
	});

	it("opens Google One, Gmail, gmail.com, Drive, and Gemini on their configured accounts", async () => {
		const settings = makeSettings();

		await handleDefaultOnlyNavigation(
			10,
			"https://one.google.com/storage",
			settings,
		);
		await handleDefaultOnlyNavigation(11, "https://gmail.com/", settings);
		await handleDefaultOnlyNavigation(12, "https://mail.google.com/", settings);
		await handleDefaultOnlyNavigation(
			13,
			"https://drive.google.com/",
			settings,
		);
		await handleDefaultOnlyNavigation(
			14,
			"https://gemini.google.com/app",
			settings,
		);

		assert.deepEqual(mock.tabUpdates, [
			{ tabId: 10, url: "https://one.google.com/u/1/storage" },
			{ tabId: 11, url: "https://mail.google.com/mail/u/1/" },
			{ tabId: 12, url: "https://mail.google.com/mail/u/1/" },
			{ tabId: 13, url: "https://drive.google.com/drive/u/0/" },
			{ tabId: 14, url: "https://gemini.google.com/u/1/app" },
		]);
	});

	it("rolls back state if chrome.tabs.update fails so a later navigation can retry", async () => {
		const settings = makeSettings();
		mock.failNextTabUpdate = true;
		const origError = console.error;
		console.error = () => {};

		const r1 = await handleDefaultOnlyNavigation(
			5,
			"https://www.youtube.com/",
			settings,
		);
		console.error = origError;
		assert.equal(r1.action, "none");

		const r2 = await handleDefaultOnlyNavigation(
			5,
			"https://www.youtube.com/",
			settings,
		);
		assert.equal(r2.action, "redirected");
		assert.equal(mock.tabUpdates.length, 1);
	});
});

describe("Default Only — manual account switching & override preservation", () => {
	it("respects YouTube native switch to Account A across videos, searches, back/forward, and switching back", async () => {
		const settings = makeSettings();

		// 1. Fresh YouTube tab → Account B
		await handleDefaultOnlyNavigation(7, "https://www.youtube.com/", settings);
		assert.equal(mock.tabUpdates.length, 1);

		// 2. User manually switches to Account A via YouTube's /signin endpoint
		const sw = await handleDefaultOnlyNavigation(
			7,
			"https://www.youtube.com/signin?action_handle_signin=true&authuser=0&next=%2F",
			settings,
		);
		assert.equal(sw.action, "respected-explicit");
		assert.equal(sw.manualOverride, true);
		assert.equal(sw.accountNum, 0);
		assert.equal(mock.tabUpdates.length, 1); // no redirect back to B!

		// 3. Navigate to a video, search, and go back — Account A preserved
		const v1 = await handleDefaultOnlyNavigation(
			7,
			"https://www.youtube.com/watch?v=video1",
			settings,
		);
		const s1 = await handleDefaultOnlyNavigation(
			7,
			"https://www.youtube.com/results?search_query=music",
			settings,
		);
		assert.equal(v1.action, "preserved-session");
		assert.equal(v1.manualOverride, true);
		assert.equal(s1.action, "preserved-session");
		assert.equal(s1.manualOverride, true);
		assert.equal(mock.tabUpdates.length, 1);

		// 4. User manually switches back to Account B
		const back = await handleDefaultOnlyNavigation(
			7,
			"https://www.youtube.com/?authuser=1",
			settings,
		);
		assert.equal(back.action, "respected-explicit");
		assert.equal(back.manualOverride, false);
		assert.equal(back.accountNum, 1);
		assert.equal(mock.tabUpdates.length, 1);

		// 5. Saved preferred account config was never mutated
		assert.equal(settings.siteSettings["www.youtube.com"], 1);
	});

	it("preserves manual switch across accounts.google.com / accounts.youtube.com bounce even when final URL is bare", async () => {
		const settings = makeSettings();
		const t0 = 1_000_000;

		// Open YouTube → Account B
		await handleDefaultOnlyNavigation(8, "https://www.youtube.com/", settings, {
			now: t0,
		});
		assert.equal(mock.tabUpdates.length, 1);

		// User clicks Switch Account → bounces via accounts.google.com & accounts.youtube.com
		const a1 = await handleDefaultOnlyNavigation(
			8,
			"https://accounts.google.com/AccountChooser?continue=https://www.youtube.com/",
			settings,
			{ now: t0 + 1000 },
		);
		assert.equal(a1.action, "preserved-auth-flow");

		const a2 = await handleDefaultOnlyNavigation(
			8,
			"https://accounts.youtube.com/accounts/SetSID?ssdc=1",
			settings,
			{ now: t0 + 2000 },
		);
		assert.equal(a2.action, "preserved-auth-flow");

		// Returns to bare youtube.com after cookie handoff → must NOT redirect back to B!
		const ret = await handleDefaultOnlyNavigation(
			8,
			"https://www.youtube.com/",
			settings,
			{ now: t0 + 3000 },
		);
		assert.equal(ret.action, "respected-explicit");
		assert.equal(ret.manualOverride, true);
		assert.equal(mock.tabUpdates.length, 1);
	});

	it("respects explicitly account-targeted URLs opened from a Google tab (e.g. Gmail native switcher opening new tab)", async () => {
		const settings = makeSettings();

		// Gmail native account picker opens Account A (/u/0/) in a new tab
		const res = await handleDefaultOnlyNavigation(
			20,
			"https://mail.google.com/mail/u/0/#inbox",
			settings,
			{ openedFromGoogleTab: true },
		);
		assert.equal(res.action, "respected-explicit");
		assert.equal(res.manualOverride, true);
		assert.equal(res.accountNum, 0);
		assert.equal(mock.tabUpdates.length, 0);

		// Subsequent navigation in that tab remains on Account A
		const next = await handleDefaultOnlyNavigation(
			20,
			"https://mail.google.com/mail/u/0/#sent",
			settings,
		);
		assert.equal(next.action, "respected-explicit");
		assert.equal(next.manualOverride, true);
		assert.equal(mock.tabUpdates.length, 0);
	});

	it("redirects a fresh tab's automatic Google /u/0/ 302 to Account B, then respects manual switch back to /u/0/", async () => {
		const settings = makeSettings();

		// Fresh tab typed mail.google.com or one.google.com -> Google 302'd to /u/0/
		const r1 = await handleDefaultOnlyNavigation(
			21,
			"https://one.google.com/u/0/home",
			settings,
			{ openedFromGoogleTab: false },
		);
		assert.equal(r1.action, "redirected");
		assert.equal(mock.tabUpdates[0].url, "https://one.google.com/u/1/home");

		// Extension's redirect lands on /u/1/home
		await handleDefaultOnlyNavigation(
			21,
			"https://one.google.com/u/1/home",
			settings,
		);

		// Now user manually switches to Account A (/u/0/) in the same tab -> respected!
		const sw = await handleDefaultOnlyNavigation(
			21,
			"https://one.google.com/u/0/home",
			settings,
		);
		assert.equal(sw.action, "respected-explicit");
		assert.equal(sw.manualOverride, true);
		assert.equal(mock.tabUpdates.length, 1);
	});

	it("opens ANY unlisted Google service on Account B when Global Default is enabled, and still respects manual switches", async () => {
		const settings = makeSettings({
			globalAccountEnabled: true,
			siteSettings: {},
			siteAccountEmails: {},
		});

		// Unlisted Google services (Colab, Classroom, Pay) open on Account B first time
		const r1 = await handleDefaultOnlyNavigation(
			22,
			"https://colab.research.google.com/",
			settings,
		);
		assert.equal(r1.action, "redirected");
		assert.equal(
			mock.tabUpdates[0].url,
			"https://colab.research.google.com/?authuser=1",
		);

		const r2 = await handleDefaultOnlyNavigation(
			23,
			"https://classroom.google.com/u/0/h",
			settings,
		);
		assert.equal(r2.action, "redirected");
		assert.equal(mock.tabUpdates[1].url, "https://classroom.google.com/u/1/h");

		// Manual switch on Classroom to /u/0/ is respected
		const sw = await handleDefaultOnlyNavigation(
			23,
			"https://classroom.google.com/u/0/h",
			settings,
		);
		assert.equal(sw.action, "respected-explicit");
		assert.equal(sw.manualOverride, true);
		assert.equal(mock.tabUpdates.length, 2);

		// Excluded hosts like music.youtube.com and consent.google.com are still ignored
		const ex = await handleDefaultOnlyNavigation(
			24,
			"https://music.youtube.com/",
			settings,
		);
		assert.equal(ex.action, "cleaned");
		assert.equal(mock.tabUpdates.length, 2);
	});

	it("opens a fresh independent YouTube tab on Account B even while another tab has manual override", async () => {
		const settings = makeSettings();

		// Tab 1 switches to Account A
		await handleDefaultOnlyNavigation(
			1,
			"https://www.youtube.com/?authuser=0",
			settings,
		);
		assert.equal(mock.tabUpdates.length, 0);

		// Fresh Tab 2 opens bare YouTube → Account B
		const res = await handleDefaultOnlyNavigation(
			2,
			"https://www.youtube.com/watch?v=fresh",
			settings,
		);
		assert.equal(res.action, "redirected");
		assert.equal(
			mock.tabUpdates[0].url,
			"https://www.youtube.com/watch?v=fresh&authuser=1",
		);
	});
});

describe("Default Only — tab lifecycle, service worker suspension, and reset", () => {
	it("persists manual override across MV3 service worker suspension", async () => {
		const settings = makeSettings();

		await handleDefaultOnlyNavigation(9, "https://www.youtube.com/", settings);
		await handleDefaultOnlyNavigation(
			9,
			"https://www.youtube.com/?authuser=0",
			settings,
		);

		restartWorker(); // simulate MV3 worker unload

		const afterRestart = await handleDefaultOnlyNavigation(
			9,
			"https://www.youtube.com/watch?v=after-sleep",
			settings,
		);
		assert.equal(afterRestart.action, "preserved-session");
		assert.equal(afterRestart.manualOverride, true);
		assert.equal(mock.tabUpdates.length, 1);
	});

	it("cleans up state when tab navigates away to non-Google site or another Google service", async () => {
		const settings = makeSettings();

		// Open YouTube in tab 3, manually switch to Account A
		await handleDefaultOnlyNavigation(
			3,
			"https://www.youtube.com/?authuser=0",
			settings,
		);
		assert.equal(mock.tabUpdates.length, 0);

		// Navigate away to non-Google site → cleans up tab 3 state
		const away = await handleDefaultOnlyNavigation(
			3,
			"https://example.com/",
			settings,
		);
		assert.equal(away.action, "cleaned");

		// Return to bare YouTube in tab 3 → treated as fresh visit → Account B
		const back = await handleDefaultOnlyNavigation(
			3,
			"https://www.youtube.com/",
			settings,
		);
		assert.equal(back.action, "redirected");
		assert.equal(mock.tabUpdates[0].url, "https://www.youtube.com/?authuser=1");

		// Navigate to another Google service (Google One) → cleans YouTube context, redirects One
		const one = await handleDefaultOnlyNavigation(
			3,
			"https://one.google.com/",
			settings,
		);
		assert.equal(one.action, "redirected");
		assert.equal(mock.tabUpdates[1].url, "https://one.google.com/u/1/");

		await loadTabState();
		assert.equal(getTabSiteContext(3, "www.youtube.com"), null);
		assert.ok(getTabSiteContext(3, "one.google.com"));
	});

	it("cleans up on tab close and on global settings reset", async () => {
		const settings = makeSettings();
		await handleDefaultOnlyNavigation(4, "https://www.youtube.com/", settings);
		await cleanupTabState(4);
		assert.equal(getTabSiteContext(4, "www.youtube.com"), null);

		await handleDefaultOnlyNavigation(5, "https://www.youtube.com/", settings);
		clearTabState();
		assert.equal(getTabSiteContext(5, "www.youtube.com"), null);
	});

	it("handles resetTabOverride to return an overridden tab back to preferred account", async () => {
		const settings = makeSettings();

		await handleDefaultOnlyNavigation(
			6,
			"https://mail.google.com/mail/u/0/#inbox",
			settings,
			{ openedFromGoogleTab: true },
		);
		const before = await getTabOverrideStatus(
			6,
			"https://mail.google.com/mail/u/0/#inbox",
			settings,
		);
		assert.equal(before.hasManualOverride, true);
		assert.equal(before.preferredAccount, 1);

		const didReset = await resetTabOverride(
			6,
			"https://mail.google.com/mail/u/0/#inbox",
			settings,
		);
		assert.equal(didReset, true);
		assert.equal(
			mock.tabUpdates[0].url,
			"https://mail.google.com/mail/u/1/#inbox",
		);

		const after = await getTabOverrideStatus(
			6,
			"https://mail.google.com/mail/u/1/#inbox",
			settings,
		);
		assert.equal(after.hasManualOverride, false);
	});

	it("does not redirect when preferred account is signed out, disabled, or unconfigured", async () => {
		// Preferred account signed out (only Account A signed in)
		const signedOut = makeSettings({
			accounts: [{ index: 0, email: "account-a@example.com" }],
		});
		const r1 = await handleDefaultOnlyNavigation(
			30,
			"https://www.youtube.com/",
			signedOut,
		);
		assert.equal(r1.action, "none");

		// Disabled site
		const disabled = makeSettings({
			siteSettings: { "www.youtube.com": SITE_DISABLED },
			globalAccountEnabled: true,
		});
		const r2 = await handleDefaultOnlyNavigation(
			31,
			"https://www.youtube.com/",
			disabled,
		);
		assert.equal(r2.action, "none");

		// Unconfigured site with global default off
		const unconfigured = makeSettings({
			siteSettings: {},
			globalAccountEnabled: false,
		});
		const r3 = await handleDefaultOnlyNavigation(
			32,
			"https://www.youtube.com/",
			unconfigured,
		);
		assert.equal(r3.action, "none");
		assert.equal(mock.tabUpdates.length, 0);
	});

	it("follows account reordering dynamically by email", async () => {
		// Account B moved from index 1 -> index 0
		const reordered = makeSettings({
			accounts: [
				{ index: 0, email: "account-b@example.com" },
				{ index: 1, email: "account-a@example.com" },
			],
		});
		const r = await handleDefaultOnlyNavigation(
			40,
			"https://www.youtube.com/watch?v=reordered",
			reordered,
		);
		assert.equal(r.action, "redirected");
		assert.equal(
			mock.tabUpdates[0].url,
			"https://www.youtube.com/watch?v=reordered&authuser=0",
		);
	});

	it("restores open tab states on install/update without disrupting them", async () => {
		const settings = makeSettings();
		mock.openTabs = [
			{ id: 101, url: "https://www.youtube.com/watch?v=open" },
			{ id: 102, url: "https://mail.google.com/mail/u/0/#inbox" },
			{ id: 103, url: "https://example.com/" },
		];

		await restoreDefaultOnlyTabStates(settings);

		const ytNext = await handleDefaultOnlyNavigation(
			101,
			"https://www.youtube.com/watch?v=next",
			settings,
		);
		assert.equal(ytNext.action, "preserved-session");

		const mailStatus = await getTabOverrideStatus(
			102,
			"https://mail.google.com/mail/u/0/#inbox",
			settings,
		);
		assert.equal(mailStatus.hasManualOverride, true);
		assert.equal(mock.tabUpdates.length, 0);
	});
});

describe("Default Only — per-site Last Used & GCP Console", () => {
	const THREE_ACCOUNTS = [
		{ index: 0, email: "account-a@example.com", name: "Account A" },
		{ index: 1, email: "account-b@example.com", name: "Account B" },
		{ index: 2, email: "account-c@example.com", name: "Account C" },
	];

	it("remembers the last changed account strictly for docs.google.com while keeping GCP Console pinned to Account A and other sites on Global Default", async () => {
		const settings = makeSettings({
			accounts: THREE_ACCOUNTS,
			globalAccountEnabled: true,
			defaultAccount: 1,
			defaultAccountEmail: "account-b@example.com",
			siteSettings: {
				"docs.google.com": SITE_LAST_USED,
				"console.cloud.google.com": 0,
			},
			siteAccountEmails: {
				"console.cloud.google.com": "account-a@example.com",
			},
			siteLastUsedAccounts: {},
		});

		// 1. Fresh GCP Console tab always opens in Account A (index 0) via ?authuser=0
		const gcp = await handleDefaultOnlyNavigation(
			50,
			"https://console.cloud.google.com/home/dashboard?project=my-proj",
			settings,
		);
		assert.equal(gcp.action, "redirected");
		assert.equal(
			mock.tabUpdates[0].url,
			"https://console.cloud.google.com/home/dashboard?project=my-proj&authuser=0",
		);

		// 2. First bare visit to Docs before any switch: does NOT force Global Default (Account B)
		const firstDocs = await handleDefaultOnlyNavigation(
			51,
			"https://docs.google.com/document/d/abc/edit",
			settings,
		);
		assert.equal(firstDocs.action, "none");
		assert.equal(mock.tabUpdates.length, 1);

		// 3. User switches Docs to Account C via Google's native /document/u/2/ switcher
		const sw = await handleDefaultOnlyNavigation(
			51,
			"https://docs.google.com/document/u/2/",
			settings,
		);
		assert.equal(sw.action, "recorded-last-used");
		assert.equal(sw.lastUsedKey, "docs.google.com");
		assert.equal(sw.accountNum, 2);
		assert.equal(sw.manualOverride, false);
		assert.deepEqual(mock.localData.siteLastUsedAccounts["docs.google.com"], {
			index: 2,
			email: "account-c@example.com",
		});

		// 4. New bare Sheets tab inherits docs.google.com -> opens in Account C (index 2)
		const newSheet = await handleDefaultOnlyNavigation(
			52,
			"https://docs.google.com/spreadsheets/d/xyz/edit",
			settings,
		);
		assert.equal(newSheet.action, "redirected");
		assert.equal(
			mock.tabUpdates[1].url,
			"https://docs.google.com/spreadsheets/d/xyz/edit?authuser=2",
		);

		// 5. Fresh Docs tab 302'd by Google to /document/u/0/ redirects cleanly to /document/u/2/
		const freshDocs302 = await handleDefaultOnlyNavigation(
			53,
			"https://docs.google.com/document/u/0/",
			settings,
			{ openedFromGoogleTab: false },
		);
		assert.equal(freshDocs302.action, "redirected");
		assert.equal(
			mock.tabUpdates[2].url,
			"https://docs.google.com/document/u/2/",
		);

		// 6. Unconfigured YouTube still uses Global Default Account B (unaffected by Docs!)
		const yt = await handleDefaultOnlyNavigation(
			54,
			"https://www.youtube.com/",
			settings,
		);
		assert.equal(yt.action, "redirected");
		assert.equal(mock.tabUpdates[3].url, "https://www.youtube.com/?authuser=1");

		// 7. Another fresh GCP Console tab STILL opens in Account A (unaffected by Docs!)
		const gcp2 = await handleDefaultOnlyNavigation(
			55,
			"https://console.cloud.google.com/logs",
			settings,
		);
		assert.equal(gcp2.action, "redirected");
		assert.equal(
			mock.tabUpdates[4].url,
			"https://console.cloud.google.com/logs?authuser=0",
		);

		// 8. User later switches Docs tab 51 back to Account A (/u/0/) -> updates Docs only
		const swBack = await handleDefaultOnlyNavigation(
			51,
			"https://docs.google.com/document/u/0/",
			settings,
		);
		assert.equal(swBack.action, "recorded-last-used");
		assert.equal(swBack.accountNum, 0);
		assert.deepEqual(mock.localData.siteLastUsedAccounts["docs.google.com"], {
			index: 0,
			email: "account-a@example.com",
		});

		// 9. Next fresh Docs tab opens in Account A
		const docsNext = await handleDefaultOnlyNavigation(
			56,
			"https://docs.google.com/presentation/d/p1/edit",
			settings,
		);
		assert.equal(docsNext.action, "redirected");
		assert.equal(
			mock.tabUpdates[5].url,
			"https://docs.google.com/presentation/d/p1/edit?authuser=0",
		);
	});

	it("records Last Used via accounts.google.com auth hop, pendingUrl, and status=complete DOM detection on stripped Sheets URLs", async () => {
		const settings = makeSettings({
			accounts: THREE_ACCOUNTS,
			globalAccountEnabled: false,
			siteSettings: {
				"docs.google.com/spreadsheets": SITE_LAST_USED,
				"colab.research.google.com": SITE_LAST_USED,
			},
			siteLastUsedAccounts: {},
		});

		// 1. Auth hop via accounts.google.com carrying continue=...?authuser=2
		//    returning to bare Sheets URL records Account C
		const t0 = 2_000_000;
		await handleDefaultOnlyNavigation(
			60,
			"https://docs.google.com/spreadsheets/d/sheet1/edit",
			settings,
			{ now: t0 },
		);
		await handleDefaultOnlyNavigation(
			60,
			"https://accounts.google.com/AccountChooser?continue=https%3A%2F%2Fdocs.google.com%2Fspreadsheets%2Fd%2Fsheet1%2Fedit%3Fauthuser%3D2",
			settings,
			{ now: t0 + 1000 },
		);
		const authReturn = await handleDefaultOnlyNavigation(
			60,
			"https://docs.google.com/spreadsheets/d/sheet1/edit",
			settings,
			{ now: t0 + 2000 },
		);
		assert.equal(authReturn.action, "recorded-last-used");
		assert.equal(authReturn.accountNum, 2);

		// 2. pendingUrl on a new tab opened from Google captures ?authuser=0 before 302 strips it
		const pending = await recordLastUsedFromPendingUrl(
			61,
			"https://docs.google.com/spreadsheets/d/sheet1/edit?authuser=0",
			settings,
			{ openedFromGoogleTab: true, now: t0 + 3000 },
		);
		assert.equal(pending.recorded, true);
		assert.equal(pending.accountNum, 0);
		assert.deepEqual(
			mock.localData.siteLastUsedAccounts["docs.google.com/spreadsheets"],
			{ index: 0, email: "account-a@example.com" },
		);

		// 3. status=complete page DOM detection updates Last Used when URL has no params at all
		const loaded = await recordLastUsedFromTabLoad(
			61,
			"https://docs.google.com/spreadsheets/d/sheet1/edit",
			settings,
			async () => ({ index: 1, email: "account-b@example.com" }),
		);
		assert.equal(loaded.recorded, true);
		assert.equal(loaded.accountNum, 1);
		assert.deepEqual(
			mock.localData.siteLastUsedAccounts["docs.google.com/spreadsheets"],
			{ index: 1, email: "account-b@example.com" },
		);

		// 4. Custom unlisted Google host configured in siteSettings works even with global default OFF
		const colabLoaded = await recordLastUsedFromTabLoad(
			62,
			"https://colab.research.google.com/drive/123",
			settings,
			async () => ({ index: 2, email: "account-c@example.com" }),
		);
		assert.equal(colabLoaded.recorded, true);
		const freshColab = await handleDefaultOnlyNavigation(
			63,
			"https://colab.research.google.com/drive/456",
			settings,
		);
		assert.equal(freshColab.action, "redirected");
		assert.equal(
			mock.tabUpdates[0].url,
			"https://colab.research.google.com/drive/456?authuser=2",
		);
	});
});
