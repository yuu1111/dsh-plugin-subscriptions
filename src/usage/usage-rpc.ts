import { type TrackedProvider, USAGE_TRACKED_PROVIDERS } from "./constants.js";
import type {
	UsageDashboardPayload,
	UsageDashboardResponse,
} from "./dashboard-types.js";
import type {
	AccountUsageQuery,
	ClearResult,
	ProviderUsageSnapshot,
	UsageService,
} from "./service.js";
import type { StoredSummary } from "./service-files.js";
import { buildUsageDashboard } from "./usage-dashboard.js";
import type { UsageView, ViewKind } from "./view-types.js";
import { buildUsageView } from "./window-view.js";

/**
 * One account the dialog can switch to.
 */
export interface UsageAccount {
	key: string;
	// Display identity (email or login) of a logged-in account; a removed account shows its key.
	label?: string;
	// False: history only, read-only, no live quota.
	loggedIn: boolean;
	isDefault: boolean;
}

/**
 * A logged-in account as the auth store lists it, default first.
 */
export interface LoggedInAccount {
	key: string;
	label?: string;
}

/**
 * アカウント単位の使用量を要求するペイロード
 */
export interface AccountUsagePayload {
	provider: TrackedProvider;
	account?: string;
	kind?: ViewKind;
	scope?: string;
	at?: number;
}

/**
 * アカウント単位の使用量の応答
 */
export interface AccountUsageResponse {
	provider: TrackedProvider;
	// Absent when the provider has no logged-in account and no stored history.
	account?: string;
	// Logged-in accounts in the card's order (default first), then accounts with stored history only.
	accounts: UsageAccount[];
	view: UsageView;
	// The provider's stored history, for the clear confirmation.
	stored: StoredSummary;
	errors: string[];
}

/**
 * 使用量の画面表示と履歴削除を受け付けるコントローラー
 */
export interface UsageHistoryController {
	usageDashboard(
		payload: UsageDashboardPayload,
	): Promise<UsageDashboardResponse>;
	accountUsage(payload: AccountUsagePayload): Promise<AccountUsageResponse>;
	clearUsageHistory(provider: TrackedProvider | "all"): Promise<ClearResult>;
}

/**
 * A payload naming a kind or scope the provider does not report.
 */
export class UsageQueryRejected extends Error {}

/**
 * An account key no stored entry can have: the view of it is the provider's
 * empty state with its provider total, which §4 shows when there is no
 * account at all.
 */
const NO_ACCOUNT = "";

const REJECTIONS = {
	kind: (kind: string) => `kind "${kind}" is not reported for this account`,
	scope: (kind: string, scope: string | undefined) =>
		scope === undefined
			? `kind "${kind}" is reported only with a scope; name one`
			: `scope "${scope}" is not reported for kind "${kind}"`,
} as const;

/** The dialog's account list: logged-in first, in the card's order, then stored-only accounts in key order. */
function usageAccounts(
	loggedIn: readonly LoggedInAccount[],
	stored: readonly string[],
): UsageAccount[] {
	const keys = new Set(loggedIn.map((account) => account.key));
	return [
		...loggedIn.map((account, index) => ({
			key: account.key,
			...(account.label === undefined ? {} : { label: account.label }),
			loggedIn: true,
			isDefault: index === 0,
		})),
		...stored
			.filter((key) => !keys.has(key))
			.map((key) => ({ key, loggedIn: false, isDefault: false })),
	];
}

/**
 * Reject a kind or scope the view does not list, as an exact option: a kind
 * reported only with scopes (per-model windows) needs one of them. Checked
 * after reading, because only the view knows what is reported.
 */
function checkReported(view: UsageView, payload: AccountUsagePayload): void {
	if (payload.kind === undefined) {
		return;
	}
	// An open pending dialog can retry after the first snapshot classifies
	// its usage. The view has already selected a currently valid kind.
	if (
		payload.kind === "pending" &&
		payload.scope === undefined &&
		!view.kinds.some((option) => option.kind === "pending")
	) {
		return;
	}
	if (!view.kinds.some((option) => option.kind === payload.kind)) {
		throw new UsageQueryRejected(REJECTIONS.kind(payload.kind));
	}
	if (
		!view.kinds.some(
			(option) =>
				option.kind === payload.kind && option.scope === payload.scope,
		)
	) {
		throw new UsageQueryRejected(REJECTIONS.scope(payload.kind, payload.scope));
	}
}

type UsageServiceFace = Pick<
	UsageService,
	"read" | "accounts" | "summary" | "clear"
> & {
	snapshot?: (provider: TrackedProvider) => Promise<ProviderUsageSnapshot>;
};

type SnapshotFn = (provider: TrackedProvider) => Promise<ProviderUsageSnapshot>;

/**
 * ダッシュボード用に 1 プロバイダー分の入力を集める
 *
 * @param snapshotFn - プロバイダーの使用量スナップショットを読む関数
 * @param loggedInAccounts - プロバイダーのログイン済みアカウントを返す関数
 * @param provider - 対象のプロバイダー
 * @returns ダッシュボードのプロバイダー入力
 */
async function dashboardProviderInput(
	snapshotFn: SnapshotFn,
	loggedInAccounts: (provider: TrackedProvider) => Promise<LoggedInAccount[]>,
	provider: TrackedProvider,
) {
	const [snap, loggedIn] = await Promise.all([
		snapshotFn(provider),
		loggedInAccounts(provider),
	]);
	return {
		provider,
		entries: snap.entries,
		loggedIn,
		observed: snap.observed,
		...(snap.clearedAt === undefined ? {} : { clearedAt: snap.clearedAt }),
		preTracking: snap.total,
		errors: snap.errors,
		trackingStartedAt: snap.trackingStartedAt,
	};
}

/**
 * 要求されたアカウントを選ぶ、一覧に無ければ先頭を返す
 *
 * @param accounts - ダイアログのアカウント一覧
 * @param requested - 要求されたアカウントのキー
 * @returns 選んだアカウントのキー、一覧が空なら undefined
 */
function selectAccount(
	accounts: readonly UsageAccount[],
	requested: string | undefined,
): string | undefined {
	return requested !== undefined &&
		accounts.some((item) => item.key === requested)
		? requested
		: accounts[0]?.key;
}

/**
 * ペイロードから表示するウィンドウの問い合わせ条件を作る
 *
 * @param payload - アカウント単位の使用量のペイロード
 * @returns 指定された項目だけを持つ条件
 */
function viewQueryOf(payload: AccountUsagePayload) {
	return {
		...(payload.kind === undefined ? {} : { kind: payload.kind }),
		...(payload.scope === undefined ? {} : { scope: payload.scope }),
		...(payload.at === undefined ? {} : { at: payload.at }),
	};
}

/**
 * スナップショットからアカウント単位の使用量を組み立てる
 *
 * @param snapshotFn - プロバイダーの使用量スナップショットを読む関数
 * @param loggedInAccounts - プロバイダーのログイン済みアカウントを返す関数
 * @param payload - アカウント単位の使用量のペイロード
 * @returns アカウント単位の使用量の応答
 */
async function accountUsageFromSnapshot(
	snapshotFn: SnapshotFn,
	loggedInAccounts: (provider: TrackedProvider) => Promise<LoggedInAccount[]>,
	payload: AccountUsagePayload,
): Promise<AccountUsageResponse> {
	const [loggedIn, snap] = await Promise.all([
		loggedInAccounts(payload.provider),
		snapshotFn(payload.provider),
	]);
	const accounts = usageAccounts(loggedIn, snap.accounts);
	const account = selectAccount(accounts, payload.account);
	const view = buildUsageView(
		{
			provider: payload.provider,
			account: account ?? NO_ACCOUNT,
			entries: snap.entries,
			observed: snap.observed(account ?? NO_ACCOUNT),
			trackingStartedAt: snap.trackingStartedAt,
			...(snap.clearedAt === undefined ? {} : { clearedAt: snap.clearedAt }),
			preTracking: snap.total,
		},
		viewQueryOf(payload),
	);
	checkReported(view, payload);
	return {
		provider: payload.provider,
		...(account === undefined ? {} : { account }),
		accounts,
		view,
		stored: snap.stored,
		errors: snap.errors,
	};
}

/**
 * 保存済みの使用量を読んでアカウント単位の使用量を組み立てる
 *
 * @param service - 使用量を読むサービス
 * @param loggedInAccounts - プロバイダーのログイン済みアカウントを返す関数
 * @param payload - アカウント単位の使用量のペイロード
 * @returns アカウント単位の使用量の応答
 */
async function accountUsageFromRead(
	service: UsageServiceFace,
	loggedInAccounts: (provider: TrackedProvider) => Promise<LoggedInAccount[]>,
	payload: AccountUsagePayload,
): Promise<AccountUsageResponse> {
	const [loggedIn, storedAccounts] = await Promise.all([
		loggedInAccounts(payload.provider),
		service.accounts(payload.provider),
	]);
	const accounts = usageAccounts(loggedIn, storedAccounts);
	const account = selectAccount(accounts, payload.account);
	const query: AccountUsageQuery = {
		provider: payload.provider,
		account: account ?? NO_ACCOUNT,
		...viewQueryOf(payload),
	};
	const [{ view, errors }, stored] = await Promise.all([
		service.read(query),
		service.summary(payload.provider),
	]);
	checkReported(view, payload);
	return {
		provider: payload.provider,
		...(account === undefined ? {} : { account }),
		accounts,
		view,
		stored,
		errors,
	};
}

/**
 * 全プロバイダーの履歴を消去し、失敗は集めて返す
 *
 * @param service - 使用量のサービス
 * @returns 最も新しい消去時刻と、集めたエラー
 */
async function clearAllProviders(
	service: UsageServiceFace,
): Promise<ClearResult> {
	const errors: string[] = [];
	let clearedAt: number | undefined;
	let firstFailure: unknown;
	for (const tracked of USAGE_TRACKED_PROVIDERS) {
		try {
			const result = await service.clear(tracked);
			clearedAt =
				clearedAt === undefined
					? result.clearedAt
					: Math.max(clearedAt, result.clearedAt);
			errors.push(...result.errors);
		} catch (error) {
			firstFailure ??= error;
			errors.push(error instanceof Error ? error.message : String(error));
		}
	}
	if (clearedAt === undefined) {
		throw failureOf(firstFailure);
	}
	return { clearedAt, errors };
}

/**
 * 最初に起きた失敗を Error にそろえる
 *
 * @param failure - 最初に起きた失敗
 * @returns 投げる Error
 */
function failureOf(failure: unknown): Error {
	if (failure instanceof Error) {
		return failure;
	}
	return new Error(
		typeof failure === "string" ? failure : "failed to clear usage history",
	);
}

/**
 * @param service - the usage reader.
 * @param loggedInAccounts - the provider's logged-in accounts, default first; a store read, no token refresh.
 * @param now - optional clock override for deterministic dashboard tests.
 * @returns 使用量履歴のコントローラー
 */
export function createUsageHistoryController(
	service: UsageServiceFace,
	loggedInAccounts: (provider: TrackedProvider) => Promise<LoggedInAccount[]>,
	now: () => number = Date.now,
): UsageHistoryController {
	return {
		async usageDashboard(payload) {
			if (service.snapshot === undefined) {
				throw new Error("usage dashboard requires UsageService.snapshot");
			}
			const snapshotFn = service.snapshot.bind(service);
			const providerInputs = await Promise.all(
				USAGE_TRACKED_PROVIDERS.map((provider) =>
					dashboardProviderInput(snapshotFn, loggedInAccounts, provider),
				),
			);
			const trackingStartedAt = providerInputs.reduce(
				(min, item) => Math.min(min, item.trackingStartedAt),
				providerInputs[0]?.trackingStartedAt ?? now(),
			);
			return buildUsageDashboard(
				{
					now: now(),
					trackingStartedAt,
					providers: providerInputs,
				},
				payload,
			);
		},

		async accountUsage(payload) {
			if (service.snapshot !== undefined) {
				return accountUsageFromSnapshot(
					service.snapshot.bind(service),
					loggedInAccounts,
					payload,
				);
			}
			return accountUsageFromRead(service, loggedInAccounts, payload);
		},

		async clearUsageHistory(provider) {
			if (provider !== "all") {
				return service.clear(provider);
			}
			return clearAllProviders(service);
		},
	};
}
