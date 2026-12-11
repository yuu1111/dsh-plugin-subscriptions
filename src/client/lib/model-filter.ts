import type { SubagentSpeedTier } from "../../settings/preferences-types.js";
import type { AccountCatalogRow } from "./account-preferences.js";

/**
 * 現在の絞り込み状態に応じてモデルエディターに表示する内容
 */
export type ModelListState = "provider-empty" | "filter-empty" | "rows";

/**
 * モデル一覧が空の場合の種別を判定する
 *
 * `provider-empty` は、プロバイダーに表示する行が 1 件もない状態を表す
 * その場合は何を入力しても一致しないため、絞り込み欄の横に `No model matches “”.` と
 * 出しても状況の説明にはならず、入力欄が壊れているように見える（issue #147）
 *
 * `filter-empty` は、表示対象の行はあるものの、絞り込むと 1 件も残らない状態を表す
 * この場合は従来どおりの案内を表示する
 *
 * @param total - 表示対象の行の総数
 * @param matched - フィルターに一致した行数
 * @returns 空状態の種別
 */
export function modelListState(total: number, matched: number): ModelListState {
	if (total === 0) {
		return "provider-empty";
	}
	return matched === 0 ? "filter-empty" : "rows";
}

/**
 * モデルを 1 件も検出できなくても、エディターが表示できる行の ID
 * 保存済みの表示対象、表示名、サブエージェント速度も行数に含める
 * 含めなければ、カタログの一時的な障害でそれらを編集する行まで非表示になる
 *
 * @param visibleModels - 保存済みの表示モデル
 * @param displayNames - 保存済みの表示名
 * @param subagentSpeeds - 保存済みのサブエージェント速度
 * @returns 重複を除いたモデル ID
 */
export function savedModelIds(
	visibleModels: readonly string[] | undefined,
	displayNames: Readonly<Record<string, string>> | undefined,
	subagentSpeeds?: Readonly<Record<string, SubagentSpeedTier>>,
): string[] {
	return [
		...new Set([
			...(visibleModels ?? []),
			...Object.keys(displayNames ?? {}),
			...Object.keys(subagentSpeeds ?? {}),
		]),
	];
}

/**
 * 操作できないモデル設定欄の代わりにエディターに表示する案内の種別
 */
export type ModelEditorNotice = "noAccount" | "discoveryFailed" | "noModels";

/**
 * プロバイダーにモデルがない理由を、ホストから届く既存のデータから判定する
 *
 * `total === 0` だけでは理由を区別できない
 *
 * 推測を誤ると、ログイン済みのユーザーに
 * ログインを求めるという issue #147 の不具合が再発する
 *
 * カタログ応答には接続済みの
 * アカウントごとに 1 行あり、検出に失敗またはタイムアウトした行には
 * `unavailable: true` が付く（src/index.ts）
 *
 *  · アカウントが一つもない → `noAccount`
 *  · アカウントはあるがすべて検出に失敗 → `discoveryFailed`（ログインではなく再試行）
 *  · 接続済みアカウントから応答があった（カタログが空の場合も含む）→ `noModels`
 *
 * @param accounts - アカウントごとのカタログ状態
 * @returns 表示する通知の種別
 */
export function modelEditorNotice(
	accounts: readonly AccountCatalogRow[],
): ModelEditorNotice {
	if (accounts.length === 0) {
		return "noAccount";
	}
	return accounts.every((account) => account.unavailable === true)
		? "discoveryFailed"
		: "noModels";
}

/**
 * モデル行を表示するか、状況に応じた案内を 1 件表示するかを決めるために、コンポーネントが必要とする入力
 */
export interface ModelEditorState {
	listState: ModelListState;
	// Locale key for the empty state; only rendered when `listState` is provider-empty.
	noticeKey: (typeof NOTICE_KEYS)[ModelEditorNotice];
}

/**
 * 空になった理由を正しく伝える 3 種類の案内の翻訳キー
 */
export const NOTICE_KEYS = {
	noAccount: "modelDefaultsNoAccount",
	discoveryFailed: "modelDefaultsDiscoveryFailed",
	noModels: "modelDefaultsNoModels",
} as const;

/**
 * エディターで空状態を判定する処理を一か所にまとめ、テストできるようにする
 * 検出済みのモデルとユーザーが保存した ID から行数を数え、絞り込みですべて除外されたかを判定する
 * 行がない場合は表示する案内を決める
 *
 * @param input - 行数・絞り込み結果・アカウント状態
 * @returns 空状態の種別と通知キー
 */
export function modelEditorState(input: {
	discovered: number;
	saved: number;
	matched: number;
	accounts: readonly AccountCatalogRow[];
}): ModelEditorState {
	return {
		listState: modelListState(input.discovered + input.saved, input.matched),
		noticeKey: NOTICE_KEYS[modelEditorNotice(input.accounts)],
	};
}

/**
 * モデルエディター向けの短いウィンドウ表記: 500000 → `500K`、1000000 → `1M`
 *
 * @param tokens - コンテキストウィンドウのトークン数
 * @returns 表示用ラベル
 */
export function formatWindowLabel(tokens: number | undefined): string {
	if (tokens === undefined) {
		return "";
	}
	if (tokens >= 1_000_000 && tokens % 1_000_000 === 0) {
		return `${tokens / 1_000_000}M`;
	}
	if (tokens >= 1_000 && tokens % 1_000 === 0) {
		return `${tokens / 1_000}K`;
	}
	return String(tokens);
}

/**
 * モデルのカタログにあるウィンドウの選択肢
 *
 * 既定値は選択肢から除く
 *
 * @param model - 既定値と選択肢を持つモデル
 * @returns 既定値を除いた選択肢
 */
export function contextWindowTiers(model: {
	defaultContextWindow?: number;
	contextWindowOptions?: readonly number[];
}): number[] {
	// The advertised default is the "follow provider" choice, so listing it again
	// as an explicit tier would give the same budget two labels.
	return (model.contextWindowOptions ?? []).filter(
		(tier) => tier !== model.defaultContextWindow,
	);
}

/**
 * モデルのウィンドウ選択欄の表示状態
 *
 * `value` は `<select>` に表示する値で、プロバイダーの既定値に従う場合は `''`、
 * それ以外は保存済みの選択肢を指定する
 *
 * 保存済みの選択肢が提供されなくなった場合は
 * `unavailable` を設定する
 *
 * 設定を通知なく書き換える代わりに、保存済みの値を
 * 選択できない状態で表示し続けるためだ（issue #149）
 *
 * @param saved - 保存済みの値
 * @param model - 既定値と選択肢を持つモデル
 * @returns セレクトの表示状態
 */
export function contextWindowChoice(
	saved: string,
	model: {
		defaultContextWindow?: number;
		contextWindowOptions?: readonly number[];
	},
): { value: string; tiers: number[]; unavailable?: number } {
	const tiers = contextWindowTiers(model);
	const trimmed = saved.trim();
	const savedValue = trimmed === "" ? undefined : Number(trimmed);
	if (
		savedValue === undefined ||
		!Number.isSafeInteger(savedValue) ||
		savedValue <= 0
	) {
		return { value: "", tiers };
	}
	// A saved value equal to the advertised default is the same choice as
	// following the provider, so render it that way.
	if (savedValue === model.defaultContextWindow) {
		return { value: "", tiers };
	}
	if (tiers.includes(savedValue)) {
		return { value: String(savedValue), tiers };
	}
	return { value: String(savedValue), tiers, unavailable: savedValue };
}

/**
 * 1 回の保存で書き込む上書き値
 *
 * 公開されている既定値を明示的に選んでも、プロバイダーの既定値に従う場合と
 * 同じ扱いになる
 *
 * そのため、その値は固定の上書きとして保存せずに除外する
 * キーを残すと、表示上は "follow provider"（プロバイダーの既定値に従う）と見えても、後で既定値が
 * 引き上げられたときに古い固定値が残ってしまう（#213 の Codex レビュー）
 *
 * @param windows - モデルごとの上書き値
 * @param models - 既定値を持つモデル一覧
 * @returns 既定値と異なる上書きだけ
 */
export function pruneDefaultContextOverrides(
	windows: Readonly<Record<string, number>>,
	models: readonly { id: string; defaultContextWindow?: number }[],
): Record<string, number> {
	const defaults = new Map(
		models.map((model) => [model.id, model.defaultContextWindow]),
	);
	const kept: Record<string, number> = Object.create(null) as Record<
		string,
		number
	>;
	for (const [model, value] of Object.entries(windows)) {
		// An unknown model has no advertised default to compare against.
		if (defaults.get(model) === value) {
			continue;
		}
		kept[model] = value;
	}
	return kept;
}
