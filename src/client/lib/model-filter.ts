import type { SubagentSpeedTier } from "../../settings/provider-settings.js";
import type { AccountCatalogRow } from "./account-preferences.js";

/**
 * What the model editor shows for the current filter state.
 */
export type ModelListState = "provider-empty" | "filter-empty" | "rows";

/**
 * Which empty state the model list is in.
 *
 * `provider-empty` means the provider shows NO rows at all — the filter box cannot match
 * anything in that state, and printing `No model matches “”.` next to it reads like a broken
 * control rather than like an explanation (issue #147).
 *
 * `filter-empty` keeps the existing message for a query that filtered everything out of a
 * provider that does have rows.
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
 * Row ids the editor can still show when discovery returned nothing: saved visibility,
 * display names and subagent speeds must count towards the total —
 * otherwise a temporary catalog failure would hide the rows that edit them.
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
 * Which notice the editor shows instead of the (inert) model controls.
 */
export type ModelEditorNotice = "noAccount" | "discoveryFailed" | "noModels";

/**
 * Why the provider has no models — read from the data the host already sends.
 *
 * `total === 0` alone cannot tell these apart, and guessing wrong re-creates the very
 * defect issue #147 is about: telling a user who IS logged in to go and log in. The
 * catalog payload carries one row per connected account with `unavailable: true` when that
 * account's discovery failed or timed out (src/index.ts).
 *
 *  · no account at all                       → `noAccount`;
 *  · accounts exist, every discovery failed  → `discoveryFailed` (retry, not log in);
 *  · a connected account answered (possibly with an empty catalog) → `noModels`.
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
 * Everything the component needs to decide between rows and one honest notice.
 */
export interface ModelEditorState {
	listState: ModelListState;
	// Locale key for the empty state; only rendered when `listState` is provider-empty.
	noticeKey: (typeof NOTICE_KEYS)[ModelEditorNotice];
}

/**
 * Locale keys for the three honest empty states.
 */
export const NOTICE_KEYS = {
	noAccount: "modelDefaultsNoAccount",
	discoveryFailed: "modelDefaultsDiscoveryFailed",
	noModels: "modelDefaultsNoModels",
} as const;

/**
 * The editor's whole empty-state decision, in one testable place: how many rows exist
 * (discovered + the user's saved ids), whether a query filtered them all out, and which
 * notice to show when there are none.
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
 * Compact window label for the model editor: 500000 → `500K`, 1000000 → `1M`.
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
 * The catalog tiers a window picker offers for one model, default tier excluded.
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
 * Select state for one model's window picker.
 *
 * `value` is what the `<select>` should show: `''` for follow-provider,
 * otherwise the saved tier. `unavailable` is set when a saved tier is no
 * longer offered, so the picker can keep showing (disabled) what the user
 * saved instead of silently rewriting the preference (issue #149).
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
 * Overrides to persist for one save.
 *
 * An explicit value equal to the advertised default is the same choice as
 * following the provider, so it is dropped instead of stored as a pinned
 * override. Keeping such a key would display "follow provider" while the
 * pinned value survives a later default increase (Codex review on #213).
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
