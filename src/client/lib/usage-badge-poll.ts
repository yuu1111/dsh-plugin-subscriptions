import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import { defined } from "../../core/defined.js";
import type {
	AccountStatus,
	ProviderStatus,
	ProviderUsage,
	SubscriptionProvider,
} from "../types.js";
import { callSubscriptionsAuth } from "./subscriptions-rpc.js";
import { enabledBadgeRoster, PROVIDER_NAMES } from "./usage-badge-display.js";
import type {
	AccountUsageDisplay,
	ProviderUsageDisplay,
	StatusResponse,
} from "./usage-badge-types.js";
import { failUsage, readUsageCache } from "./usage-cache.js";
import { visibleUsageWindows } from "./usage-window-filter.js";

type BadgeRoster = ReturnType<typeof enabledBadgeRoster>;

type RosterResult = PromiseSettledResult<{
	provider: SubscriptionProvider;
	account: AccountStatus;
	usage: ProviderUsage;
}>;

/**
 * 使用状況キャッシュのキーを返す
 *
 * @param provider - プロバイダー
 * @param account - アカウント
 * @returns `provider:accountKey` 形式のキー
 */
function rosterKey(
	provider: SubscriptionProvider,
	account: AccountStatus,
): string {
	return `${provider}:${account.key}`;
}

/**
 * ログアウトしたアカウントの最終取得値と失敗記録を捨てる
 *
 * 取得失敗と違い、ログアウトは確かな信号なので捨てる
 *
 * @param roster - 現在ログイン中のアカウント
 * @param lastKnown - アカウントごとの最終取得値
 * @param failedAccounts - 取得に失敗したアカウントのキー
 */
function pruneLoggedOutAccounts(
	roster: BadgeRoster,
	lastKnown: Map<string, ProviderUsage>,
	failedAccounts: Set<string>,
): void {
	const live = new Set(
		roster.map(({ provider, account }) => rosterKey(provider, account)),
	);
	for (const key of failedAccounts) {
		if (!live.has(key)) {
			failedAccounts.delete(key);
		}
	}
	for (const key of lastKnown.keys()) {
		if (!live.has(key)) {
			lastKnown.delete(key);
		}
	}
}

/**
 * 全アカウントの使用状況を取得する
 *
 * @param rpc - 接続の RPC
 * @param roster - 取得対象のアカウント
 * @param cacheOnly - true ならキャッシュだけを読む
 * @returns アカウントごとの取得結果
 */
function fetchRosterUsage(
	rpc: ConnectionHandle["rpc"],
	roster: BadgeRoster,
	cacheOnly: boolean,
): Promise<RosterResult[]> {
	return Promise.allSettled(
		roster.map(async ({ provider, account }) => {
			const usage = cacheOnly
				? readUsageCache(rpc, rosterKey(provider, account))
				: await callSubscriptionsAuth<ProviderUsage>(rpc, "usage", {
						provider,
						account: account.key,
					});
			if (!usage) {
				throw new Error("No cached quota");
			}
			return { provider, account, usage };
		}),
	);
}

/**
 * 取得結果を最終取得値と失敗記録へ反映する
 *
 * @param roster - 取得対象のアカウント
 * @param results - アカウントごとの取得結果
 * @param state - 最終取得値、失敗記録、キャッシュ読み取りかどうか
 */
function recordUsageResults(
	roster: BadgeRoster,
	results: readonly RosterResult[],
	state: {
		lastKnown: Map<string, ProviderUsage>;
		failedAccounts: Set<string>;
		cacheOnly: boolean;
	},
): void {
	const { lastKnown, failedAccounts, cacheOnly } = state;
	for (const [index, result] of results.entries()) {
		const { provider, account } = defined(
			roster[index],
			"roster[index] is missing",
		);
		const key = rosterKey(provider, account);
		if (result.status === "fulfilled") {
			lastKnown.set(key, result.value.usage);
			failedAccounts.delete(key);
			continue;
		}
		if (!cacheOnly) {
			failedAccounts.add(key);
		}
		const previous = lastKnown.get(key);
		if (previous) {
			lastKnown.set(key, { ...previous, stale: true, refreshFailed: true });
		}
	}
}

/**
 * 1 アカウント分の表示行を組み立てる
 *
 * @param provider - プロバイダー
 * @param account - アカウント
 * @param status - プロバイダーの状態
 * @param usage - 最終取得値
 * @param loadFailed - 取得に失敗したかどうか
 * @returns 表示行
 */
function accountDisplayRow(
	provider: SubscriptionProvider,
	account: AccountStatus,
	status: ProviderStatus | undefined,
	usage: ProviderUsage | undefined,
	loadFailed: boolean,
): AccountUsageDisplay {
	const windows = usage?.windows ?? [];
	const plan = usage?.plan ?? account.plan;
	return {
		key: account.key,
		loadFailed,
		...(usage === undefined ? {} : { usage }),
		isDefault: account.isDefault,
		...(account.account === undefined ? {} : { account: account.account }),
		...(plan === undefined ? {} : { plan }),
		// Filter only the display row, not lastKnown: restoring visibility
		// must also work when the next usage request fails and uses the cache.
		windows: visibleUsageWindows(provider, windows, status?.visibleModels),
	};
}

/**
 * アカウントの表示行をプロバイダーごとにまとめる
 *
 * @param roster - 表示対象のアカウント
 * @param providers - プロバイダーごとの状態
 * @param lastKnown - アカウントごとの最終取得値
 * @param failedAccounts - 取得に失敗したアカウントのキー
 * @returns プロバイダーごとの表示
 */
function buildProviderDisplays(
	roster: BadgeRoster,
	providers: StatusResponse["providers"],
	lastKnown: ReadonlyMap<string, ProviderUsage>,
	failedAccounts: ReadonlySet<string>,
): ProviderUsageDisplay[] {
	const byProvider = new Map<SubscriptionProvider, ProviderUsageDisplay>();
	for (const { provider, account } of roster) {
		const key = rosterKey(provider, account);
		const row = accountDisplayRow(
			provider,
			account,
			providers[provider],
			lastKnown.get(key),
			failedAccounts.has(key),
		);
		const display = byProvider.get(provider);
		if (display === undefined) {
			byProvider.set(provider, {
				provider,
				name: providers[provider]?.displayName || PROVIDER_NAMES[provider],
				accounts: [row],
			});
		} else {
			display.accounts.push(row);
		}
	}
	return [...byProvider.values()];
}

/**
 * 取得中に保存された表示名を、古い状態スナップショットより優先して反映する
 *
 * @param rows - プロバイダーごとの表示
 * @param recent - 直近に保存された表示名
 * @param revision - 取得開始時点の表示名の版
 * @returns 表示名を反映した表示
 */
function applyRecentNames(
	rows: readonly ProviderUsageDisplay[],
	recent: ReadonlyMap<SubscriptionProvider, { revision: number; name: string }>,
	revision: number,
): ProviderUsageDisplay[] {
	return rows.map((row) => {
		const saved = recent.get(row.provider);
		return saved && saved.revision > revision
			? { ...row, name: saved.name }
			: row;
	});
}

/**
 * 状態の取得に失敗したとき、値は残しつつ新鮮でないと分かるようにする
 *
 * @param previous - 直前の表示
 * @returns 使用状況に stale と refreshFailed を付けた表示
 */
function markDisplaysStale(
	previous: ProviderUsageDisplay[],
): ProviderUsageDisplay[] {
	return previous.map((display) => ({
		...display,
		accounts: display.accounts.map((account) => ({
			...account,
			...(account.usage
				? {
						usage: { ...account.usage, stale: true, refreshFailed: true },
					}
				: {}),
		})),
	}));
}

interface PollContext {
	rpc: ConnectionHandle["rpc"];
	cacheOnly: boolean;
	revision: number;
	statusRef: { current: StatusResponse | undefined };
	lastKnown: Map<string, ProviderUsage>;
	failedAccounts: Set<string>;
	recentNames: ReadonlyMap<
		SubscriptionProvider,
		{ revision: number; name: string }
	>;
	isMounted: () => boolean;
	setDisplays: (displays: ProviderUsageDisplay[]) => void;
}

/**
 * 状態と使用状況を取得して表示を更新する
 *
 * @param context - 接続、キャッシュ、取得状態、表示の更新先
 * @returns 更新が終わると解決する Promise
 */
export async function pollUsage(context: PollContext): Promise<void> {
	const { rpc, cacheOnly, statusRef, lastKnown, failedAccounts } = context;
	const statusResp = cacheOnly
		? statusRef.current
		: await callSubscriptionsAuth<StatusResponse>(rpc, "status", {});
	if (!statusResp) {
		return;
	}
	statusRef.current = statusResp;
	if (!context.isMounted()) {
		return;
	}

	// Every logged-in account of every enabled provider, in a stable order (the
	// `status` provider order, default account first) so rows don't jump
	// around as polls settle at different times.
	const roster = enabledBadgeRoster(statusResp.providers);
	pruneLoggedOutAccounts(roster, lastKnown, failedAccounts);

	if (roster.length === 0) {
		context.setDisplays([]);
		return;
	}

	const results = await fetchRosterUsage(rpc, roster, cacheOnly);
	if (!context.isMounted()) {
		return;
	}

	recordUsageResults(roster, results, {
		lastKnown,
		failedAccounts,
		cacheOnly,
	});
	const rows = buildProviderDisplays(
		roster,
		statusResp.providers,
		lastKnown,
		failedAccounts,
	);
	// A save during a slow quota poll wins over that poll's old status snapshot.
	context.setDisplays(
		applyRecentNames(rows, context.recentNames, context.revision),
	);
}

/**
 * 状態の取得に失敗したとき、キャッシュを失敗扱いにし、表示を新鮮でない状態にする
 *
 * @param rpc - 接続の RPC
 * @param keys - 最終取得値を持つアカウントのキー
 * @param mounted - コンポーネントが表示中かどうか
 * @param setDisplays - 表示の更新先
 */
export function handlePollFailure(
	rpc: ConnectionHandle["rpc"],
	keys: Iterable<string>,
	mounted: boolean,
	setDisplays: (update: typeof markDisplaysStale) => void,
): void {
	for (const key of keys) {
		failUsage(rpc, key);
	}
	// A failed status read retains values but must not present them as fresh.
	if (mounted) {
		setDisplays(markDisplaysStale);
	}
}
