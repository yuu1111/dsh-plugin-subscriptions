import type {
	AccountPreferences,
	PromptCacheTtlSetting,
	ProviderPreferences,
} from "../../settings/provider-settings.js";
import type { SubscriptionProvider } from "../types.js";
import type { AccountCatalogRow } from "./account-preferences.js";

/**
 * アカウント管理ダイアログが読み込むプロバイダー設定のカタログ
 */
export interface AccountManagerCatalog {
	settings: ProviderPreferences;
	accounts: AccountCatalogRow[];
	// Claude only: what "follow config" currently resolves to.
	promptCacheTtlDefault?: PromptCacheTtlSetting;
}

/**
 * 保存時に設定へ反映する入力欄の下書きと変更フラグ
 */
export interface SettingsDrafts {
	nameDirty: boolean;
	displayName: string;
	cacheTtlDirty: boolean;
	cacheTtl: PromptCacheTtlSetting | "";
	contextDirty: boolean;
	contextWindow: string;
	reserveDirty: boolean;
	outputReserve: string;
}

/**
 * 予算入力を数値へ変換する 空は上書きなしで、指数・小数・符号・安全でない整数は拒否する
 *
 * @param value - 入力文字列
 * @returns 正の安全な整数(不正または空なら undefined)
 */
export function parseBudget(value: string): number | undefined {
	if (!/^[0-9]+$/.test(value)) {
		return undefined;
	}
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * 選択中だったアカウントのタブまたはパネルにフォーカスがあるかを調べる
 *
 * @param previous - 選択中だったアカウントのキー
 * @param tabs - アカウントのキーごとのタブ要素
 * @returns フォーカスがそのアカウントの中にあれば true
 */
export function focusInAccount(
	previous: string,
	tabs: Record<string, HTMLButtonElement>,
): boolean {
	const focus = document.activeElement;
	const oldTab = tabs[previous];
	const oldPanel = oldTab?.getAttribute("aria-controls");
	return (
		focus === oldTab ||
		!!(oldPanel && document.getElementById(oldPanel)?.contains(focus))
	);
}

/**
 * 表示中のアカウントを決める 選択が無効なら先頭のアカウントにする
 *
 * @param catalog - 読み込み済みのカタログ
 * @param selected - 選択中のアカウントのキー
 * @returns 表示するアカウントのキー
 */
export function resolveActiveAccount(
	catalog: AccountManagerCatalog | undefined,
	selected: string | undefined,
): string | undefined {
	return catalog?.accounts.some((account) => account.key === selected)
		? selected
		: catalog?.accounts[0]?.key;
}

/**
 * アカウントの識別子を DOM の id に使える文字列へ変える
 *
 * @param key - アカウントのキー
 * @returns UTF-16 単位を十六進にした文字列(空なら "empty")
 */
export function accountId(key: string): string {
	// Encode UTF-16 units rather than using raw account identifiers in DOM ids.
	return (
		Array.from({ length: key.length }, (_, index) =>
			key.charCodeAt(index).toString(16).padStart(4, "0"),
		).join("") || "empty"
	);
}

/**
 * 未保存の変更があるかを調べる
 *
 * @param changes - アカウントごとの未保存の変更
 * @param dirtyFlags - 各入力欄の変更フラグ
 * @returns 保存すべき変更があれば true
 */
export function hasPendingChanges(
	changes: Record<string, AccountPreferences>,
	dirtyFlags: boolean[],
): boolean {
	return Object.keys(changes).length > 0 || dirtyFlags.some(Boolean);
}

/**
 * Codex の予算入力が不正で保存を止めるべきかを調べる
 *
 * @param provider - 対象のプロバイダー
 * @param contextInvalid - コンテキスト長の入力が不正か
 * @param reserveInvalid - 出力予約の入力が不正か
 * @returns 保存を止めるなら true
 */
export function budgetBlocksSave(
	provider: SubscriptionProvider,
	contextInvalid: boolean,
	reserveInvalid: boolean,
): boolean {
	return provider === "codex" && (contextInvalid || reserveInvalid);
}

/**
 * タブに表示するアカウントの一覧を作る
 *
 * @param catalog - 読み込み済みのカタログ
 * @param changes - アカウントごとの未保存の変更
 * @returns タブの定義
 */
export function accountTabs(
	catalog: AccountManagerCatalog,
	changes: Record<string, AccountPreferences>,
) {
	return catalog.accounts.map((account) => {
		const alias = (
			changes[account.key] ?? catalog.settings.accounts?.[account.key]
		)?.alias?.trim();
		return {
			key: account.key,
			id: accountId(account.key),
			label: alias || account.label,
			ariaLabel: alias ? `${alias} — ${account.label}` : account.label,
		};
	});
}

/**
 * 捕捉した値を表示用の文字列にする
 *
 * @param error - 捕捉した値
 * @returns エラーのメッセージ、またはその文字列表現
 */
export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
