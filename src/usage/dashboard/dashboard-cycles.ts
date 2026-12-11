import { type TrackedProvider, USAGE_TRACKED_PROVIDERS } from "../constants.js";
import { VIEW_KINDS, type ViewWindow } from "../windows/view-types.js";
import { allWindowsOf } from "../windows/window-view.js";
import { summarizeWindowModels } from "./dashboard-aggregate.js";
import type {
	ProcessedAccount,
	ProcessedProvider,
} from "./dashboard-providers.js";
import { emptyTotals } from "./dashboard-totals.js";
import type { DashboardActiveWindow } from "./dashboard-types.js";

/**
 * 使用量の窓を 1 件のサイクルカードへ変換する
 *
 * @param provider - プロバイダー
 * @param acct - アカウント
 * @param win - 使用量の窓
 * @returns サイクルカード
 */
function toCycle(
	provider: TrackedProvider,
	acct: { key: string; label?: string; loggedIn: boolean },
	win: ViewWindow,
): DashboardActiveWindow {
	const winTotals = emptyTotals();
	const winModels = summarizeWindowModels(win, winTotals);
	const cycleId = `${provider}:${acct.key}:${win.kind}:${win.scope ?? ""}:${win.countedFrom}`;
	return {
		id: cycleId,
		provider,
		account: acct.key,
		...(acct.label === undefined ? {} : { accountLabel: acct.label }),
		loggedIn: acct.loggedIn,
		kind: win.kind,
		...(win.scope === undefined ? {} : { scope: win.scope }),
		window0: win.window0,
		isCurrent: win.status === "open",
		...(win.startsAt === undefined ? {} : { startsAt: win.startsAt }),
		countedFrom: win.countedFrom,
		...(win.end === undefined ? {} : { endsAt: win.end }),
		...(win.resetsAt === undefined ? {} : { resetAt: win.resetsAt }),
		status: win.status,
		...(win.quotaUsedPercent === undefined
			? {}
			: { quotaUsedPercent: win.quotaUsedPercent }),
		...(win.quotaPeakPercent === undefined
			? {}
			: { quotaPeakPercent: win.quotaPeakPercent }),
		markers: win.markers,
		...winTotals,
		models: winModels,
	};
}

/**
 * 1 アカウント分のサイクルカードを集める
 *
 * @param p - 加工済みのプロバイダー
 * @param acct - アカウント
 * @param trackingStartedAt - 追跡を始めた時刻
 * @param activeWindows - 現在のサイクルの出力先
 * @param allCycles - 全サイクルの出力先
 */
export function collectAccountCycles(
	p: ProcessedProvider,
	acct: ProcessedAccount,
	trackingStartedAt: number,
	activeWindows: DashboardActiveWindow[],
	allCycles: DashboardActiveWindow[],
): void {
	const windows = allWindowsOf({
		provider: p.provider,
		account: acct.key,
		entries: p.visibleEntries,
		observed: p.observed(acct.key),
		trackingStartedAt,
		...(p.clearedAt === undefined ? {} : { clearedAt: p.clearedAt }),
		preTracking: p.preTracking,
	});
	for (const win of windows) {
		const cycle = toCycle(p.provider, acct, win);
		const hasSignal =
			cycle.status === "open" ||
			cycle.totalTokens > 0 ||
			cycle.quotaUsedPercent !== undefined;
		if (!hasSignal) {
			continue;
		}
		allCycles.push(cycle);
		if (win.current && (cycle.status === "open" || cycle.totalTokens > 0)) {
			activeWindows.push(cycle);
		}
	}
}

/**
 * サイクルカードを正準のプロバイダー・アカウント・種別の順で比較する
 *
 * @param a - 比較対象
 * @param b - 比較対象
 * @returns 並び順を表す数値
 */
export function compareOpenOrder(
	a: DashboardActiveWindow,
	b: DashboardActiveWindow,
): number {
	const pDiff =
		USAGE_TRACKED_PROVIDERS.indexOf(a.provider) -
		USAGE_TRACKED_PROVIDERS.indexOf(b.provider);
	if (pDiff !== 0) {
		return pDiff;
	}
	const logDiff = Number(b.loggedIn) - Number(a.loggedIn);
	if (logDiff !== 0) {
		return logDiff;
	}
	const acctDiff = a.account.localeCompare(b.account);
	if (acctDiff !== 0) {
		return acctDiff;
	}
	const kindDiff = VIEW_KINDS.indexOf(a.kind) - VIEW_KINDS.indexOf(b.kind);
	if (kindDiff !== 0) {
		return kindDiff;
	}
	const scopePresence =
		Number(a.scope !== undefined) - Number(b.scope !== undefined);
	if (scopePresence !== 0) {
		return scopePresence;
	}
	return (a.scope ?? "").localeCompare(b.scope ?? "");
}

/**
 * 現在のサイクルを先に、終了済みを新しい順に比較する
 *
 * @param a - 比較対象
 * @param b - 比較対象
 * @returns 並び順を表す数値
 */
export function compareQuotaCycles(
	a: DashboardActiveWindow,
	b: DashboardActiveWindow,
): number {
	const openDiff = Number(b.isCurrent) - Number(a.isCurrent);
	if (openDiff !== 0) {
		return openDiff;
	}
	if (a.isCurrent && b.isCurrent) {
		return compareOpenOrder(a, b);
	}
	const aTime = a.endsAt ?? a.resetAt ?? a.countedFrom;
	const bTime = b.endsAt ?? b.resetAt ?? b.countedFrom;
	if (aTime !== bTime) {
		return bTime - aTime;
	}
	return compareOpenOrder(a, b);
}
