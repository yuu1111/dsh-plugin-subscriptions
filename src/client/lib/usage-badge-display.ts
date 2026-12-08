import { antigravityQuotaApplies } from "../../core/antigravity-model-id.js";
import { defined } from "../../core/defined.js";
import {
	quotaText,
	quotaUnavailableText,
} from "../components/common/quota-display.js";
import { en } from "../i18n/en.js";
import type { SubscriptionsKey } from "../i18n/locales.js";
import type { QuotaDisplayMode } from "../state/usage-badge-preferences.js";
import type {
	AccountStatus,
	ProviderStatus,
	SubscriptionProvider,
	UsageWindow,
} from "../types.js";
import type {
	AccountUsageDisplay,
	ModelSelection,
	ProviderUsageDisplay,
	Translate,
} from "./usage-badge-types.js";

/**
 * The account the collapsed pill reads: the default one, else the first listed.
 *
 * @param d - プロバイダーの使用状況表示
 * @returns ピルに表示するアカウント
 */
export function pillAccountOf(d: ProviderUsageDisplay): AccountUsageDisplay {
	return (
		d.accounts.find((a) => a.isDefault) ??
		defined(d.accounts[0], "d.accounts[0] is missing")
	);
}

/**
 * Connected accounts eligible for composer badge polling (skips disabled providers).
 *
 * @param providers - プロバイダーごとの接続状態
 * @returns ポーリング対象のプロバイダーとアカウントの組
 */
export function enabledBadgeRoster(
	providers: Partial<Record<SubscriptionProvider, ProviderStatus>>,
): { provider: SubscriptionProvider; account: AccountStatus }[] {
	const roster: { provider: SubscriptionProvider; account: AccountStatus }[] =
		[];
	for (const provider of Object.keys(providers) as SubscriptionProvider[]) {
		const status = providers[provider];
		if (status?.enabled === false) {
			continue;
		}
		for (const account of accountsOf(status)) {
			roster.push({ provider, account });
		}
	}
	return roster;
}

/**
 * プロバイダーごとの既定の表示名
 */
export const PROVIDER_NAMES: Record<SubscriptionProvider, string> = {
	codex: "Codex",
	claude: "Claude",
	grok: "Grok",
	copilot: "Copilot",
	antigravity: "Antigravity",
};

/**
 * Compact time-remaining label derived from the window's `resetsAt` timestamp:
 * "6d 18h" (days+hours), "1h 58m" (hours+minutes), or "42m" (minutes only).
 * Falls back to the scope/kind abbreviation when no reset time is known.
 *
 * @param w - 使用量ウィンドウ
 * @returns 表示用ラベル
 */
export function windowLabel(w: UsageWindow): string {
	if (w.resetsAt === undefined) {
		if (w.scope !== undefined && w.scope !== "") {
			return w.scope;
		}
		switch (w.kind) {
			case "session":
				return "5h";
			case "weekly":
				return "Wk";
			default:
				return "W";
		}
	}
	const ms = Math.max(0, w.resetsAt - Date.now());
	const minutes = Math.floor(ms / 60_000);
	const hours = Math.floor(minutes / 60);
	const days = Math.floor(hours / 24);
	if (days > 0) {
		return `${days}d ${hours % 24}h`;
	}
	if (hours > 0) {
		return `${hours}h ${minutes % 60}m`;
	}
	return `${Math.max(1, minutes)}m`;
}

/**
 * Keep model quotas separate: matching percentages do not imply a shared pool.
 *
 * @param windows - 使用量ウィンドウの一覧
 * @param model - 現在のモデル
 * @param provider - 現在のプロバイダー
 * @returns 並べ替え後のウィンドウ一覧
 */
export function prioritizeWindows(
	windows: readonly UsageWindow[],
	model?: string,
	provider?: SubscriptionProvider,
): UsageWindow[] {
	return model === undefined
		? [...windows]
		: [
				...windows.filter((w) =>
					provider === "antigravity"
						? antigravityQuotaApplies(w.scope, model)
						: w.scope === model,
				),
				...windows.filter((w) =>
					provider === "antigravity"
						? !antigravityQuotaApplies(w.scope, model)
						: w.scope !== model,
				),
			];
}

/**
 * Small previews keep a live model catalog from taking over the dialog.
 */
export const WINDOW_PREVIEW_LIMIT = 4;

/**
 * 現在のモデルを優先し、表示数を制限したウィンドウ一覧を返す
 *
 * @param windows - 使用量ウィンドウの一覧
 * @param model - 現在のモデル
 * @param provider - 現在のプロバイダー
 * @returns プレビュー用のウィンドウ一覧
 */
export function previewWindows(
	windows: readonly UsageWindow[],
	model?: string,
	provider?: SubscriptionProvider,
) {
	const ordered = prioritizeWindows(windows, model, provider);
	// Antigravity has many model-specific quotas: preview only the current model.
	const limit =
		provider === "antigravity"
			? Math.min(
					2,
					model === undefined
						? 0
						: windows.filter((w) => antigravityQuotaApplies(w.scope, model))
								.length,
				)
			: WINDOW_PREVIEW_LIMIT;
	return { shown: ordered.slice(0, limit), hidden: ordered.slice(limit) };
}

/**
 * ウィンドウ種別の並び順を返す
 *
 * @param kind - ウィンドウの種別
 * @returns 小さいほど先に並べる順位
 */
function windowRank(kind: UsageWindow["kind"]): number {
	if (kind === "session") {
		return 0;
	}
	return kind === "weekly" ? 1 : 2;
}

/**
 * Order the pill's percentages by how soon they bind: the rolling session
 * window first, then the weekly window, then anything else. Catalog order holds
 * within a rank.
 */
function compactWindows(windows: readonly UsageWindow[]): UsageWindow[] {
	return [...windows].sort((a, b) => windowRank(a.kind) - windowRank(b.kind));
}

/** At most two percentages, session window first; the rest of the readout lives in the dialog. */
function compactPercentages(
	windows: readonly UsageWindow[],
	t: Translate,
	mode: QuotaDisplayMode,
): string {
	return compactWindows(windows)
		.slice(0, 2)
		.map((w) => quotaText(w.usedPercent, mode, t))
		.join(" / ");
}

/**
 * Bounded readout; Antigravity quotas belong to individual models, not the
 * account. The composer stats row is narrow, so the pill carries only the
 * provider name and at most two percentages ("Gemini · 13% used / 15% used"):
 * the default/listed source, the window labels, the freshness note and the
 * remaining windows are all one click away in the dialog.
 *
 * @param d - プロバイダーの使用状況表示
 * @param model - 現在のモデル
 * @param t - 翻訳関数
 * @param mode - 使用済みか残量かの表示モード
 * @returns ピルに表示する 1 区間の文字列
 */
export function compactSegment(
	d: ProviderUsageDisplay,
	model?: string,
	t: Translate = fallbackTranslate,
	mode: QuotaDisplayMode = "used",
): string {
	if (d.accounts.length > 1) {
		return `${d.name} · ${t("quotaSignedIn", { count: d.accounts.length })}`;
	}
	const account = pillAccountOf(d);
	if (!account) {
		return `${d.name} · ${t("quotaUnknown")}`;
	}
	const windows = account.windows;
	if (windows.length === 0) {
		return `${d.name} · ${quotaUnavailableText(account.usage, account.loadFailed === true, t) ?? t("usageNoVisibleModels")}`;
	}
	if (d.provider === "antigravity") {
		const matching =
			model === undefined
				? []
				: windows.filter((w) => antigravityQuotaApplies(w.scope, model));
		if (matching.length === 0) {
			return `${d.name} · ${t(
				model === undefined
					? "usageBadgeModelCount"
					: "usageBadgeModelUnavailable",
				{
					count: new Set(windows.map((w) => w.scope).filter(Boolean)).size,
				},
			)}`;
		}
		return `${d.name} · ${compactPercentages(matching, t, mode)}`;
	}
	return `${d.name} · ${compactPercentages(windows, t, mode)}`;
}

/**
 * Remember the most recent subscription in this view, including its model
 * scope, and drop it as soon as the session settles on a provider that is not
 * a subscription: a pill naming a provider the session stopped using is noise,
 * not history. An unknown current model (the shell may not report one yet)
 * keeps the last known selection so the pill does not flicker between polls.
 *
 * @param previous - 直前に保持していた選択
 * @param current - 今回読み取った選択
 * @returns 保持するサブスクリプション選択
 */
export function retainSubscriptionSelection(
	previous: ModelSelection | undefined,
	current: ModelSelection | undefined,
): ModelSelection | undefined {
	if (current === undefined) {
		return previous;
	}
	return Object.hasOwn(PROVIDER_NAMES, current.provider) ? current : undefined;
}

/**
 * At most one provider; no known selection or no usage means no badge.
 *
 * @param displays - プロバイダーごとの使用状況表示
 * @param current - 現在のプロバイダー
 * @returns 折りたたみ時に表示する 0 件または 1 件の一覧
 */
export function collapsedDisplays(
	displays: readonly ProviderUsageDisplay[],
	current: string | undefined,
): readonly ProviderUsageDisplay[] {
	const match = displays.find((d) => d.provider === current);
	return match === undefined ? [] : [match];
}

/**
 * Order for the expanded dialog: the current provider first, the rest in poll order.
 *
 * @param displays - プロバイダーごとの使用状況表示
 * @param current - 現在のプロバイダー
 * @returns 展開時の表示順に並べた一覧
 */
export function expandedDisplays(
	displays: readonly ProviderUsageDisplay[],
	current: string | undefined,
): readonly ProviderUsageDisplay[] {
	const match = displays.find((d) => d.provider === current);
	return match === undefined
		? displays
		: [match, ...displays.filter((d) => d !== match)];
}

/**
 * A provider's logged-in accounts, configured default first. Do not invent a
 * default flag when the server does not report one.
 */
function accountsOf(status: ProviderStatus | undefined): AccountStatus[] {
	if (status === undefined || status.accounts.length === 0) {
		return [];
	}
	return [...status.accounts].sort(
		(a, b) => Number(b.isDefault) - Number(a.isDefault),
	);
}

/**
 * 翻訳関数が渡されないときに英語辞書で文言を返す
 *
 * @param key - 翻訳キー
 * @param params - 文言に差し込む値
 * @returns 英語辞書から組み立てた文言
 */
export function fallbackTranslate(
	key: SubscriptionsKey,
	params?: Record<string, unknown>,
): string {
	return en[key].replace(/\{(\w+)\}/g, (_, name: string) => {
		const value = params?.[name];
		return typeof value === "string" ||
			typeof value === "number" ||
			typeof value === "boolean"
			? String(value)
			: "";
	});
}
