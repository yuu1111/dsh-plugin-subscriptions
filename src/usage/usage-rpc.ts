import { type TrackedProvider, USAGE_TRACKED_PROVIDERS } from "./constants.js";
import type {
	UsageDashboardPayload,
	UsageDashboardResponse,
} from "./dashboard/dashboard-types.js";
import { buildUsageDashboard } from "./dashboard/usage-dashboard.js";
import type {
	ClearResult,
	ProviderUsageSnapshot,
	UsageService,
} from "./service.js";
import type { StoredSummary } from "./store/service-files.js";
import type { UsageView, ViewKind } from "./windows/view-types.js";
import { buildUsageView } from "./windows/window-view.js";

/**
 * ダイアログで切り替え先に選べるアカウント 1 件
 */
export interface UsageAccount {
	key: string;
	label?: string;
	loggedIn: boolean;
	isDefault: boolean;
}

/**
 * 認証ストアに載るログイン済みアカウント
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
	account?: string;
	accounts: UsageAccount[];
	view: UsageView;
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
 * プロバイダーが報告していない種別またはスコープを指定するペイロード
 */
export class UsageQueryRejected extends Error {}

/**
 * 保存済みエントリには存在しないアカウントキー
 */
const NO_ACCOUNT = "";

const REJECTIONS = {
	kind: (kind: string) => `kind "${kind}" is not reported for this account`,
	scope: (kind: string, scope: string | undefined) =>
		scope === undefined
			? `kind "${kind}" is reported only with a scope; name one`
			: `scope "${scope}" is not reported for kind "${kind}"`,
} as const;

/**
 * ダイアログのアカウント一覧
 */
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
 * 表示の選択肢と完全に一致しない種別やスコープは拒否する
 */
function checkReported(view: UsageView, payload: AccountUsagePayload): void {
	if (payload.kind === undefined) {
		return;
	}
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
 * 全プロバイダーの履歴を消去し、失敗は集めて返す
 *
 * @param service - 使用量のサービス
 * @returns 最も新しい消去時刻と、集めたエラー
 */
async function clearAllProviders(service: UsageService): Promise<ClearResult> {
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
 * ダッシュボードの集計、アカウント別の使用量の取得、履歴の削除を扱う RPC コントローラーを作る
 *
 * @param service - 使用量を読み込むサービス
 * @param loggedInAccounts - プロバイダーのログイン済みアカウント
 * @returns 使用量履歴のコントローラー
 */
export function createUsageHistoryController(
	service: UsageService,
	loggedInAccounts: (provider: TrackedProvider) => Promise<LoggedInAccount[]>,
): UsageHistoryController {
	const snapshot = service.snapshot.bind(service);
	return {
		async usageDashboard(payload) {
			const providerInputs = await Promise.all(
				USAGE_TRACKED_PROVIDERS.map((provider) =>
					dashboardProviderInput(snapshot, loggedInAccounts, provider),
				),
			);
			const now = Date.now();
			const trackingStartedAt = providerInputs.reduce(
				(min, item) => Math.min(min, item.trackingStartedAt),
				providerInputs[0]?.trackingStartedAt ?? now,
			);
			return buildUsageDashboard(
				{
					now,
					trackingStartedAt,
					providers: providerInputs,
				},
				payload,
			);
		},

		accountUsage(payload) {
			return accountUsageFromSnapshot(snapshot, loggedInAccounts, payload);
		},

		async clearUsageHistory(provider) {
			if (provider !== "all") {
				return service.clear(provider);
			}
			return clearAllProviders(service);
		},
	};
}
