import type { TrackedProvider } from "../constants.js";
import { summarizeStored } from "../store/service-files.js";
import type { PreTrackingStatus } from "../tracking/pre-tracking.js";
import type { LoggedInAccount } from "../usage-rpc.js";
import type { DaySums } from "../usage-schema.js";
import type { ViewKind } from "../windows/view-types.js";
import type {
	ObservedWindow,
	WindowUsageEntry,
} from "../windows/window-types.js";
import {
	type DayAccumulator,
	deduplicateAccountDays,
	visibleProviderEntries,
} from "./dashboard-daily.js";
import { countedTokens } from "./dashboard-totals.js";
import type {
	DashboardClearInfo,
	ProviderDashboardInput,
	TokenTotals,
} from "./dashboard-types.js";

/**
 * 加工済みのアカウント
 */
export interface ProcessedAccount {
	key: string;
	label?: string;
	loggedIn: boolean;
	isDefault: boolean;
	days: DaySums;
	lifetimeTokens: number;
}

/**
 * 加工済みのプロバイダー
 */
export interface ProcessedProvider {
	provider: TrackedProvider;
	visibleEntries: (WindowUsageEntry & { kind: ViewKind })[];
	accounts: ProcessedAccount[];
	clearedAt?: number;
	preTracking: PreTrackingStatus;
	// Daily sums from before tracking started; no account can be named for them.
	preTrackingDays: DaySums;
	observed: (account: string) => readonly ObservedWindow[];
}

interface OrderedAccount {
	key: string;
	label?: string;
	loggedIn: boolean;
	isDefault: boolean;
}

/**
 * ダッシュボード集計で使う日付の境界
 */
export interface DateBounds {
	heatmapStartDate: string;
	todayUtc: string;
	fixedStartDate: string | undefined;
}

/**
 * 絞り込み範囲ごとの集計結果
 */
export interface ScopeAggregate {
	rangeAccumulators: Map<string, DayAccumulator>;
	heatmapAccumulators: Map<string, DayAccumulator>;
	summaryTotals: TokenTotals;
	activeModelsSet: Set<string>;
	activeDaysSet: Set<string>;
	activeAccountsSet: Set<string>;
	modelTotalsMap: Map<
		string,
		{ provider: TrackedProvider; model: string; totals: TokenTotals }
	>;
	providerBreakdownMap: Map<
		TrackedProvider,
		{
			totals: TokenTotals;
			models: Set<string>;
			accounts: Set<string>;
		}
	>;
	earliestFilteredDate: string | undefined;
	latestFilteredDate: string | undefined;
}

/**
 * 未出力のエラーだけを出力順に加える
 *
 * @param source - プロバイダーが報告したエラー
 * @param seen - 出力済みのエラー
 * @param errors - 出力先のエラー一覧
 */
export function collectNewErrors(
	source: readonly string[],
	seen: Set<string>,
	errors: string[],
): void {
	for (const err of source) {
		if (!seen.has(err)) {
			seen.add(err);
			errors.push(err);
		}
	}
}

/**
 * エントリーをアカウントごとに振り分ける
 *
 * @param entries - 種別が分類済みの窓エントリー
 * @returns アカウントキーごとのエントリー
 */
function groupEntriesByAccount(
	entries: readonly (WindowUsageEntry & { kind: ViewKind })[],
): Map<string, (WindowUsageEntry & { kind: ViewKind })[]> {
	const byAccount = new Map<
		string,
		(WindowUsageEntry & { kind: ViewKind })[]
	>();
	for (const entry of entries) {
		const list = byAccount.get(entry.account);
		if (list === undefined) {
			byAccount.set(entry.account, [entry]);
		} else {
			list.push(entry);
		}
	}
	return byAccount;
}

/**
 * ログイン中のアカウントを先頭に、履歴だけのアカウントを後ろに並べる
 *
 * @param loggedIn - ログイン中のアカウント
 * @param storedKeys - 履歴に現れるアカウントキー
 * @returns 表示順のアカウント
 */
function orderAccounts(
	loggedIn: readonly LoggedInAccount[],
	storedKeys: Iterable<string>,
): OrderedAccount[] {
	const loggedInKeys = new Set(loggedIn.map((account) => account.key));
	const storedOnlyKeys = [...storedKeys]
		.filter((key) => !loggedInKeys.has(key))
		.sort();
	return [
		...loggedIn.map((account, index) => ({
			key: account.key,
			...(account.label === undefined ? {} : { label: account.label }),
			loggedIn: true,
			isDefault: index === 0,
		})),
		...storedOnlyKeys.map((key) => ({
			key,
			loggedIn: false,
			isDefault: false,
		})),
	];
}

/**
 * 日別集計の全トークン数を合計する
 *
 * @param days - 日別集計
 * @returns 合計トークン数
 */
function lifetimeTokensOf(days: DaySums): number {
	let total = 0;
	for (const models of Object.values(days)) {
		for (const counts of Object.values(models)) {
			total += countedTokens(counts);
		}
	}
	return total;
}

/**
 * 1 プロバイダー分の入力をダッシュボード用に加工する
 *
 * @param provider - 対象のプロバイダー
 * @param item - そのプロバイダーの入力、未取得なら undefined
 * @param clearInfo - 履歴削除情報の出力先
 * @returns 加工済みのプロバイダー
 */
export function processProvider(
	provider: TrackedProvider,
	item: ProviderDashboardInput | undefined,
	clearInfo: Record<TrackedProvider, DashboardClearInfo>,
): ProcessedProvider {
	const rawEntries = item?.entries ?? [];
	const clearedAt = item?.clearedAt;
	const preTracking: PreTrackingStatus = item?.preTracking ?? {
		state: "unavailable",
	};
	const storedSummary = summarizeStored(rawEntries, preTracking, clearedAt);
	clearInfo[provider] = {
		provider,
		...storedSummary,
		...(clearedAt === undefined ? {} : { clearedAt }),
	};

	const visibleEntries = visibleProviderEntries(
		provider,
		rawEntries,
		clearedAt,
	);
	const entriesByAccount = groupEntriesByAccount(visibleEntries);
	const accounts: ProcessedAccount[] = orderAccounts(
		item?.loggedIn ?? [],
		entriesByAccount.keys(),
	).map((acct) => {
		const days = deduplicateAccountDays(entriesByAccount.get(acct.key) ?? []);
		return { ...acct, days, lifetimeTokens: lifetimeTokensOf(days) };
	});
	return {
		provider,
		visibleEntries,
		accounts,
		...(clearedAt === undefined ? {} : { clearedAt }),
		preTracking,
		preTrackingDays:
			clearedAt === undefined && preTracking.state === "stored"
				? preTracking.total.days
				: {},
		observed: item?.observed ?? (() => []),
	};
}

/**
 * 指定されたアカウント絞り込みが有効か確かめ、無効なら全アカウントに戻す
 *
 * @param requested - リクエストされたアカウント
 * @param matched - 絞り込み対象のプロバイダー
 * @returns 有効なアカウントキー、または "all"
 */
export function resolveFilterAccount(
	requested: string,
	matched: readonly ProcessedProvider[],
): string {
	const exists =
		requested !== "all" &&
		matched.some((item) =>
			item.accounts.some((account) => account.key === requested),
		);
	return exists ? requested : "all";
}
