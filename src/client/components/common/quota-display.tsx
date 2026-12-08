import { useEffect, useState } from "react";
import { defined } from "../../../core/defined.js";
import type { SubscriptionsKey } from "../../i18n/locales.js";
import type { QuotaDisplayMode } from "../../state/usage-badge-preferences.js";
import type { CreditBalance, ProviderUsage } from "../../types.js";

type Translate = (
	key: SubscriptionsKey,
	params?: Record<string, unknown>,
) => string;

/**
 * Never coerce null, missing or non-finite telemetry into a full allowance.
 *
 * @param used - 使用済みの割合
 * @param mode - 使用済みか残量かの表示モード
 * @returns 0 から 100 の整数、不明なら undefined
 */
export function quotaPercent(
	used: unknown,
	mode: QuotaDisplayMode,
): number | undefined {
	if (typeof used !== "number" || !Number.isFinite(used)) {
		return undefined;
	}
	const percent = Math.min(100, Math.max(0, used));
	return Math.round(mode === "remaining" ? 100 - percent : percent);
}

/**
 * Group a reported credit balance without inventing a currency conversion.
 *
 * @param value - 報告されたクレジット残高
 * @returns 桁区切りした文字列
 */
export function formatCreditBalance(value: string): string {
	const amount = Number(value);
	if (!Number.isFinite(amount)) {
		return value;
	}
	const negative = amount < 0;
	const [whole = "", fraction = ""] = Math.abs(amount).toFixed(2).split(".");
	const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
	const text =
		fraction === "00" ? grouped : `${grouped}.${fraction.replace(/0$/, "")}`;
	return negative ? `-${text}` : text;
}

/**
 * Display line for a disclosed positive Codex credit balance; undefined when absent or non-positive.
 *
 * @param credits - クレジット残高
 * @param t - 翻訳関数
 * @returns 表示用の文字列
 */
export function creditBalanceText(
	credits: CreditBalance | undefined,
	t: Translate,
): string | undefined {
	if (credits === undefined) {
		return undefined;
	}
	if (credits.overageLimitReached === true) {
		return t("creditsOverage");
	}
	if (credits.unlimited) {
		return t("creditsUnlimited");
	}
	if (credits.balance !== undefined) {
		const amount = Number(credits.balance);
		return Number.isFinite(amount) && amount > 0
			? t("creditsBalance", { balance: formatCreditBalance(credits.balance) })
			: undefined;
	}
	return credits.hasCredits ? t("creditsAvailableUnknown") : undefined;
}

/**
 * 使用済みの割合を表示用の文字列にする
 *
 * @param used - 使用済みの割合
 * @param mode - 使用済みか残量かの表示モード
 * @param t - 翻訳関数
 * @returns 表示用の文字列
 */
export function quotaText(
	used: unknown,
	mode: QuotaDisplayMode,
	t: Translate,
): string {
	const percent = quotaPercent(used, mode);
	return percent === undefined
		? t("quotaUnknown")
		: t(mode === "remaining" ? "quotaRemainingPercent" : "quotaUsedPercent", {
				percent,
			});
}

/**
 * クォータのスナップショットが古いかどうかを判定する
 *
 * @param usage - プロバイダーの使用状況
 * @param now - 現在のエポックミリ秒
 * @returns 古ければ true
 */
export function quotaIsStale(usage: ProviderUsage, now = Date.now()): boolean {
	return (
		usage.stale === true ||
		usage.refreshFailed === true ||
		(validTimestamp(usage.staleAt) && now >= usage.staleAt)
	);
}

/**
 * Ticks only the local presentation clock; never fetches usage.
 *
 * @returns 現在のエポックミリ秒
 */
export function useQuotaClock(): number {
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 30_000);
		return () => clearInterval(timer);
	}, []);
	return now;
}

/**
 * Availability is separate from the age of an existing quota snapshot.
 *
 * @param usage - プロバイダーの使用状況
 * @param failed - 取得に失敗したか
 * @param t - 翻訳関数
 * @returns 利用不可の理由、なければ undefined
 */
export function quotaUnavailableText(
	usage: ProviderUsage | undefined,
	failed: boolean,
	t: Translate,
): string | undefined {
	if (usage?.supported === false) {
		return t("quotaUnsupported");
	}
	if (usage?.windows?.length) {
		return undefined;
	}
	if (failed || usage?.refreshFailed) {
		return t("quotaFailedNoData");
	}
	return t("usageEmpty");
}

function validTimestamp(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isFinite(value) &&
		value >= 0 &&
		!Number.isNaN(new Date(value).getTime())
	);
}

/**
 * Receipt time is diagnostic only: a successful RPC can still return an old cache.
 *
 * @param usage - プロバイダーの使用状況
 * @param failed - 取得に失敗したか
 * @param t - 翻訳関数
 * @param now - 現在のエポックミリ秒
 * @returns 鮮度の表示文字列
 */
export function usageFreshnessText(
	usage: ProviderUsage | undefined,
	failed: boolean,
	t: Translate,
	now = Date.now(),
): string {
	const unavailable = quotaUnavailableText(usage, failed, t);
	if (unavailable !== undefined) {
		return unavailable;
	}
	const snapshot = defined(usage, "usage is missing");
	return [
		freshnessWarningText(snapshot, failed, t, now),
		freshnessTimeText(snapshot, t),
		validTimestamp(snapshot.retryAt)
			? t("quotaRetryAt", { date: new Date(snapshot.retryAt).toLocaleString() })
			: undefined,
	]
		.filter(Boolean)
		.join(" · ");
}

/**
 * 取得時刻または受信時刻の表示文字列を返す
 *
 * @param snapshot - 使用状況
 * @param t - 翻訳関数
 * @returns 時刻の表示文字列
 */
function freshnessTimeText(snapshot: ProviderUsage, t: Translate): string {
	if (validTimestamp(snapshot.fetchedAt)) {
		return t("quotaFetchedAt", {
			date: new Date(snapshot.fetchedAt).toLocaleString(),
		});
	}
	if (validTimestamp(snapshot.receivedAt)) {
		return t("quotaReceivedAt", {
			date: new Date(snapshot.receivedAt).toLocaleString(),
		});
	}
	return t("quotaUpdateTimeMissing");
}

/**
 * 更新失敗または古さの警告文字列を返す
 *
 * @param snapshot - 使用状況
 * @param failed - 取得に失敗したかどうか
 * @param t - 翻訳関数
 * @param now - 現在時刻
 * @returns 警告文字列、警告が不要なら undefined
 */
function freshnessWarningText(
	snapshot: ProviderUsage,
	failed: boolean,
	t: Translate,
	now: number,
): string | undefined {
	if (failed || snapshot.refreshFailed) {
		return t("quotaRefreshFailed");
	}
	return quotaIsStale(snapshot, now) ? t("quotaStale") : undefined;
}

/**
 * 使用状況の鮮度を表示するコンポーネント
 */
export function UsageFreshness({
	usage,
	failed = false,
	t,
}: {
	usage: ProviderUsage | undefined;
	failed?: boolean;
	t: Translate;
}) {
	const now = useQuotaClock();
	return (
		<p
			style={{
				margin: "4px 0",
				fontSize: 12,
				color: "var(--dsw-alias-label-tertiary)",
			}}
		>
			{usageFreshnessText(usage, failed, t, now)}
		</p>
	);
}
