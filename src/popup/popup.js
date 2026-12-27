/**
 * Popup UI controller.
 *
 * Handles all user interactions in the popup: per-site account selection
 * via icon-based avatar selector, site settings management, account
 * detection/management, collapsible global default section, and mode switching.
 */
import {
	buildLastUsedRecord,
	getSiteSettingEntry,
	normalizeEmail,
} from "../lib/account-resolver.js";
import {
	GOOGLE_DOMAINS,
	getSiteKey,
	MAX_ACCOUNT_INDEX,
	MODES,
	SITE_DISABLED,
	SITE_LAST_USED,
	STORAGE_KEYS,
} from "../lib/constants.js";
import {
	isExplicitAccountSwitchUrl,
	resolveDefaultOnlyDomain,
} from "../lib/default-only.js";
import { isGoogleHost } from "../lib/domains.js";
import { getStorage, setStorage } from "../lib/storage.js";

// ─── DOM References ───
const enableToggle = document.getElementById("enableToggle");
const modeSelect = document.getElementById("modeSelect");
const modeDescription = document.getElementById("modeDescription");
const accountListEl = document.getElementById("accountList");
const emptyState = document.getElementById("emptyState");
const detectBtn = document.getElementById("detectBtn");
const addAccountBtn = document.getElementById("addAccountBtn");
const addAccountForm = document.getElementById("addAccountForm");
const saveAccountBtn = document.getElementById("saveAccountBtn");
const cancelAccountBtn = document.getElementById("cancelAccountBtn");
const newIndexInput = document.getElementById("newIndex");
const newEmailInput = document.getElementById("newEmail");
const newLabelInput = document.getElementById("newLabel");
const siteSettingListEl = document.getElementById("siteSettingList");
const addSiteSettingBtn = document.getElementById("addSiteSettingBtn");
const addSiteSettingForm = document.getElementById("addSiteSettingForm");
const settingSiteSelect = document.getElementById("settingSite");
const settingAccountSelect = document.getElementById("settingAccount");
const saveSiteSettingBtn = document.getElementById("saveSiteSettingBtn");
const cancelSiteSettingBtn = document.getElementById("cancelSiteSettingBtn");
const siteSettingEmpty = document.getElementById("siteSettingEmpty");
const statusBar = document.getElementById("statusBar");
const currentSiteSection = document.getElementById("currentSiteSection");
const siteAccountIconsEl = document.getElementById("siteAccountIcons");
const currentSiteName = document.getElementById("currentSiteName");
const currentSiteStatus = document.getElementById("currentSiteStatus");
const currentSiteOverride = document.getElementById("currentSiteOverride");
const currentSiteOverrideText = document.getElementById(
	"currentSiteOverrideText",
);
const resetOverrideBtn = document.getElementById("resetOverrideBtn");
const globalHeader = document.getElementById("globalHeader");
const globalArrow = document.getElementById("globalArrow");
const globalBody = document.getElementById("globalBody");
const globalAccountToggle = document.getElementById("globalAccountToggle");
const globalAccountRow = document.getElementById("globalAccountRow");
const globalAccountSelect = document.getElementById("globalAccountSelect");
const globalStatusBadge = document.getElementById("globalStatusBadge");

const MODE_DESCRIPTIONS = {
	[MODES.PROACTIVE]:
		"Forces the configured account on matching Google URLs, including bare URLs.",
	[MODES.PASSIVE]: "Only rewrites URLs that already contain an account index.",
	[MODES.DEFAULT_ONLY]:
		"Automatically opens Google services using your preferred account while respecting subsequent manual account changes.",
};

// ─── State ───
let currentSettings = {};
let currentTab = null;
let currentTabContext = null;

const SITE_DISPLAY_HINTS = {
	"cloud.google.com": "Google Cloud",
	"console.cloud.google.com": "Google Cloud Console",
	"docs.google.com": "All Google Docs apps",
	"docs.google.com/document": "Docs only",
	"docs.google.com/spreadsheets": "Sheets only",
	"docs.google.com/presentation": "Slides only",
	"docs.google.com/forms": "Forms only",
	"docs.google.com/drawings": "Drawings only",
	"www.google.com/maps": "Google Maps",
	"www.google.com/aimode": "Google AI Mode",
};

function emailForAccountIndex(index) {
	const acc = (currentSettings.accounts || []).find((a) => a.index === index);
	return normalizeEmail(acc?.email);
}

function formatAccountLabel(index, accounts) {
	const acc = (accounts || []).find((a) => a.index === index);
	if (!acc) return `Account ${index}`;
	return `${acc.label || acc.email || acc.name} (Account ${index})`;
}

function formatLastUsedLabel(siteKey, accounts) {
	const entry = currentSettings.siteLastUsedAccounts?.[siteKey];
	if (!entry || !Number.isInteger(entry.index)) return null;
	const byEmail = entry.email
		? (accounts || []).find(
				(a) => normalizeEmail(a.email) === normalizeEmail(entry.email),
			)
		: null;
	const acc = byEmail || (accounts || []).find((a) => a.index === entry.index);
	const resolvedIndex = acc ? acc.index : entry.index;
	if (acc) {
		return `${acc.label || acc.email || acc.name} (Account ${resolvedIndex})`;
	}
	return entry.email
		? `${entry.email} (Account ${resolvedIndex})`
		: `Account ${resolvedIndex}`;
}

function populateSiteAccountSelect(selectEl, selectedValue) {
	const accounts = currentSettings.accounts || [];
	selectEl.textContent = "";

	if (accounts.length > 0) {
		accounts.forEach((acc) => {
			const opt = document.createElement("option");
			opt.value = acc.index.toString();
			opt.textContent = `${acc.index}: ${acc.label || acc.email || acc.name || `Account ${acc.index}`}`;
			if (acc.index === selectedValue) opt.selected = true;
			selectEl.appendChild(opt);
		});
		if (
			Number.isInteger(selectedValue) &&
			selectedValue >= 0 &&
			selectedValue <= MAX_ACCOUNT_INDEX &&
			!accounts.some((a) => a.index === selectedValue)
		) {
			const fallbackOpt = document.createElement("option");
			fallbackOpt.value = selectedValue.toString();
			fallbackOpt.textContent = `${selectedValue}: Account ${selectedValue}`;
			fallbackOpt.selected = true;
			selectEl.appendChild(fallbackOpt);
		}
	} else {
		for (let i = 0; i <= MAX_ACCOUNT_INDEX; i++) {
			const opt = document.createElement("option");
			opt.value = i.toString();
			opt.textContent = `Account ${i}`;
			if (i === selectedValue) opt.selected = true;
			selectEl.appendChild(opt);
		}
	}

	const lastUsedOpt = document.createElement("option");
	lastUsedOpt.value = SITE_LAST_USED.toString();
	lastUsedOpt.textContent = "↻ Last used (remember per-site)";
	if (selectedValue === SITE_LAST_USED) lastUsedOpt.selected = true;
	selectEl.appendChild(lastUsedOpt);

	const disableOpt = document.createElement("option");
	disableOpt.value = SITE_DISABLED.toString();
	disableOpt.textContent = "🚫 Disable redirection";
	if (selectedValue === SITE_DISABLED) disableOpt.selected = true;
	selectEl.appendChild(disableOpt);
}

function updateModeDescription() {
	const mode = currentSettings.mode || MODES.PROACTIVE;
	modeDescription.textContent = MODE_DESCRIPTIONS[mode] || "";
}

async function refreshTabContext() {
	if (!currentTab?.id || currentSettings.mode !== MODES.DEFAULT_ONLY) {
		currentTabContext = null;
		renderCurrentSiteOverride();
		return;
	}
	try {
		const res = await chrome.runtime.sendMessage({
			type: "getTabContext",
			tabId: currentTab.id,
		});
		currentTabContext = res?.success ? res.status : null;
	} catch {
		currentTabContext = null;
	}
	renderCurrentSiteOverride();
}

function renderCurrentSiteOverride() {
	if (
		currentSettings.mode === MODES.DEFAULT_ONLY &&
		currentTabContext?.configured &&
		!currentTabContext?.isLastUsed &&
		currentTabContext?.hasManualOverride
	) {
		const active = currentTabContext.context?.activeAccount;
		currentSiteOverrideText.textContent =
			active !== null && active !== undefined
				? `Temporary override active (Account ${active})`
				: "Temporary manual account override active";
		currentSiteOverride.classList.remove("hidden");
	} else {
		currentSiteOverride.classList.add("hidden");
	}
}

// ─── Status Messages ───
let statusTimeout = null;

function showStatus(message, type = "info") {
	statusBar.textContent = message;
	statusBar.className = `status-bar ${type}`;
	statusBar.classList.remove("hidden");

	clearTimeout(statusTimeout);
	statusTimeout = setTimeout(() => {
		statusBar.classList.add("hidden");
	}, 3000);
}

// ─── Utility: Generate initials from email ───
function getInitials(email) {
	if (!email) return "?";
	const parts = email.split("@")[0].split(".");
	if (parts.length >= 2) {
		return (parts[0][0] + parts[1][0]).toUpperCase();
	}
	return email[0].toUpperCase();
}

// ─── Utility: Get short label for an account ───
function getShortLabel(account) {
	if (account.label) return account.label;
	if (account.name) return account.name.split(" ")[0];
	if (account.email) return account.email.split("@")[0];
	return `#${account.index}`;
}

// ─── Current Site — Icon-based Account Selector ───

/**
 * Find the matching domain config for the current tab's URL.
 * Supports gmail.com and any non-excluded Google/YouTube host.
 */
function findCurrentSiteDomain(url) {
	if (!url) return null;
	return (
		resolveDefaultOnlyDomain(url, { allowGenericGoogleFallback: true })
			?.domain ?? null
	);
}

/**
 * Render the Current Site panel with icon-based account selector.
 */
function renderCurrentSite() {
	if (!currentTab?.url) {
		currentSiteSection.style.display = "none";
		return;
	}

	try {
		const urlObj = new URL(currentTab.url);
		if (!urlObj.protocol.startsWith("http")) {
			currentSiteSection.style.display = "none";
			return;
		}
	} catch {
		currentSiteSection.style.display = "none";
		return;
	}

	const domain = findCurrentSiteDomain(currentTab.url);
	if (!domain) {
		currentSiteSection.style.display = "none";
		return;
	}

	// Show the current site section
	currentSiteSection.style.display = "";

	// Display site name
	const key = getSiteKey(domain);
	const siteLabel = key;
	currentSiteName.textContent = siteLabel;

	// Determine current selection
	const currentSetting = currentSettings.siteSettings?.[key];
	const accounts = currentSettings.accounts || [];

	// Build icon row
	siteAccountIconsEl.textContent = "";

	// "Default" option (no site-specific setting)
	const defaultIcon = createSiteIcon({
		value: "",
		label: "—",
		caption: currentSettings.globalAccountEnabled
			? `Default (${currentSettings.defaultAccount})`
			: "None",
		isSpecial: true,
		isSelected: currentSetting === undefined,
		specialClass: currentSetting === undefined ? "special-default" : "",
	});
	siteAccountIconsEl.appendChild(defaultIcon);

	// Per-account icons
	accounts.forEach((acc) => {
		const icon = createAccountSiteIcon(acc, currentSetting === acc.index);
		siteAccountIconsEl.appendChild(icon);
	});

	// "Last used" option (remembers last switched account for this site only)
	const lastUsedIcon = createSiteIcon({
		value: SITE_LAST_USED.toString(),
		label: "↻",
		caption: "Last used",
		isSpecial: true,
		isSelected: currentSetting === SITE_LAST_USED,
		specialClass: currentSetting === SITE_LAST_USED ? "special-last-used" : "",
	});
	siteAccountIconsEl.appendChild(lastUsedIcon);

	// "Disable" option
	const disableIcon = createSiteIcon({
		value: SITE_DISABLED.toString(),
		label: "🚫",
		caption: "Off",
		isSpecial: true,
		isSelected: currentSetting === SITE_DISABLED,
	});
	siteAccountIconsEl.appendChild(disableIcon);

	// Status line
	updateCurrentSiteStatusText(domain, currentSetting, accounts);
	renderCurrentSiteOverride();
}

/**
 * Create an icon button for a specific account in the current site selector.
 */
function createAccountSiteIcon(account, isSelected) {
	const btn = document.createElement("button");
	btn.className = `site-account-icon${isSelected ? " selected" : ""}`;
	btn.dataset.value = account.index.toString();
	btn.title = account.email || account.name || `Account ${account.index}`;

	// Avatar
	const avatar = document.createElement("div");
	avatar.className = "account-avatar";
	fillAvatar(avatar, account);
	btn.appendChild(avatar);

	// Index badge
	const indexBadge = document.createElement("span");
	indexBadge.className = "account-index";
	indexBadge.textContent = account.index.toString();
	btn.appendChild(indexBadge);

	// Caption
	const caption = document.createElement("span");
	caption.className = "icon-caption";
	caption.textContent = getShortLabel(account);
	btn.appendChild(caption);

	// Click handler
	btn.addEventListener("click", () =>
		handleCurrentSiteSelection(account.index),
	);

	return btn;
}

/**
 * Create a special icon button (Default / Disable) for the current site selector.
 */
function createSiteIcon({
	value,
	label,
	caption,
	isSpecial,
	isSelected,
	specialClass,
}) {
	const btn = document.createElement("button");
	btn.className = `site-account-icon${isSpecial ? " special" : ""}${isSelected ? " selected" : ""}${specialClass ? ` ${specialClass}` : ""}`;
	btn.dataset.value = value;
	btn.title = caption;

	const iconLabel = document.createElement("span");
	iconLabel.className = "icon-label";
	iconLabel.textContent = label;
	btn.appendChild(iconLabel);

	const captionEl = document.createElement("span");
	captionEl.className = "icon-caption";
	captionEl.textContent = caption;
	btn.appendChild(captionEl);

	btn.addEventListener("click", () => {
		if (value === "") {
			handleCurrentSiteSelection(null); // Remove site setting
		} else {
			handleCurrentSiteSelection(parseInt(value, 10));
		}
	});

	return btn;
}

/**
 * Update the status text below the icon selector.
 */
function updateCurrentSiteStatusText(domain, currentSetting, accounts) {
	const key = getSiteKey(domain);
	if (currentSetting === SITE_DISABLED) {
		currentSiteStatus.textContent = "🚫 Redirection disabled for this site";
		return;
	}
	if (currentSetting === SITE_LAST_USED) {
		const lastLabel = formatLastUsedLabel(key, accounts);
		currentSiteStatus.textContent = lastLabel
			? `↻ Last used: ${lastLabel}`
			: "↻ Last used — switch account on this site to remember it";
		return;
	}
	if (currentSetting !== undefined) {
		currentSiteStatus.textContent = `✓ Using: ${formatAccountLabel(currentSetting, accounts)}`;
		return;
	}

	const inheritedEntry = getSiteSettingEntry(
		domain,
		currentSettings.siteSettings,
	);
	if (inheritedEntry?.inherited) {
		if (inheritedEntry.value === SITE_DISABLED) {
			currentSiteStatus.textContent = `Inherited from ${inheritedEntry.key}: 🚫 Disabled`;
		} else if (inheritedEntry.value === SITE_LAST_USED) {
			const lastLabel = formatLastUsedLabel(inheritedEntry.key, accounts);
			currentSiteStatus.textContent = lastLabel
				? `Inherited from ${inheritedEntry.key}: ↻ Last used (${lastLabel})`
				: `Inherited from ${inheritedEntry.key}: ↻ Last used`;
		} else {
			currentSiteStatus.textContent = `Inherited from ${inheritedEntry.key}: ${formatAccountLabel(inheritedEntry.value, accounts)}`;
		}
		return;
	}

	if (currentSettings.globalAccountEnabled) {
		currentSiteStatus.textContent = `Using global default (Account ${currentSettings.defaultAccount})`;
	} else {
		currentSiteStatus.textContent = "No setting — using browser default";
	}
}

/**
 * Handle clicking an account icon in the current site selector.
 */
async function handleCurrentSiteSelection(accountIndex) {
	if (!currentTab?.url) return;

	const domain = findCurrentSiteDomain(currentTab.url);
	if (!domain) return;

	const key = getSiteKey(domain);
	const siteSettings = { ...(currentSettings.siteSettings || {}) };
	const siteAccountEmails = { ...(currentSettings.siteAccountEmails || {}) };
	const siteLastUsedAccounts = {
		...(currentSettings.siteLastUsedAccounts || {}),
	};
	let shouldRefresh = true;

	if (accountIndex === null) {
		// Remove site setting — use default
		delete siteSettings[key];
		delete siteAccountEmails[key];
		delete siteLastUsedAccounts[key];
		showStatus(`Removed setting for ${key}`, "info");
	} else if (accountIndex === SITE_DISABLED) {
		// Disable redirection
		siteSettings[key] = SITE_DISABLED;
		delete siteAccountEmails[key];
		delete siteLastUsedAccounts[key];
		showStatus(`Redirection disabled for ${key}`, "info");
		shouldRefresh = false;
	} else if (accountIndex === SITE_LAST_USED) {
		// Remember last switched account for this site only
		siteSettings[key] = SITE_LAST_USED;
		delete siteAccountEmails[key];

		// Seed from current tab URL, tab context, or active page Google One Bar
		const explicit = isExplicitAccountSwitchUrl(currentTab.url, domain);
		const seedNum =
			explicit.accountNum ?? currentTabContext?.context?.activeAccount ?? null;
		let seedRecord = buildLastUsedRecord(
			seedNum,
			explicit.accountEmail,
			currentSettings.accounts,
		);
		if (!seedRecord && currentTab.id) {
			try {
				const detected = await chrome.runtime.sendMessage({
					type: "detectTabAccount",
					tabId: currentTab.id,
				});
				if (detected?.success && detected.record) {
					seedRecord = detected.record;
				}
			} catch {
				/* best-effort */
			}
		}
		if (seedRecord) {
			siteLastUsedAccounts[key] = seedRecord;
		}
		showStatus(`${key} → Last used (per-site)`, "success");
		shouldRefresh = false;
	} else {
		// Set specific account
		siteSettings[key] = accountIndex;
		delete siteLastUsedAccounts[key];
		const email = emailForAccountIndex(accountIndex);
		if (email) {
			siteAccountEmails[key] = email;
		} else {
			delete siteAccountEmails[key];
		}
		const acc = currentSettings.accounts?.find((a) => a.index === accountIndex);
		const label = acc?.label || acc?.email || `Account ${accountIndex}`;
		showStatus(`${key} → ${label}`, "success");
	}

	currentSettings.siteSettings = siteSettings;
	currentSettings.siteAccountEmails = siteAccountEmails;
	currentSettings.siteLastUsedAccounts = siteLastUsedAccounts;
	await updateSettingsAndWait({
		[STORAGE_KEYS.SITE_SETTINGS]: siteSettings,
		[STORAGE_KEYS.SITE_ACCOUNT_EMAILS]: siteAccountEmails,
		[STORAGE_KEYS.SITE_LAST_USED_ACCOUNTS]: siteLastUsedAccounts,
	});
	currentTabContext = null;
	renderCurrentSite();
	renderSiteSettings(siteSettings, currentSettings.accounts);

	// Auto-refresh current tab (skip when disabling redirection or enabling Last used)
	if (shouldRefresh) {
		refreshCurrentTabNow();
	}
}

// ─── Account List Rendering ───

function renderAccounts(accounts) {
	// Remove existing account items (keep empty state)
	const existingItems = accountListEl.querySelectorAll(".account-item");
	for (const item of existingItems) {
		item.remove();
	}

	if (!accounts || accounts.length === 0) {
		emptyState.classList.remove("hidden");
		return;
	}

	emptyState.classList.add("hidden");

	accounts.forEach((account) => {
		const item = document.createElement("div");
		item.className = "account-item";

		// Avatar (profile picture or initials)
		const avatar = document.createElement("div");
		avatar.className = "account-avatar";
		fillAvatar(avatar, account);

		const info = document.createElement("div");
		info.className = "account-info";

		const primary = document.createElement("span");
		primary.className = "account-primary";
		primary.textContent =
			account.label ||
			account.name ||
			account.email ||
			`Account ${account.index}`;

		const secondary = document.createElement("span");
		secondary.className = "account-secondary";
		if (account.label && account.email) {
			secondary.textContent = account.email;
		} else if (account.email && account.name) {
			secondary.textContent = account.email;
		} else {
			secondary.textContent = `Index: ${account.index}`;
		}

		info.appendChild(primary);
		info.appendChild(secondary);

		// Action buttons
		const actions = document.createElement("div");
		actions.className = "account-actions";

		const editBtn = document.createElement("button");
		editBtn.className = "btn btn-sm";
		editBtn.textContent = "✏️";
		editBtn.title = "Edit label";
		editBtn.setAttribute("aria-label", "Edit label");
		editBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			startLabelEdit(account, info);
		});

		const deleteBtn = document.createElement("button");
		deleteBtn.className = "btn btn-danger btn-sm";
		deleteBtn.textContent = "✕";
		deleteBtn.title = "Remove";
		deleteBtn.setAttribute("aria-label", "Remove account");
		deleteBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			removeAccount(account.index);
		});

		actions.appendChild(editBtn);
		actions.appendChild(deleteBtn);

		item.appendChild(avatar);
		item.appendChild(info);
		item.appendChild(actions);

		accountListEl.appendChild(item);
	});
}

/**
 * Put an account's profile picture (or, failing that, its initials) into
 * `container`. A picture that fails to load is swapped for the initials.
 */
function fillAvatar(container, account) {
	if (account.photo) {
		const img = document.createElement("img");
		img.src = account.photo;
		img.alt = account.name || account.email || "";
		img.referrerPolicy = "no-referrer";
		img.onerror = () => {
			img.replaceWith(createInitialsEl(account));
		};
		container.appendChild(img);
	} else {
		container.appendChild(createInitialsEl(account));
	}
}

/**
 * Create an initials element for accounts without a profile picture.
 */
function createInitialsEl(account) {
	const initialsEl = document.createElement("span");
	initialsEl.className = "account-initials";
	initialsEl.textContent = getInitials(account.email || account.name);
	return initialsEl;
}

/**
 * Update settings and wait for background rules to be applied.
 */
async function updateSettingsAndWait(settingsObj) {
	const rulesPromise = new Promise((resolve) => {
		const listener = (msg) => {
			if (msg.type === "rulesUpdated") {
				chrome.runtime.onMessage.removeListener(listener);
				resolve();
			}
		};
		chrome.runtime.onMessage.addListener(listener);
		setTimeout(() => {
			chrome.runtime.onMessage.removeListener(listener);
			resolve();
		}, 1000); // fallback timeout
	});

	await setStorage(settingsObj);
	await rulesPromise;
}

/**
 * Refresh the current tab immediately if it's a Google/YouTube page.
 */
function refreshCurrentTabNow() {
	if (!currentTab?.url) return;
	try {
		const url = new URL(currentTab.url);
		if (isGoogleHost(url.hostname)) {
			showStatus("Refreshing page...", "info");
			chrome.runtime.sendMessage({ type: "refreshTab", tabId: currentTab.id });
		}
	} catch {
		/* invalid URL — skip */
	}
}

async function removeAccount(index) {
	const accounts = currentSettings.accounts.filter((a) => a.index !== index);
	currentSettings.accounts = accounts;
	await setStorage({ [STORAGE_KEYS.ACCOUNTS]: accounts });

	// If the removed account was the global default, reset to first available or 0
	if (currentSettings.defaultAccount === index) {
		const newDefault = accounts.length > 0 ? accounts[0].index : 0;
		const newDefaultEmail = emailForAccountIndex(newDefault);
		currentSettings.defaultAccount = newDefault;
		currentSettings.defaultAccountEmail = newDefaultEmail;
		await updateSettingsAndWait({
			[STORAGE_KEYS.DEFAULT_ACCOUNT]: newDefault,
			[STORAGE_KEYS.DEFAULT_ACCOUNT_EMAIL]: newDefaultEmail,
		});
	}

	renderAccounts(accounts);
	renderCurrentSite();
	renderGlobalSection();
	showStatus("Account removed", "info");
}

/**
 * Edit an account's label in place (Enter or clicking away saves, Escape
 * cancels). Replaces window.prompt(), which is unreliable inside extension
 * popups.
 */
function startLabelEdit(account, infoEl) {
	const input = document.createElement("input");
	input.type = "text";
	input.className = "account-inline-input";
	input.value = account.label || "";
	input.placeholder = "Work, Personal...";
	input.maxLength = 32;
	input.setAttribute("aria-label", "Account label");

	infoEl.textContent = "";
	infoEl.appendChild(input);
	input.focus();
	input.select();

	let finished = false;
	const finish = async (save) => {
		if (finished) return;
		finished = true;

		const label = input.value.trim();
		if (save && label !== (account.label || "")) {
			const accounts = (currentSettings.accounts || []).map((a) =>
				a.index === account.index ? { ...a, label } : a,
			);
			currentSettings.accounts = accounts;
			await setStorage({ [STORAGE_KEYS.ACCOUNTS]: accounts });
			showStatus("Label updated", "success");
		}

		renderAccounts(currentSettings.accounts);
		renderCurrentSite();
		renderGlobalSection();
	};

	input.addEventListener("keydown", (e) => {
		if (e.key === "Enter") finish(true);
		else if (e.key === "Escape") finish(false);
	});
	input.addEventListener("blur", () => finish(true));
}

// ─── Add Account ───

function showAddAccountForm() {
	// Pre-fill index with next available
	const existingIndices = (currentSettings.accounts || []).map((a) => a.index);
	let nextIndex = 0;
	while (
		existingIndices.includes(nextIndex) &&
		nextIndex <= MAX_ACCOUNT_INDEX
	) {
		nextIndex++;
	}
	newIndexInput.value = nextIndex;
	newEmailInput.value = "";
	newLabelInput.value = "";

	addAccountForm.classList.remove("hidden");
	newEmailInput.focus();
}

async function saveNewAccount() {
	const index = parseInt(newIndexInput.value, 10);
	const email = newEmailInput.value.trim();
	const label = newLabelInput.value.trim();

	if (Number.isNaN(index) || index < 0 || index > MAX_ACCOUNT_INDEX) {
		showStatus(`Index must be 0-${MAX_ACCOUNT_INDEX}`, "error");
		return;
	}

	// Check for duplicate index
	const accounts = currentSettings.accounts || [];
	if (accounts.some((a) => a.index === index)) {
		showStatus(`Account with index ${index} already exists`, "error");
		return;
	}

	accounts.push({ index, email, name: "", photo: "", label });
	accounts.sort((a, b) => a.index - b.index);
	currentSettings.accounts = accounts;

	await setStorage({ [STORAGE_KEYS.ACCOUNTS]: accounts });
	addAccountForm.classList.add("hidden");
	renderAccounts(accounts);
	renderCurrentSite();
	renderGlobalSection();
	showStatus("Account added", "success");
}

// ─── Site Settings Rendering ───

function renderSiteSettings(siteSettings, accounts) {
	// Remove existing items (keep empty state element)
	const existingItems =
		siteSettingListEl.querySelectorAll(".site-setting-item");
	for (const item of existingItems) {
		item.remove();
	}

	const entries = Object.entries(siteSettings || {});
	if (entries.length === 0) {
		siteSettingEmpty.classList.remove("hidden");
		return;
	}

	siteSettingEmpty.classList.add("hidden");

	entries.forEach(([host, accountIndex]) => {
		const item = document.createElement("div");
		item.className = "site-setting-item";

		// Avatar
		const avatar = document.createElement("div");
		if (accountIndex === SITE_DISABLED) {
			avatar.className = "site-setting-avatar disabled";
			avatar.textContent = "🚫";
		} else if (accountIndex === SITE_LAST_USED) {
			avatar.className = "site-setting-avatar last-used";
			avatar.textContent = "↻";
		} else {
			avatar.className = "site-setting-avatar";
			const acc = accounts?.find((a) => a.index === accountIndex);
			if (acc) {
				fillAvatar(avatar, acc);
			} else {
				const initialsEl = document.createElement("span");
				initialsEl.className = "account-initials";
				initialsEl.textContent = accountIndex.toString();
				avatar.appendChild(initialsEl);
			}
		}

		// Info block (site name + account label)
		const info = document.createElement("div");
		info.className = "site-setting-info";

		const siteName = document.createElement("span");
		siteName.className = "site-setting-site";
		siteName.textContent = host;

		const acctLabel = document.createElement("span");
		if (accountIndex === SITE_DISABLED) {
			acctLabel.className = "site-setting-account disabled-text";
			acctLabel.textContent = "Redirection disabled";
		} else if (accountIndex === SITE_LAST_USED) {
			acctLabel.className = "site-setting-account";
			const lastLabel = formatLastUsedLabel(host, accounts);
			acctLabel.textContent = lastLabel
				? `Last used · ${lastLabel}`
				: "Last used · waiting for switch";
		} else {
			acctLabel.className = "site-setting-account";
			const acc = accounts?.find((a) => a.index === accountIndex);
			acctLabel.textContent = acc
				? `Account ${accountIndex} · ${acc.label || acc.email || acc.name}`
				: `Account ${accountIndex}`;
		}

		info.appendChild(siteName);
		info.appendChild(acctLabel);

		// Action buttons (visible on hover)
		const actions = document.createElement("div");
		actions.className = "site-setting-actions";

		const editBtn = document.createElement("button");
		editBtn.className = "btn btn-sm";
		editBtn.textContent = "✏️";
		editBtn.title = "Change account";
		editBtn.setAttribute("aria-label", `Change account for ${host}`);
		editBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			startInlineEdit(host, accountIndex, info);
		});

		const delBtn = document.createElement("button");
		delBtn.className = "btn btn-danger btn-sm";
		delBtn.textContent = "✕";
		delBtn.title = "Remove setting";
		delBtn.setAttribute("aria-label", `Remove setting for ${host}`);
		delBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			removeSiteSetting(host);
		});

		actions.appendChild(editBtn);
		actions.appendChild(delBtn);

		item.appendChild(avatar);
		item.appendChild(info);
		item.appendChild(actions);

		siteSettingListEl.appendChild(item);
	});
}

/**
 * Start inline editing for a site setting — replaces the account label
 * with a <select> dropdown for quick account switching.
 */
function startInlineEdit(host, currentAccountIndex, infoEl) {
	// Replace the account label with a select
	const select = document.createElement("select");
	select.className = "site-setting-inline-select";
	populateSiteAccountSelect(select, currentAccountIndex);

	// Replace info content with select
	infoEl.textContent = "";

	const siteName = document.createElement("span");
	siteName.className = "site-setting-site";
	siteName.textContent = host;
	infoEl.appendChild(siteName);
	infoEl.appendChild(select);

	select.focus();

	// Handle selection
	const commitEdit = async () => {
		const newIndex = parseInt(select.value, 10);
		if (newIndex !== currentAccountIndex) {
			const siteSettings = {
				...(currentSettings.siteSettings || {}),
				[host]: newIndex,
			};
			const siteAccountEmails = {
				...(currentSettings.siteAccountEmails || {}),
			};
			const siteLastUsedAccounts = {
				...(currentSettings.siteLastUsedAccounts || {}),
			};
			if (newIndex === SITE_DISABLED || newIndex === SITE_LAST_USED) {
				delete siteAccountEmails[host];
				if (newIndex === SITE_DISABLED) {
					delete siteLastUsedAccounts[host];
				}
			} else {
				delete siteLastUsedAccounts[host];
				const email = emailForAccountIndex(newIndex);
				if (email) {
					siteAccountEmails[host] = email;
				} else {
					delete siteAccountEmails[host];
				}
			}
			currentSettings.siteSettings = siteSettings;
			currentSettings.siteAccountEmails = siteAccountEmails;
			currentSettings.siteLastUsedAccounts = siteLastUsedAccounts;
			await updateSettingsAndWait({
				[STORAGE_KEYS.SITE_SETTINGS]: siteSettings,
				[STORAGE_KEYS.SITE_ACCOUNT_EMAILS]: siteAccountEmails,
				[STORAGE_KEYS.SITE_LAST_USED_ACCOUNTS]: siteLastUsedAccounts,
			});
			currentTabContext = null;
			renderCurrentSite();
			const statusLabel =
				newIndex === SITE_DISABLED
					? "Disabled"
					: newIndex === SITE_LAST_USED
						? "Last used"
						: `Account ${newIndex}`;
			showStatus(`${host} → ${statusLabel}`, "success");
			if (newIndex !== SITE_DISABLED && newIndex !== SITE_LAST_USED) {
				refreshCurrentTabNow();
			}
		}
		renderSiteSettings(currentSettings.siteSettings, currentSettings.accounts);
	};

	select.addEventListener("change", commitEdit);
	select.addEventListener("blur", () => {
		// Restore original content if no change was committed
		renderSiteSettings(currentSettings.siteSettings, currentSettings.accounts);
	});
}

async function removeSiteSetting(host) {
	const siteSettings = { ...currentSettings.siteSettings };
	const siteAccountEmails = { ...(currentSettings.siteAccountEmails || {}) };
	const siteLastUsedAccounts = {
		...(currentSettings.siteLastUsedAccounts || {}),
	};
	delete siteSettings[host];
	delete siteAccountEmails[host];
	delete siteLastUsedAccounts[host];
	currentSettings.siteSettings = siteSettings;
	currentSettings.siteAccountEmails = siteAccountEmails;
	currentSettings.siteLastUsedAccounts = siteLastUsedAccounts;
	await updateSettingsAndWait({
		[STORAGE_KEYS.SITE_SETTINGS]: siteSettings,
		[STORAGE_KEYS.SITE_ACCOUNT_EMAILS]: siteAccountEmails,
		[STORAGE_KEYS.SITE_LAST_USED_ACCOUNTS]: siteLastUsedAccounts,
	});
	currentTabContext = null;
	renderSiteSettings(siteSettings, currentSettings.accounts);
	renderCurrentSite();
	showStatus(`Setting removed for ${host}`, "info");
	refreshCurrentTabNow();
}

// ─── Add Site Setting ───

function populateSettingSites() {
	settingSiteSelect.textContent = "";

	// Get unique non-excluded site keys
	const keys = [
		...new Set(
			GOOGLE_DOMAINS.filter((d) => d.type !== "excluded").map((d) =>
				getSiteKey(d),
			),
		),
	];

	keys.forEach((key) => {
		const option = document.createElement("option");
		option.value = key;
		const hint = SITE_DISPLAY_HINTS[key];
		option.textContent = hint ? `${key} (${hint})` : key;
		// Disable if already has a setting
		if (currentSettings.siteSettings && key in currentSettings.siteSettings) {
			option.disabled = true;
			option.textContent += " (configured)";
		}
		settingSiteSelect.appendChild(option);
	});
}

function showAddSiteSettingForm() {
	populateSettingSites();
	populateSiteAccountSelect(
		settingAccountSelect,
		currentSettings.defaultAccount || 0,
	);
	addSiteSettingForm.classList.remove("hidden");
}

async function saveNewSiteSetting() {
	const host = settingSiteSelect.value;
	const accountIndex = parseInt(settingAccountSelect.value, 10);

	if (!host) {
		showStatus("Select a site", "error");
		return;
	}

	const isSpecial =
		accountIndex === SITE_DISABLED || accountIndex === SITE_LAST_USED;
	if (
		Number.isNaN(accountIndex) ||
		(!isSpecial && (accountIndex < 0 || accountIndex > MAX_ACCOUNT_INDEX))
	) {
		showStatus("Select a valid account option", "error");
		return;
	}

	const siteSettings = {
		...(currentSettings.siteSettings || {}),
		[host]: accountIndex,
	};
	const siteAccountEmails = { ...(currentSettings.siteAccountEmails || {}) };
	const siteLastUsedAccounts = {
		...(currentSettings.siteLastUsedAccounts || {}),
	};
	if (isSpecial) {
		delete siteAccountEmails[host];
		if (accountIndex === SITE_DISABLED) {
			delete siteLastUsedAccounts[host];
		}
	} else {
		delete siteLastUsedAccounts[host];
		const email = emailForAccountIndex(accountIndex);
		if (email) {
			siteAccountEmails[host] = email;
		} else {
			delete siteAccountEmails[host];
		}
	}
	currentSettings.siteSettings = siteSettings;
	currentSettings.siteAccountEmails = siteAccountEmails;
	currentSettings.siteLastUsedAccounts = siteLastUsedAccounts;
	await updateSettingsAndWait({
		[STORAGE_KEYS.SITE_SETTINGS]: siteSettings,
		[STORAGE_KEYS.SITE_ACCOUNT_EMAILS]: siteAccountEmails,
		[STORAGE_KEYS.SITE_LAST_USED_ACCOUNTS]: siteLastUsedAccounts,
	});
	currentTabContext = null;

	addSiteSettingForm.classList.add("hidden");
	renderSiteSettings(siteSettings, currentSettings.accounts);
	renderCurrentSite();
	const statusLabel =
		accountIndex === SITE_DISABLED
			? "Disabled"
			: accountIndex === SITE_LAST_USED
				? "Last used"
				: `Account ${accountIndex}`;
	showStatus(`Setting added: ${host} → ${statusLabel}`, "success");
	if (!isSpecial) {
		refreshCurrentTabNow();
	}
}

// ─── Global Section ───

function renderGlobalSection() {
	const isEnabled = currentSettings.globalAccountEnabled || false;

	// Badge
	globalStatusBadge.textContent = isEnabled ? "on" : "off";
	globalStatusBadge.className = `global-status${isEnabled ? " active" : ""}`;

	// Toggle
	globalAccountToggle.checked = isEnabled;

	// Account row visibility
	if (isEnabled) {
		globalAccountRow.classList.remove("hidden");
	} else {
		globalAccountRow.classList.add("hidden");
	}

	// Populate account select
	populateGlobalAccountSelect();
}

function populateGlobalAccountSelect() {
	const accounts = currentSettings.accounts || [];
	const currentDefault = currentSettings.defaultAccount || 0;

	globalAccountSelect.textContent = "";

	if (accounts.length === 0) {
		for (let i = 0; i <= MAX_ACCOUNT_INDEX; i++) {
			const option = document.createElement("option");
			option.value = i.toString();
			option.textContent = `Account ${i}`;
			if (i === currentDefault) option.selected = true;
			globalAccountSelect.appendChild(option);
		}
	} else {
		accounts.forEach((acc) => {
			const option = document.createElement("option");
			option.value = acc.index.toString();
			const label =
				acc.label || acc.email || acc.name || `Account ${acc.index}`;
			option.textContent = `${acc.index}: ${label}`;
			if (acc.index === currentDefault) option.selected = true;
			globalAccountSelect.appendChild(option);
		});
	}
}

function toggleGlobalBody() {
	const isHidden = globalBody.classList.contains("hidden");
	if (isHidden) {
		globalBody.classList.remove("hidden");
		globalArrow.classList.add("expanded");
	} else {
		globalBody.classList.add("hidden");
		globalArrow.classList.remove("expanded");
	}
	globalHeader.setAttribute("aria-expanded", String(isHidden));
}

// ─── Account Detection ───

async function handleDetect() {
	detectBtn.classList.add("loading");
	detectBtn.textContent = "⏳ Detecting...";

	try {
		const response = await chrome.runtime.sendMessage({
			type: "detectAccounts",
		});

		if (response?.success && response.accounts) {
			const updated = await getStorage([
				STORAGE_KEYS.ACCOUNTS,
				STORAGE_KEYS.SITE_SETTINGS,
				STORAGE_KEYS.SITE_ACCOUNT_EMAILS,
				STORAGE_KEYS.SITE_LAST_USED_ACCOUNTS,
				STORAGE_KEYS.DEFAULT_ACCOUNT,
				STORAGE_KEYS.DEFAULT_ACCOUNT_EMAIL,
			]);
			Object.assign(currentSettings, updated);
			renderAccounts(currentSettings.accounts);
			renderSiteSettings(
				currentSettings.siteSettings || {},
				currentSettings.accounts || [],
			);
			renderCurrentSite();
			renderGlobalSection();
			await refreshTabContext();
			showStatus(`Found ${response.accounts.length} account(s)`, "success");
		} else {
			showStatus(
				"Could not detect accounts. Sign in to Google and try again.",
				"error",
			);
		}
	} catch (error) {
		showStatus(`Detection failed: ${error.message}`, "error");
	} finally {
		detectBtn.classList.remove("loading");
		detectBtn.textContent = "🔍 Detect";
	}
}

// ─── Event Listeners ───

enableToggle.addEventListener("change", async () => {
	currentSettings.enabled = enableToggle.checked;
	await updateSettingsAndWait({ [STORAGE_KEYS.ENABLED]: enableToggle.checked });
	showStatus(enableToggle.checked ? "Enabled" : "Disabled", "info");

	// Only refresh when enabling — disabling should not reload/change the URL
	if (enableToggle.checked && currentTab?.id && currentTab?.url) {
		refreshCurrentTabNow();
	}
});

modeSelect.addEventListener("change", async () => {
	currentSettings.mode = modeSelect.value;
	updateModeDescription();
	await updateSettingsAndWait({ [STORAGE_KEYS.MODE]: modeSelect.value });
	await refreshTabContext();
	const modeLabels = {
		[MODES.PROACTIVE]: "Proactive",
		[MODES.PASSIVE]: "Passive",
		[MODES.DEFAULT_ONLY]: "Default Only",
	};
	showStatus(
		`Mode: ${modeLabels[modeSelect.value] || modeSelect.value}`,
		"info",
	);
});

resetOverrideBtn.addEventListener("click", async () => {
	if (!currentTab?.id) return;
	try {
		const res = await chrome.runtime.sendMessage({
			type: "resetTabOverride",
			tabId: currentTab.id,
		});
		if (res?.success) {
			currentTabContext = null;
			renderCurrentSiteOverride();
			showStatus("Returned tab to preferred account", "success");
		}
	} catch (error) {
		showStatus(`Reset failed: ${error.message}`, "error");
	}
});

detectBtn.addEventListener("click", handleDetect);
addAccountBtn.addEventListener("click", showAddAccountForm);
saveAccountBtn.addEventListener("click", saveNewAccount);
cancelAccountBtn.addEventListener("click", () =>
	addAccountForm.classList.add("hidden"),
);

addSiteSettingBtn.addEventListener("click", showAddSiteSettingForm);
saveSiteSettingBtn.addEventListener("click", saveNewSiteSetting);
cancelSiteSettingBtn.addEventListener("click", () =>
	addSiteSettingForm.classList.add("hidden"),
);

// Global section — collapsible header
globalHeader.addEventListener("click", toggleGlobalBody);
globalHeader.addEventListener("keydown", (e) => {
	if (e.key === "Enter" || e.key === " ") {
		e.preventDefault();
		toggleGlobalBody();
	}
});

// Global account enabled toggle
globalAccountToggle.addEventListener("change", async (e) => {
	e.stopPropagation(); // Don't trigger collapse
	const enabled = globalAccountToggle.checked;
	currentSettings.globalAccountEnabled = enabled;
	const defaultEmail = emailForAccountIndex(
		currentSettings.defaultAccount || 0,
	);
	const payload = { [STORAGE_KEYS.GLOBAL_ACCOUNT_ENABLED]: enabled };
	if (enabled && defaultEmail && !currentSettings.defaultAccountEmail) {
		currentSettings.defaultAccountEmail = defaultEmail;
		payload[STORAGE_KEYS.DEFAULT_ACCOUNT_EMAIL] = defaultEmail;
	}
	await updateSettingsAndWait(payload);
	renderGlobalSection();
	renderCurrentSite();
	showStatus(
		enabled ? "Global default enabled" : "Global default disabled",
		"info",
	);
	if (enabled && currentTab?.id && currentTab?.url) {
		refreshCurrentTabNow();
	}
});

// Global account select
globalAccountSelect.addEventListener("change", async () => {
	const index = parseInt(globalAccountSelect.value, 10);
	const prevAccount = currentSettings.defaultAccount;
	const email = emailForAccountIndex(index);
	currentSettings.defaultAccount = index;
	currentSettings.defaultAccountEmail = email;
	await updateSettingsAndWait({
		[STORAGE_KEYS.DEFAULT_ACCOUNT]: index,
		[STORAGE_KEYS.DEFAULT_ACCOUNT_EMAIL]: email,
	});
	currentTabContext = null;
	renderCurrentSite();
	showStatus(`Global default set to Account ${index}`, "success");

	// Auto-refresh if account changed and global is enabled
	if (
		prevAccount !== index &&
		currentSettings.globalAccountEnabled &&
		currentTab?.id &&
		currentTab?.url
	) {
		refreshCurrentTabNow();
	}
});

// ─── Initialize ───

async function initPopup() {
	try {
		// Load settings and current tab in parallel
		const [settings, tabs] = await Promise.all([
			getStorage([
				STORAGE_KEYS.ENABLED,
				STORAGE_KEYS.MODE,
				STORAGE_KEYS.DEFAULT_ACCOUNT,
				STORAGE_KEYS.DEFAULT_ACCOUNT_EMAIL,
				STORAGE_KEYS.GLOBAL_ACCOUNT_ENABLED,
				STORAGE_KEYS.ACCOUNTS,
				STORAGE_KEYS.SITE_SETTINGS,
				STORAGE_KEYS.SITE_ACCOUNT_EMAILS,
				STORAGE_KEYS.SITE_LAST_USED_ACCOUNTS,
			]),
			chrome.tabs.query({ active: true, currentWindow: true }),
		]);

		currentSettings = settings;
		currentTab = tabs[0] || null;

		// Set UI state
		enableToggle.checked = settings.enabled !== false;
		modeSelect.value = settings.mode || MODES.PROACTIVE;
		updateModeDescription();

		// Render sections
		renderCurrentSite();
		renderSiteSettings(settings.siteSettings || {}, settings.accounts || []);
		renderAccounts(settings.accounts || []);
		renderGlobalSection();
		await refreshTabContext();
	} catch (error) {
		console.error("[G-Account Switcher] Popup init error:", error);
		showStatus("Failed to load settings", "error");
	}
}

// Live-update popup when background updates per-site Last Used records
chrome.storage?.onChanged?.addListener((changes, areaName) => {
	if (areaName !== "local") return;
	if (STORAGE_KEYS.SITE_LAST_USED_ACCOUNTS in changes) {
		currentSettings.siteLastUsedAccounts =
			changes[STORAGE_KEYS.SITE_LAST_USED_ACCOUNTS].newValue || {};
		renderCurrentSite();
		renderSiteSettings(
			currentSettings.siteSettings || {},
			currentSettings.accounts || [],
		);
	}
});

initPopup();
