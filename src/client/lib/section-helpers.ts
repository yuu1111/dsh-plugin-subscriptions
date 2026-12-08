import type { SectionTranslate } from "../components/section/translate.js";
import type { SubscriptionsKey } from "../i18n/locales.js";
import { en } from "../i18n/locales.js";
import type {
	LoginResponse,
	ProviderStatus,
	ProxyConfigView,
	ProxyTestResult,
	SubscriptionProvider,
	UsageWindow,
} from "../types.js";
import { isProviderDisabled, PROVIDERS } from "./providers.js";

/**
 * Human text of an action failure, SubscriptionsAuthError or not.
 *
 * @param error - 捕捉した例外
 * @returns Error ならそのメッセージ、それ以外は文字列化した値
 */
export function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Copy a keyed map without the entries whose key is not in `live`.
 *
 * @typeParam T - マップの値の型
 * @param map - キーごとの値のマップ
 * @param live - 残すキーの集合
 * @returns 該当エントリがなければ元のマップ、あれば `live` にないキーを除いたコピー
 */
export function dropStale<T>(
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
 *
 * @param key - dictionary key.
 * @param params - `{name}` template params.
 * @returns the template with params substituted.
 */
export function fallbackTranslate(
	key: SubscriptionsKey,
	params?: Record<string, unknown>,
): string {
	let text: string = en[key];
	for (const [name, value] of Object.entries(params ?? {})) {
		text = text.replaceAll(`{${name}}`, String(value));
	}
	return text;
}

/**
 * Status dot color for one provider state.
 *
 * @param status - プロバイダーの最後に報告された状態(未取得なら undefined)
 * @returns 状態に対応する CSS カラー値
 */
export function dotColor(status: ProviderStatus | undefined): string {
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
 *
 * @param status - the provider's last reported state, possibly absent.
 * @returns true when the provider serves at least one account.
 */
export function hasAccount(status: ProviderStatus | undefined): boolean {
	return !isProviderDisabled(status) && (status?.accounts.length ?? 0) > 0;
}

/**
 * One-line status text for one provider state.
 *
 * @param t - section translate.
 * @param status - the provider's last reported state.
 * @returns the localized status line.
 */
export function statusText(
	t: SectionTranslate,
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

/**
 * 使用量ウィンドウに、kind・scope・resetsAt と出現回数からなる一意なキーを付ける
 *
 * @param items - 報告された使用量ウィンドウの一覧
 * @returns ウィンドウとそのキーの組の配列
 */
export function keyedUsageWindows(items: readonly UsageWindow[]) {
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
 *
 * @param t - section translate.
 * @param window - the reported window.
 * @returns e.g. "5-hour window" or "Weekly · Opus".
 */
export function usageWindowLabel(
	t: SectionTranslate,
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
 * One-line status text of the proxy config card.
 *
 * @param t - section translate.
 * @param proxy - プロキシ設定の表示用データ(未取得なら undefined)
 * @param loadError - 設定の読み込み失敗メッセージ(なければ undefined)
 * @returns 読み込み失敗・読み込み中・エラー・有効・未設定のいずれかに対応するローカライズ済みの文言
 */
export function proxyStatusText(
	t: SectionTranslate,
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

/**
 * Feedback-line color of the proxy dialog.
 *
 * @param tone - フィードバックの種別(success または error)
 * @returns 種別に対応する CSS カラー値
 */
export function messageColor(tone: "success" | "error"): string {
	return tone === "error"
		? "var(--dsw-alias-state-error-primary)"
		: "var(--dsw-alias-state-success-primary)";
}

/**
 * Reset-time suffix of one usage window, with the expired marker once the reset passed.
 *
 * @param t - section translate.
 * @param window - the reported window.
 * @param now - 現在のエポックミリ秒
 * @returns the text after the usage figure, or undefined when no reset time is known.
 */
export function usageResetText(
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
export function proxyTestText(
	t: SectionTranslate,
	result: ProxyTestResult,
): string {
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
export function proxyPasswordField(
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
 * @typeParam T - 保留中コードの値の型
 * @param codes - the pending codes by provider.
 * @param provider - the provider whose attempt settled.
 * @returns the codes without that provider.
 */
export function withoutDeviceCode<T>(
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
export function markProviderBusy(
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
export function deviceCodeOf(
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
export function captureProviderFocus(): {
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

/**
 * The handler that opens the usage dashboard and closes the Settings panel, when one applies.
 *
 * @param openUsageDashboard - the layout service's page selector, absent on hosts without it.
 * @param embedded - whether the section is already hosted inside the dashboard page.
 * @param close - closes the Settings panel.
 * @returns the click handler, or undefined when the dashboard cannot be opened from here.
 */
export function dashboardOpener(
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
export function restoreProviderFocus(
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
 * Providers whose login attempt has settled: they serve an account or are no longer busy.
 *
 * @param providers - the `status` endpoint's providers.
 * @returns the settled provider ids.
 */
export function settledProviders(
	providers: Record<SubscriptionProvider, ProviderStatus>,
): SubscriptionProvider[] {
	return PROVIDERS.map(({ id }) => id).filter(
		(id) => providers[id].accounts.length > 0 || !providers[id].busy,
	);
}
