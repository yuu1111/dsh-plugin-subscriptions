import { antigravitySelectionId } from "../../core/antigravity-model-id.js";
import type { ProviderId } from "../../core/provider-id.js";
import type {
	AccountPreferences,
	ProviderPreferences,
} from "../../settings/preferences-types.js";

/**
 * アカウントごとのモデルカタログ行
 */
export interface AccountCatalogRow {
	key: string;
	label: string;
	models: { id: string; name: string }[];
	unavailable?: boolean;
}

/**
 * 許可リストが未設定なら検出結果に従う
 *
 * 明示的に [] が指定されていれば、空のままにする
 *
 * @param account - アカウントの設定
 * @param models - 発見済みのモデル
 * @param provider - プロバイダー ID
 * @returns プール対象のモデル ID の集合
 */
export function accountPoolSelection(
	account: AccountPreferences,
	models: readonly { id: string }[],
	provider?: ProviderId,
): Set<string> {
	const selected = account.poolModels ?? models.map((model) => model.id);
	return new Set(
		provider === "antigravity"
			? selected.map((id) => antigravitySelectionId(id, models))
			: selected,
	);
}

/**
 * カタログの一時的な障害で失われないよう、現在取得できない保存済み ID も残す
 *
 * @param account - アカウントのカタログ行
 * @param preferences - アカウントの設定
 * @param provider - プロバイダー ID
 * @returns 表示するモデル行
 */
export function accountModelRows(
	account: AccountCatalogRow,
	preferences: AccountPreferences,
	provider?: ProviderId,
) {
	const known = new Set(account.models.map((model) => model.id));
	return [
		...account.models.map((model) => ({ ...model, unavailable: false })),
		...[...accountPoolSelection(preferences, account.models, provider)]
			.filter((id) => !known.has(id))
			.map((id) => ({ id, name: id, unavailable: true })),
	];
}

/**
 * 個別に管理するアカウントを除き、モデルエディターが設定を管理する
 *
 * @param draft - 編集中の設定
 * @param latest - 最新の保存済み設定
 * @returns accounts を最新に差し替えた設定
 */
export function mergeLatestAccounts(
	draft: ProviderPreferences,
	latest: ProviderPreferences,
): ProviderPreferences {
	const { accounts: _stale, ...settings } = draft;
	return {
		...settings,
		...(latest.accounts === undefined ? {} : { accounts: latest.accounts }),
	};
}

/**
 * 変更したアカウントの設定だけを最新の設定に上書きし、それ以外の設定はそのまま残す
 *
 * @param latest - 最新の保存済み設定
 * @param changes - 変更のあったアカウントの設定
 * @returns 変更を反映した設定
 */
export function mergeAccountChanges(
	latest: ProviderPreferences,
	changes: Record<string, AccountPreferences>,
): ProviderPreferences {
	return { ...latest, accounts: { ...latest.accounts, ...changes } };
}
