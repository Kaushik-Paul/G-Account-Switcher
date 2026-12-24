import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	reconcilePreferencesWithAccounts,
	resolveAccountIndex,
	resolvePreferredAccount,
} from "../src/lib/account-resolver.js";
import { SITE_DISABLED } from "../src/lib/constants.js";
import { findMatchingDomain } from "../src/lib/domains.js";

const ytDomain = () => findMatchingDomain("https://www.youtube.com/watch?v=1");
const oneDomain = () => findMatchingDomain("https://one.google.com/");

describe("resolveAccountIndex", () => {
	const accounts = [
		{ index: 0, email: "sync@example.com" },
		{ index: 1, email: "preferred@example.com" },
	];

	it("resolves dynamically by email even when the stored index is stale", () => {
		const res = resolveAccountIndex({
			configuredIndex: 0,
			configuredEmail: "Preferred@Example.com",
			accounts,
		});
		assert.deepEqual(res, {
			accountNum: 1,
			email: "preferred@example.com",
			available: true,
			resolvedBy: "email",
		});
	});

	it("marks preferred account unavailable when its email is signed out", () => {
		const res = resolveAccountIndex({
			configuredIndex: 1,
			configuredEmail: "signedout@example.com",
			accounts: [{ index: 0, email: "sync@example.com" }],
		});
		assert.deepEqual(res, {
			accountNum: null,
			email: "signedout@example.com",
			available: false,
			resolvedBy: "unavailable",
		});
	});

	it("falls back to index when no email is stored and the index exists", () => {
		const res = resolveAccountIndex({
			configuredIndex: 1,
			configuredEmail: "",
			accounts,
		});
		assert.equal(res.available, true);
		assert.equal(res.accountNum, 1);
		assert.equal(res.email, "preferred@example.com");
	});

	it("marks index-only preference unavailable when only one account is signed in", () => {
		const res = resolveAccountIndex({
			configuredIndex: 2,
			configuredEmail: "",
			accounts: [{ index: 0, email: "only@example.com" }],
		});
		assert.equal(res.available, false);
		assert.equal(res.accountNum, null);
	});

	it("trusts valid numeric index when no accounts have been detected yet", () => {
		const res = resolveAccountIndex({
			configuredIndex: 1,
			configuredEmail: "",
			accounts: [],
		});
		assert.equal(res.available, true);
		assert.equal(res.accountNum, 1);
	});
});

describe("resolvePreferredAccount", () => {
	const accounts = [
		{ index: 0, email: "account-a@example.com" },
		{ index: 1, email: "account-b@example.com" },
	];

	it("resolves per-site email preference after account order changes", () => {
		// Previously Account B was index 1, now Account B moved to index 0
		const reordered = [
			{ index: 0, email: "account-b@example.com" },
			{ index: 1, email: "account-a@example.com" },
		];
		const res = resolvePreferredAccount(ytDomain(), {
			siteSettings: { "www.youtube.com": 1 },
			siteAccountEmails: { "www.youtube.com": "account-b@example.com" },
			defaultAccount: 0,
			globalAccountEnabled: false,
			accounts: reordered,
		});
		assert.deepEqual(res, {
			key: "www.youtube.com",
			accountNum: 0,
			email: "account-b@example.com",
			source: "site",
			resolvedBy: "email",
		});
	});

	it("returns null when the site's preferred account is signed out", () => {
		const res = resolvePreferredAccount(ytDomain(), {
			siteSettings: { "www.youtube.com": 1 },
			siteAccountEmails: { "www.youtube.com": "account-b@example.com" },
			defaultAccount: 0,
			globalAccountEnabled: true,
			accounts: [{ index: 0, email: "account-a@example.com" }],
		});
		assert.equal(res, null);
	});

	it("returns null for a disabled site even when global default is enabled", () => {
		const res = resolvePreferredAccount(oneDomain(), {
			siteSettings: { "one.google.com": SITE_DISABLED },
			defaultAccount: 1,
			defaultAccountEmail: "account-b@example.com",
			globalAccountEnabled: true,
			accounts,
		});
		assert.equal(res, null);
	});

	it("uses global default when site is unconfigured and global default is enabled", () => {
		const res = resolvePreferredAccount(oneDomain(), {
			siteSettings: {},
			defaultAccount: 0,
			defaultAccountEmail: "account-b@example.com",
			globalAccountEnabled: true,
			accounts,
		});
		assert.deepEqual(res, {
			key: "one.google.com",
			accountNum: 1,
			email: "account-b@example.com",
			source: "global",
			resolvedBy: "email",
		});
	});
});

describe("reconcilePreferencesWithAccounts", () => {
	it("remaps site and global indices when Google reorders accounts", () => {
		const settings = {
			siteSettings: {
				"www.youtube.com": 1,
				"mail.google.com": 0,
				"drive.google.com": SITE_DISABLED,
			},
			siteAccountEmails: {
				"www.youtube.com": "account-b@example.com",
				"mail.google.com": "account-a@example.com",
			},
			defaultAccount: 1,
			defaultAccountEmail: "account-b@example.com",
			globalAccountEnabled: true,
		};

		// Account B shifted from index 1 -> 0; Account A shifted from 0 -> 1
		const detected = [
			{ index: 0, email: "account-b@example.com" },
			{ index: 1, email: "account-a@example.com" },
		];

		const result = reconcilePreferencesWithAccounts(settings, detected);
		assert.equal(result.changed, true);
		assert.deepEqual(result.updates.siteSettings, {
			"www.youtube.com": 0,
			"mail.google.com": 1,
			"drive.google.com": SITE_DISABLED,
		});
		assert.equal(result.updates.defaultAccount, 0);
		assert.deepEqual(result.unavailableSiteKeys, []);
		assert.equal(result.defaultUnavailable, false);
	});

	it("backfills email mappings for legacy index-only preferences", () => {
		const settings = {
			siteSettings: { "www.youtube.com": 1 },
			siteAccountEmails: {},
			defaultAccount: 1,
			defaultAccountEmail: "",
			globalAccountEnabled: true,
		};
		const detected = [
			{ index: 0, email: "account-a@example.com" },
			{ index: 1, email: "account-b@example.com" },
		];

		const result = reconcilePreferencesWithAccounts(settings, detected);
		assert.equal(result.changed, true);
		assert.equal(
			result.updates.siteAccountEmails["www.youtube.com"],
			"account-b@example.com",
		);
		assert.equal(result.updates.defaultAccountEmail, "account-b@example.com");
	});

	it("preserves email mappings and flags unavailable sites when preferred account signs out", () => {
		const settings = {
			siteSettings: { "www.youtube.com": 1 },
			siteAccountEmails: { "www.youtube.com": "account-b@example.com" },
			defaultAccount: 1,
			defaultAccountEmail: "account-b@example.com",
			globalAccountEnabled: true,
		};
		const detected = [{ index: 0, email: "account-a@example.com" }];

		const result = reconcilePreferencesWithAccounts(settings, detected);
		assert.equal(result.changed, false);
		assert.equal(
			result.updates.siteAccountEmails["www.youtube.com"],
			"account-b@example.com",
		);
		assert.deepEqual(result.unavailableSiteKeys, ["www.youtube.com"]);
		assert.equal(result.defaultUnavailable, true);
	});
});
