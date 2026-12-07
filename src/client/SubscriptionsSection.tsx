/**
 * Subscriptions settings section: one card per subscription provider with an
 * OAuth login/logout flow driven by the node half's `/subscriptions-auth` RPC
 * channel. Login state lives server-side; the page polls `status` only while
 * a login attempt is busy, so an idle page never polls. Usage snapshots also synchronize
 * through a connection-local memory cache shared with the badge.
 *
 * Every color resolves through a `--dsw-alias-*` design token (the ui-theme
 * design-platform.css values flip under `body[data-ds-dark-theme]`), and
 * every user-visible string goes through the locale-bound `t` of the
 * 'settings.subscriptions' namespace. Buttons and inputs take the
 * native settings vocabulary with shared, scoped control states.
 */

import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import type { CSSProperties, RefObject } from "react";
import {
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { antigravityQuotaScope } from "../core/antigravity-model-id.js";
import { AntigravityQuotaSummary } from "./AntigravityQuotaSummary.js";
import type { SubscriptionsKey } from "./locales.js";
import { en } from "./locales.js";
import { ProviderAccountManager } from "./ProviderAccountManager.js";
import { ProviderActionIcon } from "./ProviderActionIcon.js";
import { ProviderRefreshButton } from "./ProviderRefreshButton.js";
import { providerSettingsCss } from "./provider-settings-styles.js";
import {
	creditBalanceText,
	quotaPercent,
	quotaText,
	UsageFreshness,
	useQuotaClock,
} from "./quota-display.js";
import { resetActionBlock } from "./reset-action.js";
import { SettingHelp } from "./SettingHelp.js";
import { SubscriptionTabs } from "./SubscriptionTabs.js";
import {
	callSubscriptionsAuth,
	SubscriptionsAuthError,
} from "./subscriptions-rpc.js";
import { UsageBadgeDisplaySetting } from "./UsageBadgeDisplaySetting.js";
import {
	type QuotaDisplayMode,
	useQuotaDisplayMode,
} from "./usage-badge-preferences.js";
import { readUsageCache, subscribeUsage } from "./usage-cache.js";
import { visibleUsageWindows } from "./usage-window-filter.js";

/** Poll cadence while a provider login attempt is busy. */
const POLL_INTERVAL_MS = 2000;

/**
 * Model count above which the expanded default-effort list also offers a name
 * filter; below it the list is short enough to scan.
 */
const MODEL_FILTER_THRESHOLD = 8;

/**
 * Subscription provider ids, fixed by the node half's OAuth adapters.
 */
export type SubscriptionProvider =
	| "codex"
	| "claude"
	| "grok"
	| "copilot"
	| "antigravity";

/**
 * One logged-in account as answered by the `status` endpoint.
 */
export interface AccountStatus {
	key: string;
	account?: string;
	expiresAt?: number;
	plan?: string;
	isDefault: boolean;
}

/**
 * One provider's login state as answered by the `status` endpoint.
 */
export interface ProviderStatus {
	// Picker selection; absent follows discovery, [] hides all model quotas.
	visibleModels?: string[];
	displayName?: string;
	// False when the provider is disabled by default and requires manual opt-in.
	enabled?: boolean;
	busy: boolean;
	accounts: AccountStatus[];
	detail?: string;
	// The CLI version the route presents (Codex, Claude), and where it came from.
	clientVersion?: { version: string; source: ClientVersionSource };
}

/**
 * クライアントバージョンの取得元
 */
export type ClientVersionSource = "npm" | "local" | "fallback" | "config";

const CLIENT_VERSION_SOURCES: Record<ClientVersionSource, SubscriptionsKey> = {
	npm: "clientVersionNpm",
	local: "clientVersionLocal",
	fallback: "clientVersionFallback",
	config: "clientVersionConfig",
};

/** `status` endpoint value: the node half owns this shape. */
interface StatusResponse {
	providers: Record<SubscriptionProvider, ProviderStatus>;
}

/**
 * Purchased Codex credit balance. Not a usage-limit reset card.
 */
export interface CreditBalance {
	hasCredits: boolean;
	unlimited: boolean;
	balance?: string;
	overageLimitReached?: boolean;
}

/**
 * One rate-limit window as answered by the `usage` endpoint.
 */
export interface UsageWindow {
	kind: "session" | "weekly" | "other";
	scope?: string;
	usedPercent: number;
	resetsAt?: number;
}

/**
 * `usage` endpoint value: the node half owns this shape.
 */
export interface ProviderUsage {
	// Browser receipt time, NOT proof of an upstream quota refresh. Memory-only.
	receivedAt?: number;
	// Display-only telemetry; does not affect routing or cooldown decisions.
	fetchedAt?: number;
	staleAt?: number;
	stale?: boolean;
	refreshFailed?: boolean;
	retryAt?: number;

	supported: boolean;
	windows?: UsageWindow[];
	plan?: string;
	// Remaining purchased Codex credits from `wham/usage`, when disclosed.
	credits?: CreditBalance;
	resetCredits?: { id?: string; grantedAt?: number; expiresAt?: number }[];
	resetCreditsError?: string;
}

/**
 * One model's default-effort picker state as answered by `modelDefaults`.
 */
export interface ModelDefaultView {
	id: string;
	name: string;
	// Advertised effort levels, in catalog order (empty when the model has no reasoning).
	efforts: { id: string; name: string }[];
	// The user-configured default effort, when set.
	configured?: string;
}

/**
 * `proxyGet` endpoint value: the node half owns this shape (no secrets).
 */
export interface ProxyConfigView {
	enabled: boolean;
	url: string;
	username?: string;
	passwordSet: boolean;
	bypass: string[];
	error?: string;
}

/**
 * `proxyTest` endpoint value.
 */
export interface ProxyTestResult {
	ok: boolean;
	viaProxy: boolean;
	status?: number;
	latencyMs?: number;
	error?: string;
}

/** `login` endpoint value: the URL the user completes OAuth at. */
interface LoginResponse {
	authorizeUrl: string;
	// Device-flow providers (copilot): the code the user types at authorizeUrl.
	userCode?: string;
}

/**
 * Injected dependencies of {@link SubscriptionsSection} (slot `inject`).
 */
export interface SubscriptionsSectionInjected {
	// Generic logical-RPC caller over the Connection transport.
	rpc: ConnectionHandle["rpc"];
	// Section copy: translate a 'settings.subscriptions' key with `{name}` template params.
	t: (key: SubscriptionsKey, params?: Record<string, unknown>) => string;
	// Selects the dashboard page; absent on hosts without the optional layout service.
	openUsageDashboard?: (() => void) | undefined;
}

/**
 * Props delivered by the slot outlet: the inject face spread flat (the
 * renderer erases the share boundary at the render call).
 */
export type SubscriptionsSectionProps =
	Partial<SubscriptionsSectionInjected> & {
		// Omit the pointer to the sidebar Usage page when already hosted inside it.
		hideUsageHint?: boolean;
		// Expand section max-width comfortably when rendered inside the full-width sidebar page.
		embedded?: boolean;
		// Close the Settings panel; the shell supplies it, embedded renders do not get one.
		close?: () => void;
	};

/** Card display metadata, in page order (names are brand names, not translated). */
const PROVIDERS: readonly [
	{ id: SubscriptionProvider; name: string },
	...{ id: SubscriptionProvider; name: string }[],
] = [
	{ id: "codex", name: "Codex (ChatGPT)" },
	{ id: "claude", name: "Claude" },
	{ id: "grok", name: "Grok (X Premium)" },
	{ id: "copilot", name: "GitHub Copilot" },
	{ id: "antigravity", name: "Google Antigravity" },
];

/**
 * Whether a provider is currently disabled via the opt-in gate (Antigravity defaults to false).
 *
 * @param status - プロバイダーの状態
 * @returns 無効化されていれば true
 */
export function isProviderDisabled(
	status: ProviderStatus | undefined,
): boolean {
	return status?.enabled === false;
}

/**
 * Sort the visible provider names within connected, disconnected, and disabled groups.
 *
 * @param statuses - プロバイダーごとの状態
 */
export function sortedSubscriptionProviders(
	statuses: Partial<Record<SubscriptionProvider, ProviderStatus>>,
) {
	const rank = (status: ProviderStatus | undefined): number => {
		if (isProviderDisabled(status)) {
			return 2;
		}
		return hasAccount(status) ? 0 : 1;
	};
	const [head, ...tail] = PROVIDERS;
	const copy: [typeof head, ...(typeof head)[]] = [head, ...tail];
	return copy.sort((a, b) => {
		const order = rank(statuses[a.id]) - rank(statuses[b.id]);
		return (
			order ||
			(statuses[a.id]?.displayName || a.name).localeCompare(
				statuses[b.id]?.displayName || b.name,
			) ||
			a.id.localeCompare(b.id)
		);
	});
}

/** Human text of an action failure, SubscriptionsAuthError or not. */
function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Copy a keyed map without the entries whose key is not in `live`. */
function dropStale<T>(
	map: Record<string, T>,
	live: ReadonlySet<string>,
): Record<string, T> {
	const stale = Object.keys(map).filter((key) => !live.has(key));
	if (stale.length === 0) {
		return map;
	}
	const next = { ...map };
	for (const key of stale) {
		delete next[key];
	}
	return next;
}

/**
 * English-dictionary fallback for a missing inject `t` (standalone renders);
 * the slot inject always supplies the locale-bound one.
 * @param key - dictionary key.
 * @param params - `{name}` template params.
 * @returns the template with params substituted.
 */
function fallbackTranslate(
	key: SubscriptionsKey,
	params?: Record<string, unknown>,
): string {
	let text: string = en[key];
	for (const [name, value] of Object.entries(params ?? {})) {
		text = text.replaceAll(`{${name}}`, String(value));
	}
	return text;
}

const styles: Record<string, CSSProperties> = {
	section: {
		display: "flex",
		flexDirection: "column",
		gap: 12,
		maxWidth: 560,
		color: "var(--dsw-alias-label-primary)",
	},
	intro: {
		margin: 0,
		color: "var(--dsw-alias-label-tertiary)",
		fontSize: 14,
		lineHeight: "22px",
	},
	card: {
		border:
			"0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4))",
		borderRadius: "var(--dsw-radius-xl, 20px)",
		background:
			"var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2))",
		padding: "12px 14px",
		display: "flex",
		flexDirection: "column",
		gap: 6,
	},
	proxyCard: {
		padding: "12px 14px",
		display: "flex",
		flexDirection: "column",
		gap: 6,
	},
	separator: { borderTop: "0.5px solid var(--dsw-alias-border-l2)" },
	cardHeader: { display: "flex", alignItems: "center", gap: 8 },
	dot: { width: 8, height: 8, borderRadius: "50%", flexShrink: 0 },
	name: {
		fontWeight: 500,
		fontSize: 14,
		lineHeight: "22px",
		color: "var(--dsw-alias-label-primary)",
	},
	statusLine: {
		margin: 0,
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-label-tertiary)",
	},
	clientVersion: {
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-label-tertiary)",
		fontVariantNumeric: "tabular-nums",
	},
	errorLine: {
		margin: 0,
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-state-error-primary)",
	},
	actions: {
		display: "flex",
		gap: 8,
		marginTop: 4,
		alignItems: "center",
		flexWrap: "wrap",
	},
	usage: {
		display: "flex",
		flexDirection: "column",
		gap: 6,
		marginTop: 4,
		borderTop: "0.5px solid var(--dsw-alias-border-l2)",
		paddingTop: 8,
	},
	usageHeader: { display: "flex", alignItems: "center", gap: 8 },
	usageTitle: {
		fontSize: 12,
		lineHeight: "18px",
		fontWeight: 500,
		color: "var(--dsw-alias-label-secondary)",
	},
	usagePlan: {
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-label-tertiary)",
	},
	usageRow: { display: "flex", flexDirection: "column", gap: 3 },
	usageMeta: {
		display: "flex",
		justifyContent: "space-between",
		gap: 8,
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-label-tertiary)",
	},
	accountRow: {
		display: "flex",
		flexDirection: "column",
		gap: 6,
		border: "0.5px solid var(--dsw-alias-border-l2)",
		borderRadius: "var(--dsw-radius-lg, 16px)",
		padding: "8px 10px",
		marginTop: 4,
	},
	accountHeader: { display: "flex", alignItems: "center", gap: 8 },
	accountName: {
		fontSize: 13,
		lineHeight: "20px",
		color: "var(--dsw-alias-label-primary)",
		userSelect: "all",
	},
	starButton: {
		border: "none",
		padding: 0,
		width: 28,
		font: "inherit",
		fontSize: 14,
		lineHeight: "20px",
		cursor: "pointer",
		color: "var(--dsw-alias-state-warn-label)",
	},
	usageTrack: {
		height: 6,
		borderRadius: 3,
		overflow: "hidden",
		background: "var(--dsw-alias-bg-layer-1)",
		border: "0.5px solid var(--dsw-alias-border-l2)",
	},
	usageFill: { height: "100%", borderRadius: 3 },
	deviceCode: {
		marginTop: 4,
		display: "flex",
		flexDirection: "column",
		gap: 6,
		border: "0.5px solid var(--dsw-alias-border-l2)",
		borderRadius: "var(--dsw-radius-lg, 16px)",
		padding: "10px 12px",
		background: "var(--dsw-alias-bg-layer-1)",
	},
	deviceCodeText: {
		fontFamily: "monospace",
		fontSize: 18,
		lineHeight: "24px",
		letterSpacing: 2,
		color: "var(--dsw-alias-label-primary)",
		userSelect: "all",
	},
	proxyField: { display: "flex", flexDirection: "column", gap: 4 },
	proxyLabel: {
		fontSize: 13,
		fontWeight: 500,
		lineHeight: "20px",
		color: "var(--dsw-alias-label-primary)",
	},
	proxyInput: { width: "100%" },
	manual: { fontSize: 13, lineHeight: "20px" },
	manualRow: {
		display: "flex",
		flexWrap: "wrap",
		gap: 8,
		alignItems: "center",
		marginTop: 8,
	},
	manualInput: { flex: "1 1 200px", minWidth: 0 },
	proxyHint: {
		margin: 0,
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-label-tertiary)",
	},
	proxyCheck: {
		display: "flex",
		alignItems: "center",
		gap: 8,
		fontSize: 13,
		lineHeight: "20px",
		color: "var(--dsw-alias-label-primary)",
		cursor: "pointer",
	},
	proxyMessage: { margin: 0, fontSize: 12, lineHeight: "18px" },
	proxyActions: {
		display: "flex",
		gap: 8,
		alignItems: "center",
		justifyContent: "flex-end",
		marginTop: 2,
	},
	modalOverlay: {
		position: "fixed",
		inset: 0,
		zIndex: 1000,
		display: "flex",
		alignItems: "center",
		justifyContent: "center",
		padding: 16,
		background: "var(--dsw-alias-bg-mask-1, #0006)",
		backdropFilter: "var(--dsw-mask-blur, none)",
	},
	modalBackdrop: {
		position: "absolute",
		inset: 0,
		width: "100%",
		height: "100%",
		border: 0,
		padding: 0,
		background: "transparent",
		cursor: "default",
	},
	modal: {
		position: "relative",
		width: 460,
		maxWidth: "100%",
		maxHeight: "90vh",
		overflowY: "auto",
		boxSizing: "border-box",
		display: "flex",
		flexDirection: "column",
		gap: 12,
		padding: "16px 18px",
		borderRadius: "var(--dsw-radius-panel, 28px)",
		background: "var(--dsw-alias-bg-layer-2)",
		border: 0,
		boxShadow: "var(--dsw-elevation-prominent)",
	},
	modalHeader: { display: "flex", alignItems: "center", gap: 8 },
	modalTitle: {
		fontWeight: 500,
		fontSize: 16,
		lineHeight: "24px",
		color: "var(--dsw-alias-label-primary)",
	},
	warnBanner: {
		display: "flex",
		flexDirection: "column",
		gap: 4,
		marginTop: 4,
		padding: "10px 12px",
		borderRadius: "var(--dsw-radius-lg, 12px)",
		border: "0.5px solid var(--dsw-alias-state-warn-label, #d97706)",
		background:
			"color-mix(in srgb, var(--dsw-alias-state-warn-label, #d97706) 8%, transparent)",
	},
	warnBannerTitle: {
		fontSize: 12,
		lineHeight: "18px",
		fontWeight: 600,
		color: "var(--dsw-alias-state-warn-label, #b45309)",
	},
	warnBannerBody: {
		margin: 0,
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-label-secondary)",
	},
};

/** Status dot color for one provider state. */
function dotColor(status: ProviderStatus | undefined): string {
	if (isProviderDisabled(status)) {
		return "var(--dsw-alias-label-dimmed)";
	}
	if (status?.busy === true) {
		return "var(--dsw-alias-state-warn-label)";
	}
	if ((status?.accounts.length ?? 0) > 0) {
		return "var(--dsw-alias-state-success-primary)";
	}
	return "var(--dsw-alias-label-dimmed)";
}

/**
 * Whether a provider has at least one connected account. Multi-account made
 * "logged in" a property of the account list rather than a flag, so every
 * logged-in test goes through this one predicate.
 * @param status - the provider's last reported state, possibly absent.
 * @returns true when the provider serves at least one account.
 */
function hasAccount(status: ProviderStatus | undefined): boolean {
	return !isProviderDisabled(status) && (status?.accounts.length ?? 0) > 0;
}

/**
 * Persistent risk & availability banner shown inside the Google Antigravity panel.
 */
export function AntigravityRiskNotice({
	t,
}: {
	t: SubscriptionsSectionInjected["t"];
}) {
	return (
		<div
			role="note"
			className="dsh-subscription-antigravity-notice"
			style={styles.warnBanner}
		>
			<strong style={styles.warnBannerTitle}>
				{t("antigravityNoticeTitle")}
			</strong>
			<p style={styles.warnBannerBody}>{t("antigravityNoticeBody")}</p>
		</div>
	);
}

/**
 * The CLI version a route presents, beside the provider name; nothing for routes without one.
 */
export function ClientVersionTag({
	clientVersion,
	t,
}: {
	clientVersion: ProviderStatus["clientVersion"];
	t: SubscriptionsSectionInjected["t"];
}) {
	if (clientVersion === undefined) {
		return null;
	}
	return (
		<span style={styles.clientVersion} title={t("clientVersionHint")}>
			{t("clientVersion", {
				version: clientVersion.version,
				source: t(CLIENT_VERSION_SOURCES[clientVersion.source]),
			})}
		</span>
	);
}

/**
 * One-line status text for one provider state.
 * @param t - section translate.
 * @param status - the provider's last reported state.
 * @returns the localized status line.
 */
function statusText(
	t: SubscriptionsSectionInjected["t"],
	status: ProviderStatus | undefined,
): string {
	if (status === undefined) {
		return t("checking");
	}
	if (isProviderDisabled(status)) {
		return t("antigravityDisabledStatus");
	}
	if (status.busy) {
		return t("loginInProgress");
	}
	if (status.accounts.length > 0) {
		return t("loggedInCount", { count: status.accounts.length });
	}
	return t("notLoggedIn");
}

function keyedUsageWindows(items: readonly UsageWindow[]) {
	const seen = new Map<string, number>();
	return items.map((window) => {
		const base = `${window.kind}:${window.scope ?? ""}:${window.resetsAt ?? ""}`;
		const occurrence = seen.get(base) ?? 0;
		seen.set(base, occurrence + 1);
		return { window, key: `${base}:${occurrence}` };
	});
}

/**
 * Localized label of one usage window (kind, plus the model scope when named).
 * @param t - section translate.
 * @param window - the reported window.
 * @returns e.g. "5-hour window" or "Weekly · Opus".
 */
function usageWindowLabel(
	t: SubscriptionsSectionInjected["t"],
	window: UsageWindow,
): string {
	let base = t("usageWindow");
	if (window.kind === "session") {
		base = t("usageSession");
	} else if (window.kind === "weekly") {
		base = t("usageWeekly");
	}
	return window.scope !== undefined && window.scope !== ""
		? `${base} · ${window.scope}`
		: base;
}

/**
 * Bar fill color: success normally, warn from 80%, error from 95%. Shared with the composer badge.
 *
 * @param usedPercent - 使用済みの割合
 * @returns CSS の色指定
 */
export function usageBarColor(usedPercent: number): string {
	if (!Number.isFinite(usedPercent)) {
		return "var(--dsw-alias-label-dimmed)";
	}
	if (usedPercent >= 95) {
		return "var(--dsw-alias-state-error-primary)";
	}
	if (usedPercent >= 80) {
		return "var(--dsw-alias-state-warn-label)";
	}
	return "var(--dsw-alias-state-success-primary)";
}

/** One-line status text of the proxy config card. */
function proxyStatusText(
	t: SubscriptionsSectionInjected["t"],
	proxy: ProxyConfigView | undefined,
	loadError: string | undefined,
): string {
	if (loadError !== undefined) {
		return t("proxyLoadFailed", { message: loadError });
	}
	if (proxy === undefined) {
		return t("proxyLoading");
	}
	if (proxy.error !== undefined) {
		return t("proxyStatusError", { message: proxy.error });
	}
	if (proxy.enabled) {
		return t("proxyStatusEnabled", { url: proxy.url });
	}
	return t("proxyStatusNone");
}

/** Feedback-line color of the proxy dialog. */
function messageColor(tone: "success" | "error"): string {
	return tone === "error"
		? "var(--dsw-alias-state-error-primary)"
		: "var(--dsw-alias-state-success-primary)";
}

/**
 * What one provider's collapsible default-effort section renders.
 */
export interface ModelDefaultsView {
	// Models with reasoning levels, after the name filter — one row each.
	shown: ModelDefaultView[];
	// Models with reasoning levels before filtering (the header total).
	total: number;
	// How many of those carry a user override (the header count).
	overridden: number;
	// Models without reasoning levels: one count line, never a row each.
	withoutEfforts: number;
	// Whether the list is long enough to deserve a filter box.
	showFilter: boolean;
}

/**
 * Derive one provider's default-effort section from its catalog and filter.
 * Pure so the collapsed-header counts and the filter stay testable without a
 * DOM: rows come only from models that advertise levels, the count of the rest
 * rides as one line, and the filter matches display name or model id.
 *
 * @param models - the provider's catalog models, or undefined while loading.
 * @param filter - the raw filter input (trimmed and lowercased here).
 * @returns the section's rows and header counts.
 */
export function deriveModelDefaultsView(
	models: readonly ModelDefaultView[] | undefined,
	filter: string,
): ModelDefaultsView {
	const all = models ?? [];
	const withEfforts = all.filter((model) => model.efforts.length > 0);
	const query = filter.trim().toLowerCase();
	const shown =
		query === ""
			? withEfforts
			: withEfforts.filter(
					(model) =>
						model.name.toLowerCase().includes(query) ||
						model.id.toLowerCase().includes(query),
				);
	return {
		shown,
		total: withEfforts.length,
		overridden: withEfforts.filter((model) => model.configured !== undefined)
			.length,
		withoutEfforts: all.length - withEfforts.length,
		showFilter: withEfforts.length > MODEL_FILTER_THRESHOLD,
	};
}

/**
 * Inputs of the default-effort fetch decision (see {@link shouldFetchModelDefaults}).
 */
export interface ModelDefaultsFetchInput {
	// Providers that currently have at least one account.
	loggedIn: readonly SubscriptionProvider[];
	// Providers whose disclosure is open.
	open: readonly SubscriptionProvider[];
	// The account signature the last completed fetch was answered for.
	loadedFor: string | undefined;
	// The account signature of the current status snapshot.
	signature: string;
	// Whether the last attempt failed (a failure latches until Retry).
	failed: boolean;
}

/**
 * Whether the default-effort catalog needs (re)fetching.
 *
 * Fetching is gated on an *attempt* signature rather than on the payload
 * being empty: an empty answer is a legitimate result (a narrowed
 * `config.providers`, or a catalog that is momentarily unavailable), and
 * treating it as "not loaded yet" re-ran this effect forever. The signature
 * also covers the accounts, so logging a second provider in refetches
 * instead of leaving that card on the previous answer.
 *
 * @param input - the decision inputs.
 * @returns true when the caller should start a fetch.
 */
export function shouldFetchModelDefaults(
	input: ModelDefaultsFetchInput,
): boolean {
	if (input.failed) {
		return false;
	}
	if (input.loggedIn.length === 0) {
		return false;
	}
	// Only an open disclosure pays for the per-model live resolve.
	if (!input.open.some((provider) => input.loggedIn.includes(provider))) {
		return false;
	}
	return input.loadedFor !== input.signature;
}

/**
 * Stable signature of the accounts a catalog answer depends on. A change
 * means a previous answer is stale (an account arrived or left), so the next
 * open disclosure refetches.
 *
 * @param statuses - the per-provider status snapshot.
 * @returns a signature string, stable across renders with equal accounts.
 */
export function modelDefaultsSignature(
	statuses: Partial<Record<SubscriptionProvider, ProviderStatus>>,
): string {
	return PROVIDERS.map(
		({ id }) =>
			`${id}:${(statuses[id]?.accounts ?? [])
				.map((account) => account.key)
				.sort()
				.join(",")}`,
	).join("|");
}

type SectionTranslate = SubscriptionsSectionInjected["t"];

/**
 * Reset-time suffix of one usage window, with the expired marker once the reset passed.
 *
 * @param t - section translate.
 * @param window - the reported window.
 * @param now - 現在のエポックミリ秒
 * @returns the text after the usage figure, or undefined when no reset time is known.
 */
function usageResetText(
	t: SectionTranslate,
	window: UsageWindow,
	now: number,
): string | undefined {
	if (window.resetsAt === undefined) {
		return undefined;
	}
	const date = new Date(window.resetsAt).toLocaleString();
	const expired = window.resetsAt <= now ? ` · ${t("quotaExpiredWindow")}` : "";
	return ` · ${t("usageResets", { date })}${expired}`;
}

/**
 * Proxy test outcome as a localized line.
 *
 * @param t - section translate.
 * @param result - the probe result.
 * @returns the success, direct-success, or failure message.
 */
function proxyTestText(t: SectionTranslate, result: ProxyTestResult): string {
	if (!result.ok) {
		return t("proxyTestFail", { message: result.error ?? "" });
	}
	const params = {
		status: String(result.status),
		ms: String(result.latencyMs),
	};
	return result.viaProxy
		? t("proxyTestOk", params)
		: t("proxyTestOkDirect", params);
}

/**
 * Password field of a `proxySet` request: cleared, replaced, or left untouched.
 *
 * @param clear - whether the stored password is to be removed.
 * @param password - the newly typed password.
 * @returns the fields to spread into the request.
 */
function proxyPasswordField(
	clear: boolean,
	password: string,
): { password?: string | null } {
	if (clear) {
		return { password: null };
	}
	if (password !== "") {
		return { password };
	}
	return {};
}

/**
 * Remove a provider's pending device-flow code, keeping the same object when none is stored.
 *
 * @param codes - the pending codes by provider.
 * @param provider - the provider whose attempt settled.
 * @returns the codes without that provider.
 */
function withoutDeviceCode<T>(
	codes: Partial<Record<SubscriptionProvider, T>>,
	provider: SubscriptionProvider,
): Partial<Record<SubscriptionProvider, T>> {
	if (codes[provider] === undefined) {
		return codes;
	}
	const next = { ...codes };
	delete next[provider];
	return next;
}

/**
 * Optimistically mark a provider busy so Cancel and the manual fallback show before the first poll.
 *
 * @param statuses - the current statuses.
 * @param provider - the provider whose login started.
 * @returns the statuses with that provider busy.
 */
function markProviderBusy(
	statuses: Partial<Record<SubscriptionProvider, ProviderStatus>>,
	provider: SubscriptionProvider,
): Partial<Record<SubscriptionProvider, ProviderStatus>> {
	return {
		...statuses,
		[provider]: {
			accounts: statuses[provider]?.accounts ?? [],
			...statuses[provider],
			busy: true,
		},
	};
}

/**
 * The device-flow code a login answered with, when it carries one.
 *
 * @param response - the `login` endpoint value.
 * @returns the code and verification page, or undefined for a plain redirect flow.
 */
function deviceCodeOf(
	response: LoginResponse,
): { userCode: string; verificationUrl: string } | undefined {
	if (typeof response.userCode !== "string" || response.userCode === "") {
		return undefined;
	}
	return {
		userCode: response.userCode,
		verificationUrl: response.authorizeUrl,
	};
}

/**
 * The focused element inside a provider panel, so a status refresh can restore focus.
 *
 * @returns the focused element with its provider, or null.
 */
function captureProviderFocus(): {
	element: HTMLElement;
	provider: SubscriptionProvider;
} | null {
	const focused = document.activeElement;
	if (!(focused instanceof HTMLElement)) {
		return null;
	}
	const provider = focused.closest<HTMLElement>("[data-subscription-provider]")
		?.dataset.subscriptionProvider as SubscriptionProvider | undefined;
	return provider ? { element: focused, provider } : null;
}

interface ProviderActionsProps {
	id: SubscriptionProvider;
	providerDisabled: boolean;
	busy: boolean;
	accountCount: number;
	toggleBusy: boolean;
	t: SectionTranslate;
	onEnable: () => void;
	onLogin: (method?: "oauth" | "keychain") => void;
	onManage: () => void;
	onDisable: () => void;
	onCancel: () => void;
}

/**
 * The login buttons of a provider that is not mid-login.
 *
 * @param props - the provider, its account count, and the login callback.
 * @returns the login or add-account controls.
 */
function AddAccountButtons(props: ProviderActionsProps) {
	const { id, t, onLogin } = props;
	if (props.accountCount === 0) {
		return (
			<button
				type="button"
				onClick={() => {
					onLogin();
				}}
			>
				{t("login")}
			</button>
		);
	}
	if (id === "claude") {
		return (
			<>
				<div className="dsh-subscription-add-account">
					<SettingHelp
						title={t("addAccountOAuth")}
						hint={t("addAccountHint")}
						t={t}
					/>
					<button
						type="button"
						onClick={() => {
							onLogin("oauth");
						}}
					>
						<ProviderActionIcon icon="add" />
						{t("addAccountOAuth")}
					</button>
				</div>
				<button
					type="button"
					onClick={() => {
						onLogin("keychain");
					}}
				>
					{t("addAccountKeychain")}
				</button>
			</>
		);
	}
	return (
		<div className="dsh-subscription-add-account">
			<SettingHelp title={t("addAccount")} hint={t("addAccountHint")} t={t} />
			<button
				type="button"
				onClick={() => {
					onLogin();
				}}
			>
				<ProviderActionIcon icon="add" />
				{t("addAccount")}
			</button>
		</div>
	);
}

/**
 * The action buttons in a provider card header.
 *
 * @param props - the provider state and action callbacks.
 * @returns the header action row.
 */
function ProviderActions(props: ProviderActionsProps) {
	const { id, providerDisabled, busy, toggleBusy, t } = props;
	if (providerDisabled) {
		return (
			<div className="dsh-subscription-provider-actions">
				<button
					type="button"
					disabled={toggleBusy}
					aria-haspopup="dialog"
					onClick={props.onEnable}
				>
					{t("antigravityEnable")}
				</button>
			</div>
		);
	}
	return (
		<div className="dsh-subscription-provider-actions">
			{!busy && <AddAccountButtons {...props} />}
			{/* 与同排其它按钮一致：登录/取消进行中不开第二个写配置的弹窗. */}
			{!busy && (
				<button type="button" aria-haspopup="dialog" onClick={props.onManage}>
					<ProviderActionIcon icon="manage" />
					{t("accountsManage")}
				</button>
			)}
			{!busy && id === "antigravity" && (
				<button type="button" disabled={toggleBusy} onClick={props.onDisable}>
					{t("antigravityDisable")}
				</button>
			)}
			{busy && (
				<button type="button" onClick={props.onCancel}>
					{t("cancel")}
				</button>
			)}
		</div>
	);
}

/**
 * Rows of one account's usage windows, or the Antigravity quota summary when it applies.
 *
 * @param props - the visible windows and the quota display state.
 * @returns the usage rows.
 */
function UsageWindowRows(props: {
	providerId: SubscriptionProvider;
	windows: UsageWindow[];
	quotaMode: QuotaDisplayMode;
	quotaNow: number;
	t: SectionTranslate;
}) {
	const { providerId, windows, quotaMode, quotaNow, t } = props;
	if (
		providerId === "antigravity" &&
		windows.some((window) => antigravityQuotaScope(window.scope))
	) {
		return <AntigravityQuotaSummary windows={windows} t={t} mode={quotaMode} />;
	}
	return (
		<>
			{keyedUsageWindows(windows).map(({ window, key }) => {
				const percent = quotaPercent(window.usedPercent, quotaMode);
				return (
					<div key={key} style={styles.usageRow}>
						<div style={styles.usageMeta}>
							<span>{usageWindowLabel(t, window)}</span>
							<span style={{ color: usageBarColor(window.usedPercent) }}>
								{quotaText(window.usedPercent, quotaMode, t)}
								{usageResetText(t, window, quotaNow)}
							</span>
						</div>
						<div style={styles.usageTrack} aria-hidden>
							<div
								style={{
									...styles.usageFill,
									width: `${percent ?? 0}%`,
									background: usageBarColor(window.usedPercent),
								}}
							/>
						</div>
					</div>
				);
			})}
		</>
	);
}

type ResetCredit = NonNullable<ProviderUsage["resetCredits"]>[number];

/**
 * One reset credit row, with the redeem button on the next-to-expire credit.
 *
 * @param props - the credit and the redeem button state.
 * @returns the row.
 */
function ResetCreditRow(props: {
	credit: ResetCredit;
	isNext: boolean;
	resetBusy: boolean;
	checking: boolean;
	resetBlock: ReturnType<typeof resetActionBlock>;
	onPrepareReset: () => void;
	t: SectionTranslate;
}) {
	const { credit, isNext, resetBusy, checking, resetBlock, onPrepareReset, t } =
		props;
	const resetDisabled = resetBusy || resetBlock !== undefined;
	return (
		<div className="subscriptions-reset-row">
			<span>
				{credit.expiresAt === undefined
					? t("resetCreditExpiryUnknown")
					: t("resetCreditExpires", {
							date: new Date(credit.expiresAt).toLocaleString(),
						})}
			</span>
			{isNext && (
				<button
					type="button"
					aria-disabled={resetDisabled}
					title={t(
						resetBusy ? "resetUseChecking" : (resetBlock ?? "resetUseReady"),
					)}
					style={{
						height: 22,
						minHeight: 22,
						padding: "0 7px",
						opacity: resetDisabled ? 0.35 : 1,
						cursor: resetDisabled ? "not-allowed" : "pointer",
					}}
					onClick={() => {
						if (!resetDisabled) {
							onPrepareReset();
						}
					}}
				>
					{checking ? t("resetUseChecking") : t("resetUseButton")}
				</button>
			)}
		</div>
	);
}

interface CodexCreditsProps {
	usage: ProviderUsage | undefined;
	accountKey: string;
	resetBusy: boolean;
	resetAccount: string | undefined;
	resetMessage: string;
	onPrepareReset: () => void;
	t: SectionTranslate;
}

/**
 * The collapsible list of redeemable reset credits for one Codex account.
 *
 * @param props - the credit state and redeem callbacks.
 * @returns the details element.
 */
function ResetCreditList(
	props: Omit<CodexCreditsProps, "resetMessage"> & {
		balance: string | undefined;
		resetCount: string;
	},
) {
	const {
		usage,
		accountKey,
		resetBusy,
		resetAccount,
		onPrepareReset,
		balance,
		resetCount,
		t,
	} = props;
	const sortedCredits = [...(usage?.resetCredits ?? [])].sort(
		(a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity),
	);
	const nextReset = sortedCredits.find(
		(c) => c.expiresAt === undefined || c.expiresAt > Date.now(),
	);
	const resetBlock = usage ? resetActionBlock(usage) : "resetUseRefresh";
	return (
		<details className="subscriptions-reset-credits">
			<summary>
				{balance !== undefined && <span>{balance}</span>}
				<span className="subscriptions-reset-count">
					<span>{resetCount}</span>
					<span className="subscriptions-reset-disclosure">
						<span className="subscriptions-reset-expand">
							{t("modelsExpand")}
						</span>
						<span className="subscriptions-reset-collapse">
							{t("modelsCollapse")}
						</span>
						<svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16">
							<path
								d="m4 6 4 4 4-4"
								fill="none"
								stroke="currentColor"
								strokeWidth="1.5"
								strokeLinecap="round"
								strokeLinejoin="round"
							/>
						</svg>
					</span>
				</span>
			</summary>
			<div className="subscriptions-reset-list">
				{sortedCredits.map((credit, index) => (
					<ResetCreditRow
						key={credit.id ?? index}
						credit={credit}
						isNext={credit === nextReset}
						resetBusy={resetBusy}
						checking={resetBusy && resetAccount === accountKey}
						resetBlock={resetBlock}
						onPrepareReset={onPrepareReset}
						t={t}
					/>
				))}
			</div>
		</details>
	);
}

/**
 * Codex credit balance and reset-credit summary for one account.
 *
 * @param props - the usage snapshot and reset state.
 * @returns the summary block, or null when there is nothing to show.
 */
function CodexCredits(props: CodexCreditsProps) {
	const { usage, accountKey, resetAccount, resetMessage, t } = props;
	const balance = creditBalanceText(usage?.credits, t);
	const hasCreditInfo =
		balance !== undefined || usage?.resetCredits !== undefined;
	const showMessage = resetAccount === accountKey && !!resetMessage;
	if (!hasCreditInfo && !showMessage) {
		return null;
	}
	const creditCount = usage?.resetCredits?.length ?? 0;
	const resetCount =
		creditCount === 1
			? t("resetCreditAvailable")
			: t("resetCreditsAvailable", { count: creditCount });
	return (
		<div className="subscriptions-credit-summary" style={styles.statusLine}>
			{creditCount > 0 ? (
				<ResetCreditList {...props} balance={balance} resetCount={resetCount} />
			) : (
				hasCreditInfo && (
					<div className="subscriptions-credit-line">
						{balance !== undefined && <span>{balance}</span>}
						{usage?.resetCredits !== undefined && (
							<span className="subscriptions-reset-count">{resetCount}</span>
						)}
					</div>
				)
			)}
			{showMessage && (
				<p role="status" style={styles.statusLine}>
					{resetMessage}
				</p>
			)}
		</div>
	);
}

interface AccountRowProps {
	providerId: SubscriptionProvider;
	account: AccountStatus;
	visibleModels: string[] | undefined;
	usage: ProviderUsage | undefined;
	usageError: string | undefined;
	usageLoading: boolean;
	quotaMode: QuotaDisplayMode;
	quotaNow: number;
	resetBusy: boolean;
	resetAccount: string | undefined;
	resetMessage: string;
	t: SectionTranslate;
	onSetDefault: () => void;
	onLogout: (display: string) => void;
	onRefreshUsage: () => void;
	onPrepareReset: () => void;
}

/**
 * Status lines of the usage block: loading, failure, and the empty-filter notice.
 *
 * @param props - the usage snapshot, error, and visible window count.
 * @returns the status paragraphs.
 */
function UsageStatusLines(props: {
	usage: ProviderUsage | undefined;
	usageError: string | undefined;
	shownCount: number;
	t: SectionTranslate;
}) {
	const { usage, usageError, shownCount, t } = props;
	const hasWindows = usage?.windows !== undefined && usage.windows.length > 0;
	return (
		<>
			{usage === undefined && usageError === undefined && (
				<p style={styles.statusLine}>{t("usageLoading")}</p>
			)}
			{usageError !== undefined && (
				<p style={styles.errorLine}>
					{t("usageError", { message: usageError })}
				</p>
			)}
			{hasWindows && shownCount === 0 && (
				<p style={styles.statusLine}>{t("usageNoVisibleModels")}</p>
			)}
		</>
	);
}

/**
 * The usage block of one account: header, freshness, windows, and Codex credits.
 *
 * @param props - the account row props.
 * @returns the usage block.
 */
function AccountUsage(props: AccountRowProps) {
	const { providerId, account, usage, usageError, usageLoading, t } = props;
	const shownWindows = visibleUsageWindows(
		providerId,
		usage?.windows,
		props.visibleModels,
	);
	return (
		<div style={styles.usage}>
			<div style={styles.usageHeader}>
				<span style={styles.usageTitle}>{t("usageTitle")}</span>
				{usage?.plan !== undefined && (
					<span style={styles.usagePlan}>
						{t("usagePlan", { plan: usage.plan })}
					</span>
				)}
				{usage?.supported !== false && (
					<ProviderRefreshButton
						label={t("usageRefresh")}
						disabled={usageLoading}
						onClick={props.onRefreshUsage}
					/>
				)}
			</div>
			{usage && <UsageFreshness usage={usage} t={t} />}
			<UsageStatusLines
				usage={usage}
				usageError={usageError}
				shownCount={shownWindows.length}
				t={t}
			/>
			<UsageWindowRows
				providerId={providerId}
				windows={shownWindows}
				quotaMode={props.quotaMode}
				quotaNow={props.quotaNow}
				t={t}
			/>
			{providerId === "codex" && (
				<CodexCredits
					usage={usage}
					accountKey={account.key}
					resetBusy={props.resetBusy}
					resetAccount={props.resetAccount}
					resetMessage={props.resetMessage}
					onPrepareReset={props.onPrepareReset}
					t={t}
				/>
			)}
			{providerId === "codex" && usage?.resetCreditsError !== undefined && (
				<p style={styles.errorLine}>
					{t("resetCreditsError", { message: usage.resetCreditsError })}
				</p>
			)}
		</div>
	);
}

/**
 * One logged-in account: default star, name, plan, expiry, logout, and its usage block.
 *
 * @param props - the account, its usage state, and action callbacks.
 * @returns the account row.
 */
function AccountRow(props: AccountRowProps) {
	const { account, usage, usageError, usageLoading, t } = props;
	const display = account.account ?? account.key;
	const showUsage =
		usage !== undefined || usageError !== undefined || usageLoading;
	return (
		<div style={styles.accountRow}>
			<div style={styles.accountHeader}>
				<button
					type="button"
					style={styles.starButton}
					title={account.isDefault ? t("defaultBadge") : t("setDefault")}
					onClick={() => {
						if (!account.isDefault) {
							props.onSetDefault();
						}
					}}
				>
					{account.isDefault ? "★" : "☆"}
				</button>
				<span style={styles.accountName}>{display}</span>
				{account.plan !== undefined && (
					<span style={styles.usagePlan}>{account.plan}</span>
				)}
				{account.expiresAt !== undefined && (
					<span style={styles.statusLine}>
						{t("accountExpires", {
							date: new Date(account.expiresAt).toLocaleString(),
						})}
					</span>
				)}
				<button
					type="button"
					style={{ marginLeft: "auto", flexShrink: 0 }}
					onClick={() => {
						props.onLogout(display);
					}}
				>
					{t("logout")}
				</button>
			</div>
			{showUsage && <AccountUsage {...props} />}
		</div>
	);
}

/**
 * Saved accounts of a disabled provider, shown with a logout button only.
 *
 * @param props - the accounts and the logout callback.
 * @returns the notice and account rows, or null when there are none.
 */
function SavedAccounts(props: {
	accounts: AccountStatus[];
	t: SectionTranslate;
	onLogout: (account: string, display: string) => void;
}) {
	const { accounts, t, onLogout } = props;
	if (accounts.length === 0) {
		return null;
	}
	return (
		<>
			<p style={styles.statusLine}>
				{t("antigravitySavedAccounts", { count: accounts.length })}
			</p>
			{accounts.map((account) => {
				const display = account.account ?? account.key;
				return (
					<div key={account.key} style={styles.accountRow}>
						<div style={styles.accountHeader}>
							<span style={styles.accountName}>{display}</span>
							<button
								type="button"
								style={{ marginLeft: "auto", flexShrink: 0 }}
								onClick={() => {
									onLogout(account.key, display);
								}}
							>
								{t("logout")}
							</button>
						</div>
					</div>
				);
			})}
		</>
	);
}

/**
 * The pending device-flow code with its copy and open-page buttons.
 *
 * @param props - the code, its copied flag, and the copy callback.
 * @returns the code card.
 */
function DeviceCodeCard(props: {
	deviceCode: { userCode: string; verificationUrl: string };
	copied: boolean;
	t: SectionTranslate;
	onCopy: () => void;
}) {
	const { deviceCode, copied, t, onCopy } = props;
	return (
		<div style={styles.deviceCode}>
			<span style={styles.statusLine}>{t("deviceCodePrompt")}</span>
			<span style={styles.deviceCodeText}>{deviceCode.userCode}</span>
			<div style={styles.actions}>
				<button type="button" onClick={onCopy}>
					{copied ? t("deviceCodeCopied") : t("deviceCodeCopy")}
				</button>
				<button
					type="button"
					onClick={() => {
						window.open(deviceCode.verificationUrl, "_blank", "noopener");
					}}
				>
					{t("deviceCodeOpenPage")}
				</button>
			</div>
		</div>
	);
}

/**
 * The manual-paste fallback shown while a login attempt is busy without a device code.
 *
 * @param props - the draft value and its callbacks.
 * @returns the collapsible manual entry.
 */
function ManualLogin(props: {
	value: string;
	t: SectionTranslate;
	onChange: (value: string) => void;
	onSubmit: () => void;
}) {
	const { value, t, onChange, onSubmit } = props;
	return (
		<details style={styles.manual}>
			<summary>{t("manualSummary")}</summary>
			<div style={styles.manualRow}>
				<input
					style={styles.manualInput}
					value={value}
					placeholder={t("manualPlaceholder")}
					onChange={(event) => onChange(event.target.value)}
				/>
				<button type="button" onClick={onSubmit}>
					{t("submit")}
				</button>
			</div>
		</details>
	);
}

/**
 * Proxy settings state: the loaded config, the dialog drafts, and the save/test actions.
 *
 * @param rpc - the logical-RPC caller, absent while the face is missing.
 * @param t - section translate.
 * @returns the state and handlers the proxy card and dialog render from.
 */
function useProxySettings(
	rpc: SubscriptionsSectionInjected["rpc"] | undefined,
	t: SectionTranslate,
) {
	// Proxy config as last answered by `proxyGet`/`proxySet`.
	const [proxy, setProxy] = useState<ProxyConfigView | undefined>(undefined);
	const [proxyLoadError, setProxyLoadError] = useState<string | undefined>(
		undefined,
	);
	// Proxy dialog state (draft fields; the password never pre-fills).
	const [proxyOpen, setProxyOpen] = useState(false);
	const [proxyEnabled, setProxyEnabled] = useState(false);
	const [proxyUrl, setProxyUrl] = useState("");
	const [proxyUsername, setProxyUsername] = useState("");
	const [proxyPassword, setProxyPassword] = useState("");
	const [proxyClearPassword, setProxyClearPassword] = useState(false);
	const [proxyBypass, setProxyBypass] = useState("");
	const [proxySaving, setProxySaving] = useState(false);
	const [proxyTesting, setProxyTesting] = useState(false);
	const [proxyMessage, setProxyMessage] = useState<
		{ tone: "success" | "error"; text: string } | undefined
	>(undefined);
	const [proxyTestResult, setProxyTestResult] = useState<
		ProxyTestResult | undefined
	>(undefined);
	// Proxy configuration: load once on mount; the dialog drives proxySet/proxyTest.
	useEffect(() => {
		if (rpc === undefined) {
			return;
		}
		let alive = true;
		void callSubscriptionsAuth<ProxyConfigView>(rpc, "proxyGet", {})
			.then((view) => {
				if (!alive) {
					return;
				}
				setProxy(view);
				setProxyLoadError(undefined);
			})
			.catch((error) => {
				if (alive) {
					setProxyLoadError(messageOf(error));
				}
			});
		return () => {
			alive = false;
		};
	}, [rpc]);

	useEffect(() => {
		if (!proxyOpen) {
			return;
		}
		const onKey = (event: KeyboardEvent): void => {
			if (event.key === "Escape") {
				setProxyOpen(false);
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [proxyOpen]);

	const openProxyDialog = useCallback((): void => {
		if (proxy === undefined) {
			return;
		}
		setProxyEnabled(proxy.enabled);
		setProxyUrl(proxy.url);
		setProxyUsername(proxy.username ?? "");
		setProxyPassword("");
		setProxyClearPassword(false);
		setProxyBypass(proxy.bypass.join(", "));
		setProxyMessage(undefined);
		setProxyTestResult(undefined);
		setProxyOpen(true);
	}, [proxy]);

	const saveProxy = useCallback(async (): Promise<void> => {
		if (rpc === undefined) {
			return;
		}
		setProxySaving(true);
		setProxyMessage(undefined);
		try {
			const view = await callSubscriptionsAuth<ProxyConfigView>(
				rpc,
				"proxySet",
				{
					enabled: proxyEnabled,
					url: proxyUrl.trim(),
					username: proxyUsername,
					...proxyPasswordField(proxyClearPassword, proxyPassword),
					bypass: proxyBypass
						.split(/[, \n]/)
						.map((entry) => entry.trim())
						.filter((entry) => entry !== ""),
				},
			);
			setProxy(view);
			setProxyLoadError(undefined);
			setProxyMessage({ tone: "success", text: t("proxySaved") });
			setProxyOpen(false);
		} catch (error) {
			setProxyMessage({
				tone: "error",
				text: t("proxySaveFailed", { message: messageOf(error) }),
			});
		} finally {
			setProxySaving(false);
		}
	}, [
		rpc,
		proxyEnabled,
		proxyUrl,
		proxyUsername,
		proxyPassword,
		proxyClearPassword,
		proxyBypass,
		t,
	]);

	const testProxy = useCallback(async (): Promise<void> => {
		if (rpc === undefined || proxyTesting) {
			return;
		}
		setProxyTesting(true);
		setProxyTestResult(undefined);
		try {
			// Test the dialog's current inputs (they do not need to be saved first);
			// the host builds a throwaway agent for the probe.
			setProxyTestResult(
				await callSubscriptionsAuth<ProxyTestResult>(rpc, "proxyTest", {
					proxy: {
						url: proxyUrl.trim(),
						...(proxyUsername.trim() !== ""
							? { username: proxyUsername.trim() }
							: {}),
						...(proxyPassword !== "" ? { password: proxyPassword } : {}),
					},
				}),
			);
		} catch (error) {
			setProxyTestResult({
				ok: false,
				viaProxy: false,
				error: messageOf(error),
			});
		} finally {
			setProxyTesting(false);
		}
	}, [rpc, proxyTesting, proxyUrl, proxyUsername, proxyPassword]);

	return {
		proxy,
		proxyLoadError,
		proxyOpen,
		setProxyOpen,
		proxyEnabled,
		setProxyEnabled,
		proxyUrl,
		setProxyUrl,
		proxyUsername,
		setProxyUsername,
		proxyPassword,
		setProxyPassword,
		proxyClearPassword,
		setProxyClearPassword,
		proxyBypass,
		setProxyBypass,
		proxySaving,
		proxyTesting,
		proxyMessage,
		proxyTestResult,
		openProxyDialog,
		saveProxy,
		testProxy,
	};
}

interface ResetConfirmation {
	account: string;
	ticket: string;
	expiresAt: number;
	creditExpiresAt?: number;
	weeklyUsedPercent: number;
}

/**
 * Confirmation dialog before a Codex usage-limit reset credit is spent.
 *
 * @param props - the pending confirmation, its acknowledgement state, and callbacks.
 * @returns the modal dialog.
 */
function ResetConfirmDialog(props: {
	dialogRef: RefObject<HTMLDialogElement>;
	confirmation: ResetConfirmation | undefined;
	accountLabel: string | undefined;
	acknowledged: boolean;
	busy: boolean;
	t: SectionTranslate;
	onAcknowledge: (value: boolean) => void;
	onDismiss: () => void;
	onConfirm: () => void;
}) {
	const {
		dialogRef,
		confirmation,
		accountLabel,
		acknowledged,
		busy,
		t,
		onAcknowledge,
		onDismiss,
		onConfirm,
	} = props;
	return (
		<dialog
			ref={dialogRef}
			className="subscriptions-reset-dialog"
			aria-labelledby="subscriptions-reset-title"
			onCancel={onDismiss}
			onClose={onDismiss}
			style={{
				...styles.modal,
				display: confirmation ? "flex" : "none",
				margin: "auto",
				color: "var(--dsw-alias-label-primary)",
			}}
		>
			{confirmation && (
				<>
					<h3
						id="subscriptions-reset-title"
						style={{ ...styles.modalTitle, margin: 0 }}
					>
						{t("resetUseConfirmTitle")}
					</h3>
					<p style={{ ...styles.statusLine, overflowWrap: "anywhere" }}>
						{accountLabel ?? confirmation.account}
					</p>
					<div style={{ ...styles.usageMeta, gap: 12 }}>
						<span>{t("usageWeekly")}</span>
						<strong>{Math.round(confirmation.weeklyUsedPercent)}%</strong>
					</div>
					<div style={styles.usageMeta}>
						<span>
							{confirmation.creditExpiresAt === undefined
								? t("resetCreditExpiryUnknown")
								: t("resetCreditExpires", {
										date: new Date(
											confirmation.creditExpiresAt,
										).toLocaleString(),
									})}
						</span>
					</div>
					<p style={{ ...styles.statusLine, margin: "4px 0" }}>
						{t("resetUseWarning")}
					</p>
					<label
						style={{
							display: "flex",
							gap: 8,
							alignItems: "flex-start",
							fontSize: 12,
						}}
					>
						<input
							type="checkbox"
							checked={acknowledged}
							onChange={(e) => onAcknowledge(e.target.checked)}
						/>
						{t("resetUseAcknowledge")}
					</label>
					<div
						className="dsh-subscription-dialog-actions"
						style={{
							...styles.actions,
							justifyContent: "flex-end",
							marginTop: 8,
						}}
					>
						<button type="button" onClick={onDismiss}>
							{t("cancel")}
						</button>
						<button
							type="button"
							className="dsh-subscription-primary"
							style={{
								opacity: acknowledged ? 1 : 0.35,
								cursor: acknowledged ? "pointer" : "not-allowed",
							}}
							disabled={!acknowledged || busy}
							onClick={onConfirm}
						>
							{t("resetUseConfirm")}
						</button>
					</div>
				</>
			)}
		</dialog>
	);
}

/**
 * Confirmation dialog before the opt-in Antigravity provider is enabled.
 *
 * @param props - the open flag, its acknowledgement state, and callbacks.
 * @returns the modal dialog.
 */
function AntigravityEnableDialog(props: {
	dialogRef: RefObject<HTMLDialogElement>;
	open: boolean;
	acknowledged: boolean;
	busy: boolean;
	t: SectionTranslate;
	onAcknowledge: (value: boolean) => void;
	onDismiss: () => void;
	onConfirm: () => void;
}) {
	const {
		dialogRef,
		open,
		acknowledged,
		busy,
		t,
		onAcknowledge,
		onDismiss,
		onConfirm,
	} = props;
	return (
		<dialog
			ref={dialogRef}
			className="subscriptions-reset-dialog"
			aria-labelledby="subscriptions-antigravity-enable-title"
			onCancel={onDismiss}
			onClose={onDismiss}
			style={{
				...styles.modal,
				display: open ? "flex" : "none",
				margin: "auto",
				color: "var(--dsw-alias-label-primary)",
			}}
		>
			{open && (
				<>
					<h3
						id="subscriptions-antigravity-enable-title"
						style={{ ...styles.modalTitle, margin: 0 }}
					>
						{t("antigravityEnableConfirmTitle")}
					</h3>
					<p
						style={{
							...styles.statusLine,
							margin: "4px 0",
							color: "var(--dsw-alias-label-secondary)",
						}}
					>
						{t("antigravityEnableConfirmBody")}
					</p>
					<label
						style={{
							display: "flex",
							gap: 8,
							alignItems: "flex-start",
							fontSize: 12,
						}}
					>
						<input
							type="checkbox"
							checked={acknowledged}
							onChange={(e) => onAcknowledge(e.target.checked)}
						/>
						{t("antigravityEnableAcknowledge")}
					</label>
					<div
						className="dsh-subscription-dialog-actions"
						style={{
							...styles.actions,
							justifyContent: "flex-end",
							marginTop: 8,
						}}
					>
						<button type="button" onClick={onDismiss}>
							{t("cancel")}
						</button>
						<button
							type="button"
							className="dsh-subscription-primary"
							style={{
								opacity: acknowledged ? 1 : 0.35,
								cursor: acknowledged ? "pointer" : "not-allowed",
							}}
							disabled={!acknowledged || busy}
							onClick={onConfirm}
						>
							{t("antigravityEnableConfirm")}
						</button>
					</div>
				</>
			)}
		</dialog>
	);
}

/**
 * The proxy configuration modal: draft fields plus test, save, and cancel.
 *
 * @param props - the proxy settings state and the section translate.
 * @returns the modal overlay.
 */
function ProxyDialog(props: {
	settings: ReturnType<typeof useProxySettings>;
	t: SectionTranslate;
}) {
	const { settings, t } = props;
	const {
		setProxyOpen,
		proxyEnabled,
		setProxyEnabled,
		proxyUrl,
		setProxyUrl,
		proxyUsername,
		setProxyUsername,
		proxyPassword,
		setProxyPassword,
		proxyClearPassword,
		setProxyClearPassword,
		proxyBypass,
		setProxyBypass,
		proxySaving,
		proxyTesting,
		proxyMessage,
		proxyTestResult,
		saveProxy,
		testProxy,
	} = settings;
	return (
		<div style={styles.modalOverlay}>
			<button
				type="button"
				tabIndex={-1}
				aria-hidden="true"
				style={styles.modalBackdrop}
				onClick={() => setProxyOpen(false)}
			/>
			<div style={styles.modal}>
				<div style={styles.modalHeader}>
					<span style={styles.modalTitle}>{t("proxyDialogTitle")}</span>
					<button
						type="button"
						style={{ marginLeft: "auto" }}
						onClick={() => setProxyOpen(false)}
					>
						{t("proxyDialogClose")}
					</button>
				</div>
				<label style={styles.proxyCheck}>
					<input
						type="checkbox"
						checked={proxyEnabled}
						onChange={(event) => setProxyEnabled(event.target.checked)}
					/>
					<span>{t("proxyEnabled")}</span>
				</label>
				<label style={styles.proxyField}>
					<span style={styles.proxyLabel}>{t("proxyUrl")}</span>
					<input
						style={styles.proxyInput}
						value={proxyUrl}
						placeholder={t("proxyUrlPlaceholder")}
						onChange={(event) => setProxyUrl(event.target.value)}
					/>
					<p style={styles.proxyHint}>{t("proxyUrlHint")}</p>
				</label>
				<label style={styles.proxyField}>
					<span style={styles.proxyLabel}>{t("proxyUsername")}</span>
					<input
						style={styles.proxyInput}
						value={proxyUsername}
						placeholder={t("proxyUsernamePlaceholder")}
						onChange={(event) => setProxyUsername(event.target.value)}
					/>
				</label>
				<div style={styles.proxyField}>
					<span style={styles.proxyLabel}>{t("proxyPassword")}</span>
					<input
						type="password"
						style={styles.proxyInput}
						value={proxyPassword}
						placeholder={t("proxyPasswordPlaceholder")}
						onChange={(event) => setProxyPassword(event.target.value)}
					/>
					<label style={styles.proxyCheck}>
						<input
							type="checkbox"
							checked={proxyClearPassword}
							onChange={(event) => setProxyClearPassword(event.target.checked)}
						/>
						<span>{t("proxyClearPassword")}</span>
					</label>
				</div>
				<label style={styles.proxyField}>
					<span style={styles.proxyLabel}>{t("proxyBypass")}</span>
					<input
						style={styles.proxyInput}
						value={proxyBypass}
						placeholder={t("proxyBypassPlaceholder")}
						onChange={(event) => setProxyBypass(event.target.value)}
					/>
					<p style={styles.proxyHint}>{t("proxyBypassHint")}</p>
				</label>
				<p style={styles.proxyHint}>{t("proxyNote")}</p>
				{proxyMessage !== undefined && (
					<p
						style={{
							...styles.proxyMessage,
							color: messageColor(proxyMessage.tone),
						}}
					>
						{proxyMessage.text}
					</p>
				)}
				{proxyTestResult !== undefined && (
					<p
						style={{
							...styles.proxyMessage,
							color: proxyTestResult.ok
								? "var(--dsw-alias-state-success-primary)"
								: "var(--dsw-alias-state-error-primary)",
						}}
					>
						{proxyTestText(t, proxyTestResult)}
					</p>
				)}
				<div
					className="dsh-subscription-dialog-actions"
					style={styles.proxyActions}
				>
					<button
						type="button"
						disabled={proxyTesting}
						onClick={() => {
							void testProxy();
						}}
					>
						{proxyTesting ? t("proxyTesting") : t("proxyTest")}
					</button>
					<button
						type="button"
						className="dsh-subscription-primary"
						disabled={proxySaving}
						onClick={() => {
							void saveProxy();
						}}
					>
						{proxySaving ? t("proxySaving") : t("proxySave")}
					</button>
					<button type="button" onClick={() => setProxyOpen(false)}>
						{t("proxyCancel")}
					</button>
				</div>
			</div>
		</div>
	);
}

/**
 * The handler that opens the usage dashboard and closes the Settings panel, when one applies.
 *
 * @param openUsageDashboard - the layout service's page selector, absent on hosts without it.
 * @param embedded - whether the section is already hosted inside the dashboard page.
 * @param close - closes the Settings panel.
 * @returns the click handler, or undefined when the dashboard cannot be opened from here.
 */
function dashboardOpener(
	openUsageDashboard: (() => void) | undefined,
	embedded: boolean,
	close: (() => void) | undefined,
): (() => void) | undefined {
	if (openUsageDashboard === undefined || embedded) {
		return undefined;
	}
	return (): void => {
		openUsageDashboard();
		close?.();
	};
}

/**
 * Put focus back after a status refresh re-rendered the panel the user was in.
 *
 * @param previous - the element and provider that held focus before the refresh.
 * @param tabs - the provider tab buttons, the fallback target.
 */
function restoreProviderFocus(
	previous: { element: HTMLElement; provider: SubscriptionProvider } | null,
	tabs: Partial<Record<SubscriptionProvider, HTMLButtonElement>>,
): void {
	if (
		!previous ||
		(document.activeElement !== document.body &&
			document.activeElement !== previous.element)
	) {
		return;
	}
	if (previous.element.isConnected) {
		previous.element.focus();
	} else {
		tabs[previous.provider]?.focus();
	}
}

/**
 * Keep a `<dialog>` modal while `open` holds and closed otherwise.
 *
 * @param ref - the dialog element.
 * @param open - whether the dialog should be shown.
 */
function useModalDialog(
	ref: RefObject<HTMLDialogElement>,
	open: boolean,
): void {
	useEffect(() => {
		if (open) {
			ref.current?.showModal();
		} else {
			ref.current?.close();
		}
	}, [ref, open]);
}

/**
 * Providers whose login attempt has settled: they serve an account or are no longer busy.
 *
 * @param providers - the `status` endpoint's providers.
 * @returns the settled provider ids.
 */
function settledProviders(
	providers: Record<SubscriptionProvider, ProviderStatus>,
): SubscriptionProvider[] {
	return PROVIDERS.map(({ id }) => id).filter(
		(id) => providers[id].accounts.length > 0 || !providers[id].busy,
	);
}

/**
 * The Subscriptions settings page component.
 *
 * @param props - the slot inject face ({@link SubscriptionsSectionInjected}).
 * @returns the section body, or a notice while the RPC face is absent.
 */
export function SubscriptionsSection(props: SubscriptionsSectionProps) {
	const quotaMode = useQuotaDisplayMode();
	const quotaNow = useQuotaClock();
	const {
		rpc,
		hideUsageHint = false,
		embedded = false,
		close,
		openUsageDashboard,
	} = props;
	const t = props.t ?? fallbackTranslate;
	// Settings → Subscriptions must stay a way into the dashboard once the
	// sidebar launcher is hidden; the shell owns the Settings dialog, so the
	// section closes it after asking the layout service for the page.
	const openDashboard = dashboardOpener(openUsageDashboard, embedded, close);
	const [statuses, setStatuses] = useState<
		Partial<Record<SubscriptionProvider, ProviderStatus>>
	>({});
	// Undefined until a status snapshot arrives or the user chooses a tab.
	const [selectedProvider, setSelectedProvider] =
		useState<SubscriptionProvider>();
	const tabIdPrefix = useId();
	const tabRefs = useRef<
		Partial<Record<SubscriptionProvider, HTMLButtonElement>>
	>({});
	const focusToRestore = useRef<{
		element: HTMLElement;
		provider: SubscriptionProvider;
	} | null>(null);
	useLayoutEffect(() => {
		const previous = focusToRestore.current;
		focusToRestore.current = null;
		restoreProviderFocus(previous, tabRefs.current);
	}, []);
	const sortedProviders = sortedSubscriptionProviders(statuses);
	const activeProvider = selectedProvider ?? sortedProviders[0].id;
	const [errors, setErrors] = useState<
		Partial<Record<SubscriptionProvider, string>>
	>({});
	const [manualDrafts, setManualDrafts] = useState<
		Record<SubscriptionProvider, string>
	>({
		codex: "",
		claude: "",
		grok: "",
		copilot: "",
		antigravity: "",
	});
	// Pending device-flow codes (copilot), shown while the attempt polls.
	const [deviceCodes, setDeviceCodes] = useState<
		Partial<
			Record<
				SubscriptionProvider,
				{ userCode: string; verificationUrl: string }
			>
		>
	>({});
	const [copiedCode, setCopiedCode] = useState<
		SubscriptionProvider | undefined
	>(undefined);
	// Usage snapshots keyed `${provider}:${accountKey}` — every account tracks its own windows.
	const [usages, setUsages] = useState<Record<string, ProviderUsage>>({});
	const [usageErrors, setUsageErrors] = useState<Record<string, string>>({});
	const [usageLoading, setUsageLoading] = useState<Record<string, boolean>>({});
	const [resetConfirmation, setResetConfirmation] =
		useState<ResetConfirmation>();
	const [resetBusy, setResetBusy] = useState(false);
	const [resetAcknowledged, setResetAcknowledged] = useState(false);
	const [resetMessage, setResetMessage] = useState("");
	const [resetAccount, setResetAccount] = useState<string>();
	const resetDialogRef = useRef<HTMLDialogElement>(null);
	useModalDialog(resetDialogRef, resetConfirmation !== undefined);
	const [antigravityConfirmOpen, setAntigravityConfirmOpen] = useState(false);
	const [antigravityAcknowledged, setAntigravityAcknowledged] = useState(false);
	const [antigravityToggleBusy, setAntigravityToggleBusy] = useState(false);
	const antigravityDialogRef = useRef<HTMLDialogElement>(null);
	useModalDialog(antigravityDialogRef, antigravityConfirmOpen);
	const resetInflight = useRef(false);
	const mountedRef = useRef(true);
	const pollersRef = useRef(
		new Map<SubscriptionProvider, ReturnType<typeof setInterval>>(),
	);
	/** Accounts with a `usage` call in flight; guards the auto-fetch effect against re-entry. */
	const usageInflightRef = useRef(new Set<string>());
	const proxySettings = useProxySettings(rpc, t);
	const { proxy, proxyLoadError, openProxyDialog } = proxySettings;
	const [managedProvider, setManagedProvider] = useState<{
		id: SubscriptionProvider;
		name: string;
	}>();
	const setProviderError = useCallback(
		(provider: SubscriptionProvider, message: string | undefined): void => {
			if (!mountedRef.current) {
				return;
			}
			setErrors((prev) => {
				const next = { ...prev };
				if (message === undefined) {
					delete next[provider];
				} else {
					next[provider] = message;
				}
				return next;
			});
		},
		[],
	);

	const stopPolling = useCallback((provider: SubscriptionProvider): void => {
		const poller = pollersRef.current.get(provider);
		if (poller !== undefined) {
			clearInterval(poller);
			pollersRef.current.delete(provider);
		}
	}, []);

	/** Refetch every provider's status; stop a provider's poller once its attempt settles. */
	const refresh = useCallback(async (): Promise<void> => {
		if (rpc === undefined) {
			return;
		}
		let response: StatusResponse;
		try {
			response = await callSubscriptionsAuth<StatusResponse>(rpc, "status", {});
		} catch (error) {
			// A failed poll must not kill the page; busy providers keep polling and
			// the action paths report their own errors. But staying silent turns a
			// persistent failure into an endless "Checking…" — show it instead.
			const message = messageOf(error);
			for (const { id } of PROVIDERS) {
				setProviderError(id, message);
			}
			return;
		}
		if (!mountedRef.current) {
			return;
		}
		focusToRestore.current = captureProviderFocus();
		setStatuses(response.providers);
		setSelectedProvider(
			(current) =>
				current ?? sortedSubscriptionProviders(response.providers)[0].id,
		);
		// The poll recovered: drop any error line a previous failed poll left.
		for (const { id } of PROVIDERS) {
			setProviderError(id, undefined);
		}
		for (const id of settledProviders(response.providers)) {
			stopPolling(id);
			// The attempt settled (success, timeout, or cancel): drop the code card.
			setDeviceCodes((prev) => withoutDeviceCode(prev, id));
		}
	}, [rpc, stopPolling, setProviderError]);

	const startPolling = useCallback(
		(provider: SubscriptionProvider): void => {
			if (pollersRef.current.has(provider)) {
				return;
			}
			pollersRef.current.set(
				provider,
				setInterval(() => {
					void refresh();
				}, POLL_INTERVAL_MS),
			);
		},
		[refresh],
	);

	// Initial load; every busy provider (e.g. an attempt started before a page
	// reload) resumes polling. Teardown clears pollers and the mounted guard.
	useEffect(() => {
		mountedRef.current = true;
		void refresh().then(() => {
			if (!mountedRef.current) {
				return;
			}
			setStatuses((current) => {
				for (const { id } of PROVIDERS) {
					if (current[id]?.busy === true) {
						startPolling(id);
					}
				}
				return current;
			});
		});
		return () => {
			mountedRef.current = false;
			for (const poller of pollersRef.current.values()) {
				clearInterval(poller);
			}
			pollersRef.current.clear();
		};
	}, [refresh, startPolling]);

	const loadUsage = useCallback(
		async (
			provider: SubscriptionProvider,
			account: string,
			force = false,
		): Promise<void> => {
			const key = `${provider}:${account}`;
			if (rpc === undefined || usageInflightRef.current.has(key)) {
				return;
			}
			usageInflightRef.current.add(key);
			setUsageLoading((prev) => ({ ...prev, [key]: true }));
			try {
				const usage = await callSubscriptionsAuth<ProviderUsage>(rpc, "usage", {
					provider,
					account,
					...(force ? { force: true } : {}),
				});
				if (!mountedRef.current) {
					return;
				}
				setUsages((prev) => ({ ...prev, [key]: usage }));
				setUsageErrors((prev) => {
					const next = { ...prev };
					delete next[key];
					return next;
				});
			} catch (error) {
				if (mountedRef.current) {
					setUsageErrors((prev) => ({ ...prev, [key]: messageOf(error) }));
				}
			} finally {
				usageInflightRef.current.delete(key);
				if (mountedRef.current) {
					setUsageLoading((prev) => ({ ...prev, [key]: false }));
				}
			}
		},
		[rpc],
	);

	// Synchronize existing telemetry without polling providers or invoking routing.
	useEffect(() => {
		if (!rpc) {
			return;
		}
		const sync = (key: string, usage: ProviderUsage) => {
			const live = PROVIDERS.some(({ id }) =>
				statuses[id]?.accounts.some(
					(account) => `${id}:${account.key}` === key,
				),
			);
			if (!live) {
				return;
			}
			setUsages((previous) => ({ ...previous, [key]: usage }));
			if (!usage.refreshFailed) {
				setUsageErrors((previous) => {
					const next = { ...previous };
					delete next[key];
					return next;
				});
			}
		};
		const focus = () => {
			for (const { id } of PROVIDERS) {
				for (const account of statuses[id]?.accounts ?? []) {
					const key = `${id}:${account.key}`;
					const usage = readUsageCache(rpc, key);
					if (usage) {
						sync(key, usage);
					}
				}
			}
		};
		const unsubscribe = subscribeUsage(rpc, sync);
		focus();
		window.addEventListener("focus", focus);
		return () => {
			unsubscribe();
			window.removeEventListener("focus", focus);
		};
	}, [rpc, statuses]);

	async function prepareReset(account: string): Promise<void> {
		if (!rpc || resetInflight.current) {
			return;
		}
		resetInflight.current = true;
		setResetBusy(true);
		setResetAccount(account);
		setResetConfirmation(undefined);
		setResetMessage("");
		try {
			const result = await callSubscriptionsAuth<
				Omit<NonNullable<typeof resetConfirmation>, "account">
			>(rpc, "prepareReset", { account });
			setResetAcknowledged(false);
			setResetConfirmation({ ...result, account });
		} catch (error) {
			setResetMessage(messageOf(error));
		} finally {
			resetInflight.current = false;
			setResetBusy(false);
		}
	}

	async function consumeReset(): Promise<void> {
		if (
			!rpc ||
			!resetConfirmation ||
			!resetAcknowledged ||
			resetInflight.current
		) {
			return;
		}
		const { account, ticket } = resetConfirmation;
		resetInflight.current = true;
		setResetBusy(true);
		setResetConfirmation(undefined);
		try {
			await callSubscriptionsAuth(rpc, "consumeReset", { account, ticket });
			setResetMessage(t("resetUseSuccess"));
		} catch (error) {
			setResetMessage(messageOf(error));
		} finally {
			await loadUsage("codex", account, true);
			resetInflight.current = false;
			setResetBusy(false);
		}
	}

	// Fetch usage once an account is logged in; drop the snapshots of accounts
	// that vanished so a re-login refetches. A failed lookup does not auto-retry
	// — the per-account Refresh button is the retry path.
	useEffect(() => {
		const live = new Set<string>();
		for (const { id } of PROVIDERS) {
			if (isProviderDisabled(statuses[id])) {
				continue;
			}
			for (const account of statuses[id]?.accounts ?? []) {
				const key = `${id}:${account.key}`;
				live.add(key);
				if (usages[key] === undefined && usageErrors[key] === undefined) {
					void loadUsage(id, account.key);
				}
			}
		}
		setUsages((prev) => dropStale(prev, live));
		setUsageErrors((prev) => dropStale(prev, live));
	}, [statuses, usages, usageErrors, loadUsage]);

	const toggleProviderEnabled = useCallback(
		async (provider: SubscriptionProvider, enabled: boolean): Promise<void> => {
			if (rpc === undefined || antigravityToggleBusy) {
				return;
			}
			setAntigravityToggleBusy(true);
			setProviderError(provider, undefined);
			try {
				await callSubscriptionsAuth<{ ok: true }>(rpc, "setProviderEnabled", {
					provider,
					enabled,
				});
				if (mountedRef.current) {
					setAntigravityConfirmOpen(false);
				}
				await refresh();
			} catch (error) {
				setProviderError(provider, messageOf(error));
			} finally {
				if (mountedRef.current) {
					setAntigravityToggleBusy(false);
				}
			}
		},
		[rpc, antigravityToggleBusy, setProviderError, refresh],
	);

	const login = useCallback(
		async (
			provider: SubscriptionProvider,
			method?: "oauth" | "keychain",
		): Promise<void> => {
			if (rpc === undefined) {
				return;
			}
			setProviderError(provider, undefined);
			try {
				const response = await callSubscriptionsAuth<LoginResponse>(
					rpc,
					"login",
					{
						provider,
						...(method === undefined ? {} : { method }),
					},
				);
				if (
					typeof response.authorizeUrl === "string" &&
					response.authorizeUrl === ""
				) {
					// Instant login (e.g. imported from Claude Code credentials)
					await refresh();
					return;
				}
				if (typeof response.authorizeUrl !== "string") {
					throw new SubscriptionsAuthError(t("loginMissingUrl"));
				}
				if (!mountedRef.current) {
					return;
				}
				setStatuses((prev) => markProviderBusy(prev, provider));
				const deviceCode = deviceCodeOf(response);
				if (deviceCode === undefined) {
					window.open(response.authorizeUrl, "_blank", "noopener");
				} else {
					// Device flow: show the code card instead of opening the page blind —
					// the user copies the code first, then opens the verification page.
					setDeviceCodes((prev) => ({ ...prev, [provider]: deviceCode }));
				}
				startPolling(provider);
			} catch (error) {
				setProviderError(provider, messageOf(error));
			}
		},
		[rpc, t, setProviderError, startPolling, refresh],
	);

	const cancel = useCallback(
		async (provider: SubscriptionProvider): Promise<void> => {
			if (rpc === undefined) {
				return;
			}
			stopPolling(provider);
			try {
				await callSubscriptionsAuth<{ ok: true }>(rpc, "cancel", { provider });
			} catch (error) {
				setProviderError(provider, messageOf(error));
			}
			await refresh();
		},
		[rpc, stopPolling, setProviderError, refresh],
	);

	const submitManual = useCallback(
		async (provider: SubscriptionProvider): Promise<void> => {
			if (rpc === undefined) {
				return;
			}
			const input = manualDrafts[provider].trim();
			if (input === "") {
				return;
			}
			setProviderError(provider, undefined);
			try {
				await callSubscriptionsAuth<{ ok: true }>(rpc, "manual", {
					provider,
					input,
				});
				if (mountedRef.current) {
					setManualDrafts((prev) => ({ ...prev, [provider]: "" }));
				}
			} catch (error) {
				setProviderError(provider, messageOf(error));
			}
			await refresh();
		},
		[rpc, manualDrafts, setProviderError, refresh],
	);

	const logout = useCallback(
		async (
			provider: SubscriptionProvider,
			account: string,
			display: string,
			name: string,
		): Promise<void> => {
			if (rpc === undefined) {
				return;
			}
			if (
				!window.confirm(
					t("logoutAccountConfirm", { provider: name, account: display }),
				)
			) {
				return;
			}
			setProviderError(provider, undefined);
			try {
				await callSubscriptionsAuth<{ ok: true }>(rpc, "logout", {
					provider,
					account,
				});
			} catch (error) {
				setProviderError(provider, messageOf(error));
			}
			await refresh();
		},
		[rpc, t, setProviderError, refresh],
	);

	const setDefault = useCallback(
		async (provider: SubscriptionProvider, account: string): Promise<void> => {
			if (rpc === undefined) {
				return;
			}
			setProviderError(provider, undefined);
			try {
				await callSubscriptionsAuth<{ ok: true }>(rpc, "setDefault", {
					provider,
					account,
				});
			} catch (error) {
				setProviderError(provider, messageOf(error));
			}
			await refresh();
		},
		[rpc, setProviderError, refresh],
	);

	const copyDeviceCode = useCallback(
		(provider: SubscriptionProvider, userCode: string): void => {
			void navigator.clipboard
				?.writeText(userCode)
				.then(() => {
					if (!mountedRef.current) {
						return;
					}
					setCopiedCode(provider);
					setTimeout(() => {
						if (mountedRef.current) {
							setCopiedCode((current) =>
								current === provider ? undefined : current,
							);
						}
					}, 1500);
				})
				.catch(() => undefined);
		},
		[],
	);

	if (rpc === undefined) {
		return <p style={styles.intro}>{t("unavailable")}</p>;
	}

	const providerPanels = sortedProviders.map(({ id, name }) => {
		const status = statuses[id];
		const providerDisabled = isProviderDisabled(status);
		const busy = !providerDisabled && status?.busy === true;
		const deviceCode = deviceCodes[id];
		const accounts = status?.accounts ?? [];
		return (
			<div
				key={id}
				role="tabpanel"
				data-subscription-provider={id}
				id={`${tabIdPrefix}-panel-${id}`}
				aria-labelledby={`${tabIdPrefix}-tab-${id}`}
				hidden={activeProvider !== id}
			>
				<div className="dsh-subscription-settings-card" style={styles.card}>
					<div className="dsh-subscription-provider-header">
						<div className="dsh-subscription-provider-identity">
							<div style={{ ...styles.cardHeader, flexWrap: "wrap" }}>
								<span style={{ ...styles.dot, background: dotColor(status) }} />
								<span style={styles.name}>{status?.displayName || name}</span>
								{status?.displayName && (
									<small style={styles.statusLine}>{name}</small>
								)}
								<ClientVersionTag clientVersion={status?.clientVersion} t={t} />
							</div>
							<p style={styles.statusLine}>{statusText(t, status)}</p>
						</div>
						<ProviderActions
							id={id}
							providerDisabled={providerDisabled}
							busy={busy}
							accountCount={accounts.length}
							toggleBusy={antigravityToggleBusy}
							t={t}
							onEnable={() => {
								setAntigravityAcknowledged(false);
								setAntigravityConfirmOpen(true);
							}}
							onLogin={(method) => {
								void login(id, method);
							}}
							onManage={() => setManagedProvider({ id, name })}
							onDisable={() => {
								void toggleProviderEnabled("antigravity", false);
							}}
							onCancel={() => {
								void cancel(id);
							}}
						/>
					</div>
					{id === "antigravity" && <AntigravityRiskNotice t={t} />}
					{!providerDisabled &&
						status?.detail !== undefined &&
						status.detail !== "" && (
							<p style={styles.statusLine}>{status.detail}</p>
						)}
					{errors[id] !== undefined && (
						<p style={styles.errorLine}>{errors[id]}</p>
					)}
					{providerDisabled && (
						<SavedAccounts
							accounts={accounts}
							t={t}
							onLogout={(account, display) => {
								void logout(id, account, display, name);
							}}
						/>
					)}
					{!providerDisabled &&
						accounts.map((account) => {
							const usageKey = `${id}:${account.key}`;
							return (
								<AccountRow
									key={account.key}
									providerId={id}
									account={account}
									visibleModels={status?.visibleModels}
									usage={usages[usageKey]}
									usageError={usageErrors[usageKey]}
									usageLoading={usageLoading[usageKey] === true}
									quotaMode={quotaMode}
									quotaNow={quotaNow}
									resetBusy={resetBusy}
									resetAccount={resetAccount}
									resetMessage={resetMessage}
									t={t}
									onSetDefault={() => {
										void setDefault(id, account.key);
									}}
									onLogout={(display) => {
										void logout(id, account.key, display, name);
									}}
									onRefreshUsage={() => {
										void loadUsage(id, account.key, true);
									}}
									onPrepareReset={() => {
										void prepareReset(account.key);
									}}
								/>
							);
						})}
					{busy && deviceCode !== undefined && (
						<DeviceCodeCard
							deviceCode={deviceCode}
							copied={copiedCode === id}
							t={t}
							onCopy={() => {
								copyDeviceCode(id, deviceCode.userCode);
							}}
						/>
					)}
					{busy && deviceCode === undefined && (
						<ManualLogin
							value={manualDrafts[id]}
							t={t}
							onChange={(value) =>
								setManualDrafts((prev) => ({ ...prev, [id]: value }))
							}
							onSubmit={() => {
								void submitManual(id);
							}}
						/>
					)}
				</div>
			</div>
		);
	});

	const proxyCardNode = (
		<div
			className={embedded ? "dsh-subscription-settings-card" : undefined}
			style={
				embedded
					? { ...styles.card, padding: "14px 16px", gap: 8 }
					: styles.proxyCard
			}
		>
			<div style={styles.cardHeader}>
				<span
					style={{
						...styles.dot,
						background:
							proxy?.enabled === true
								? "var(--dsw-alias-state-success-primary)"
								: "var(--dsw-alias-label-dimmed)",
					}}
				/>
				<span style={styles.name}>{t("proxyTitle")}</span>
				<button
					type="button"
					style={{ marginLeft: "auto", flexShrink: 0 }}
					onClick={openProxyDialog}
				>
					{t("proxyConfigure")}
				</button>
			</div>
			<p style={styles.statusLine}>
				{proxyStatusText(t, proxy, proxyLoadError)}
			</p>
		</div>
	);

	const providerTabsNode = (
		<SubscriptionTabs
			prefix={tabIdPrefix}
			label={t("providerTabs")}
			active={activeProvider}
			scrollLeftLabel={t("scrollProvidersLeft")}
			scrollRightLabel={t("scrollProvidersRight")}
			onSelect={setSelectedProvider}
			tabRefs={tabRefs}
			tabs={sortedProviders.map(({ id, name }) => {
				const status = statuses[id];
				const displayName = status?.displayName || name;
				return {
					key: id,
					id,
					label: displayName,
					provider: id,
					ariaLabel: `${displayName} — ${statusText(t, status)}`,
					content: (
						<>
							<span
								aria-hidden="true"
								style={{ ...styles.dot, background: dotColor(status) }}
							/>
							{displayName}
						</>
					),
				};
			})}
		/>
	);

	return (
		<div
			className={
				embedded
					? "dsh-subscriptions-settings dsh-subscriptions-settings-embedded"
					: "dsh-subscriptions-settings"
			}
			style={
				embedded
					? { ...styles.section, maxWidth: "none", width: "100%" }
					: styles.section
			}
		>
			<style>{providerSettingsCss}</style>
			<p style={styles.intro}>{t("intro")}</p>
			{!hideUsageHint && (
				<p style={styles.statusLine}>{t("usageSettingsHint")}</p>
			)}
			{embedded ? (
				<>
					<div className="dsh-subscription-provider-area">
						{providerTabsNode}
					</div>
					<div className="dsh-subscriptions-embedded-grid">
						<div className="dsh-subscriptions-embedded-main">
							{providerPanels}
						</div>
						<aside className="dsh-subscriptions-embedded-aside">
							<UsageBadgeDisplaySetting
								t={t}
								onOpenUsageDashboard={openDashboard}
							/>
							{proxyCardNode}
						</aside>
					</div>
				</>
			) : (
				<>
					<div className="dsh-subscription-provider-area">
						{providerTabsNode}
						{providerPanels}
					</div>
					<div style={styles.separator} />
					<UsageBadgeDisplaySetting
						t={t}
						onOpenUsageDashboard={openDashboard}
					/>
					{proxyCardNode}
				</>
			)}
			{managedProvider && (
				<ProviderAccountManager
					provider={managedProvider.id}
					name={managedProvider.name}
					rpc={rpc}
					t={t}
					accountsVersion={JSON.stringify(
						(statuses[managedProvider.id]?.accounts ?? [])
							.map((account) => account.key)
							.sort(),
					)}
					onClose={() => {
						setManagedProvider(undefined);
						void refresh();
					}}
				/>
			)}
			<style>
				{
					".subscriptions-reset-dialog::backdrop { background: var(--dsw-alias-bg-mask-1, #0006); backdrop-filter: var(--dsw-mask-blur, none); }"
				}
			</style>
			<ResetConfirmDialog
				dialogRef={resetDialogRef}
				confirmation={resetConfirmation}
				accountLabel={
					statuses.codex?.accounts.find(
						(a) => a.key === resetConfirmation?.account,
					)?.account
				}
				acknowledged={resetAcknowledged}
				busy={resetBusy}
				t={t}
				onAcknowledge={setResetAcknowledged}
				onDismiss={() => setResetConfirmation(undefined)}
				onConfirm={() => {
					void consumeReset();
				}}
			/>
			<AntigravityEnableDialog
				dialogRef={antigravityDialogRef}
				open={antigravityConfirmOpen}
				acknowledged={antigravityAcknowledged}
				busy={antigravityToggleBusy}
				t={t}
				onAcknowledge={setAntigravityAcknowledged}
				onDismiss={() => setAntigravityConfirmOpen(false)}
				onConfirm={() => {
					void toggleProviderEnabled("antigravity", true);
				}}
			/>
			{proxySettings.proxyOpen && (
				<ProxyDialog settings={proxySettings} t={t} />
			)}
		</div>
	);
}
