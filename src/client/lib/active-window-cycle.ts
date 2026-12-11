import type { DashboardActiveWindow } from "../../usage/dashboard/dashboard-types.js";
import {
	formatCycleTimeRange,
	formatRelativeDuration,
	kindLabel,
	providerDisplayName,
	quotaProgressTone,
	type Translate,
} from "./usage-format.js";

const MAX_CHART_CYCLES = 24;

/**
 * アクティブウィンドウ一覧の周期種別フィルター
 */
export type CycleKindFilter = "all" | "5h" | "weekly";

/**
 * 割合を 0 から 100 の整数へ丸める
 *
 * @param value - 割合
 * @returns 丸めた割合
 */
export function clampPercent(value: number): number {
	return Math.max(0, Math.min(100, Math.round(value)));
}

/**
 * 色調から線や塗りの CSS 色を返す
 *
 * @param tone - 色調
 * @returns CSS の色
 */
export function toneStrokeColor(tone: "ok" | "warn" | "danger"): string {
	switch (tone) {
		case "ok":
			return "var(--dsw-alias-state-success-primary, #10b981)";
		case "warn":
			return "var(--dsw-alias-state-warn-primary, #f59e0b)";
		case "danger":
			return "var(--dsw-alias-state-error-primary, #ef4444)";
	}
}

/**
 * 周期の状態に応じたバッジの文言とクラス名を返す
 *
 * @param win - 対象の周期
 * @param now - 現在時刻
 * @param t - 翻訳関数
 * @returns バッジの文言とクラス名
 */
export function statusBadge(
	win: DashboardActiveWindow,
	now: number,
	t: Translate,
): { text: string; className: string } {
	switch (win.status) {
		case "open": {
			const countdown =
				win.resetAt !== undefined && win.resetAt > now
					? ` · ${t("usageCycleResetsIn", { time: formatRelativeDuration(win.resetAt - now) })}`
					: "";
			return {
				text: `${t("usageWindowStatusOpen")}${countdown}`,
				className: "dsh-usage-badge dsh-usage-badge-open",
			};
		}
		case "ended-early":
			return {
				text: t("usageWindowStatusEndedEarly"),
				className: "dsh-usage-badge dsh-usage-badge-warn",
			};
		case "closed":
			return {
				text: t("usageWindowStatusClosed"),
				className: "dsh-usage-badge",
			};
	}
}

/**
 * 周期のキーを返す(id がなければ属性と位置から作る)
 *
 * @param win - 対象の周期
 * @param fallbackIndex - id がないときに使う位置
 * @returns 周期のキー
 */
export function cycleKey(
	win: DashboardActiveWindow,
	fallbackIndex: number,
): string {
	return (
		win.id ||
		`${win.provider}:${win.account}:${win.kind}:${win.scope ?? ""}:${fallbackIndex}`
	);
}

/**
 * 周期のアクセシビリティ用ラベルを返す
 *
 * @param win - 対象の周期
 * @param t - 翻訳関数
 * @returns ラベル
 */
export function cycleAriaLabel(
	win: DashboardActiveWindow,
	t: Translate,
): string {
	return `${providerDisplayName(win.provider)} · ${win.accountLabel ?? win.account} · ${shortKindTag(win, t)}`;
}

/**
 * 周期の短い種別表記を返す
 *
 * @param win - 対象の周期
 * @param t - 翻訳関数
 * @returns 種別表記
 */
export function shortKindTag(win: DashboardActiveWindow, t: Translate): string {
	if (win.kind === "5h") {
		return win.scope ? `5h · ${win.scope}` : "5h";
	}
	if (win.kind === "weekly") {
		return win.scope ? `${t("usageWeekly")} · ${win.scope}` : t("usageWeekly");
	}
	return kindLabel(
		t,
		win.scope === undefined
			? { kind: win.kind }
			: { kind: win.kind, scope: win.scope },
	);
}

/**
 * 有限な割合を 0 から 100 の整数へ丸める
 *
 * @param value - 割合(未定義または非有限なら対象外)
 * @returns 丸めた割合(対象外なら undefined)
 */
export function finitePercent(value: number | undefined): number | undefined {
	return value !== undefined && Number.isFinite(value)
		? clampPercent(value)
		: undefined;
}

/**
 * 割合から進捗の色調を決める
 *
 * @param pct - 割合(未定義なら na)
 * @returns 色調
 */
export function quotaTone(
	pct: number | undefined,
): "ok" | "warn" | "danger" | "na" {
	return pct === undefined ? "na" : quotaProgressTone(pct);
}

/**
 * 割合から線や文字の色を決める
 *
 * @param pct - 割合(未定義なら色を指定しない)
 * @returns CSS の色(未指定なら undefined)
 */
export function quotaColor(pct: number | undefined): string | undefined {
	return pct === undefined
		? undefined
		: toneStrokeColor(quotaProgressTone(pct));
}

/**
 * 周期の種別ラベルを返す
 *
 * @param win - 対象の周期
 * @param t - 翻訳関数
 * @returns 種別ラベル
 */
export function cycleKindLabel(
	win: DashboardActiveWindow,
	t: Translate,
): string {
	return kindLabel(
		t,
		win.scope === undefined
			? { kind: win.kind }
			: { kind: win.kind, scope: win.scope },
	);
}

/**
 * 周期のアカウント表示を返す(ログアウト済みなら注記を付ける)
 *
 * @param win - 対象の周期
 * @param t - 翻訳関数
 * @returns アカウント表示
 */
export function cycleAccountText(
	win: DashboardActiveWindow,
	t: Translate,
): string {
	const label = win.accountLabel ?? win.account;
	return win.loggedIn ? label : t("usageAccountLoggedOut", { account: label });
}

/**
 * 周期の期間表示を返す
 *
 * @param win - 対象の周期
 * @param t - 翻訳関数
 * @returns 期間表示
 */
export function cycleTimeRange(
	win: DashboardActiveWindow,
	t: Translate,
): string {
	return formatCycleTimeRange(t, {
		...(win.startsAt === undefined ? {} : { startsAt: win.startsAt }),
		countedFrom: win.countedFrom,
		...(win.endsAt === undefined ? {} : { endsAt: win.endsAt }),
	});
}

/**
 * 周期の件数を種別ごとに数える
 *
 * @param windows - 周期の一覧
 * @returns 全体・5h・weekly の件数
 */
export function countWindowKinds(windows: readonly DashboardActiveWindow[]): {
	all: number;
	"5h": number;
	weekly: number;
} {
	let count5h = 0;
	let countWeekly = 0;
	for (const win of windows) {
		if (win.kind === "5h") {
			count5h += 1;
		} else if (win.kind === "weekly") {
			countWeekly += 1;
		}
	}
	return { all: windows.length, "5h": count5h, weekly: countWeekly };
}

/**
 * 種別フィルターに合う直近の周期を古い順に並べて返す
 *
 * @param windows - 周期の一覧
 * @param kindFilter - 種別フィルター
 * @returns グラフに出す周期
 */
export function selectChartCycles(
	windows: readonly DashboardActiveWindow[],
	kindFilter: CycleKindFilter,
): DashboardActiveWindow[] {
	// Keep up to MAX_CHART_CYCLES most recent cycles, ordered chronologically oldest -> newest (left -> right).
	const matching = windows.filter((win) => {
		if (kindFilter === "5h") {
			return win.kind === "5h";
		}
		if (kindFilter === "weekly") {
			return win.kind === "weekly";
		}
		return true;
	});
	const recent = matching.slice(0, MAX_CHART_CYCLES);
	return [...recent].sort((a, b) => {
		const ta = a.startsAt ?? a.countedFrom;
		const tb = b.startsAt ?? b.countedFrom;
		if (ta !== tb) {
			return ta - tb;
		}
		if (a.isCurrent !== b.isCurrent) {
			return Number(a.isCurrent) - Number(b.isCurrent);
		}
		return a.id.localeCompare(b.id);
	});
}

/**
 * 進行中の周期をクォータ割合とトークン量の降順に並べて返す
 *
 * @param chartCycles - グラフに出す周期
 * @returns 進行中の周期
 */
export function selectActivePills(
	chartCycles: readonly DashboardActiveWindow[],
): DashboardActiveWindow[] {
	return chartCycles
		.filter((win) => win.isCurrent)
		.sort(
			(a, b) =>
				(b.quotaUsedPercent ?? -1) - (a.quotaUsedPercent ?? -1) ||
				b.totalTokens - a.totalTokens,
		);
}
