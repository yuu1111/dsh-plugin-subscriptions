import { attributionHeaders } from "@deepseek-ai/dsh-llm";
import type { CodexSession } from "../../auth/session-types.js";
import type { FetchFn } from "../../core/async.js";
import { proxiedFetch } from "../../core/http.js";
import { isRecord } from "../../core/is-record.js";
import { oauthEndpointError } from "../../core/oauth-error.js";
import type {
	CreditBalance,
	ProviderUsage,
	UsageWindow,
} from "../../core/usage-types.js";
import { matchesWindow } from "../../core/window-match.js";
import { CODEX_RESET_CREDITS_URL, CODEX_USAGE_URL } from "./constants.js";

function parseResetDate(value: unknown): number | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const timestamp = Date.parse(value);
	return Number.isFinite(timestamp) ? timestamp : undefined;
}

/**
 * 貯めておいたリセットクレジットのうち、利用できるものを取得する
 *
 * このエンドポイントは非公開で、意図的に読み取り専用としている
 *
 * @param session - Codex セッション
 * @param fetchFn - fetch 実装
 * @param signal - 中断シグナル
 * @returns 取得したリセットクレジット情報
 */
export async function fetchCodexResetCredits(
	session: CodexSession,
	fetchFn: FetchFn = proxiedFetch,
	signal?: AbortSignal,
): Promise<NonNullable<ProviderUsage["resetCredits"]>> {
	const response = await fetchFn(CODEX_RESET_CREDITS_URL, {
		headers: {
			authorization: `Bearer ${session.accessToken}`,
			"chatgpt-account-id": session.accountId,
			originator: "Codex Desktop",
			"openai-beta": "codex-1",
			accept: "application/json",
			...attributionHeaders(),
		},
		...(signal === undefined ? {} : { signal }),
	});
	if (!response.ok) {
		throw await oauthEndpointError(response, "codex reset credits");
	}
	const payload: unknown = await response.json();
	if (!isRecord(payload) || !Array.isArray(payload.credits)) {
		throw new Error(
			"codex reset credits: unexpected response (missing credits array)",
		);
	}
	return payload.credits.flatMap(
		(credit: unknown): NonNullable<ProviderUsage["resetCredits"]> => {
			if (!isRecord(credit)) {
				return [];
			}
			if (
				credit.status !== "available" ||
				credit.reset_type !== "codex_rate_limits"
			) {
				return [];
			}
			const grantedAt = parseResetDate(credit.granted_at);
			const expiresAt = parseResetDate(credit.expires_at);
			return [
				{
					...(typeof credit.id === "string" ? { id: credit.id } : {}),
					...(grantedAt === undefined ? {} : { grantedAt }),
					...(expiresAt === undefined ? {} : { expiresAt }),
				},
			];
		},
	);
}

/**
 * 貯めておいたリセットクレジットを 1 つ消費する
 *
 * 呼び出し元は、クレジットがまだ利用可能であることを事前に確認しておく
 *
 * @param session - Codex セッション
 * @param creditId - 消費するクレジットの ID
 * @param requestId - 重複消費を防ぐリクエスト ID
 * @param fetchFn - fetch 実装
 * @param signal - 中断シグナル
 */
export async function consumeCodexResetCredit(
	session: CodexSession,
	creditId: string,
	requestId: string,
	fetchFn: FetchFn = proxiedFetch,
	signal?: AbortSignal,
): Promise<void> {
	const response = await fetchFn(`${CODEX_RESET_CREDITS_URL}/consume`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${session.accessToken}`,
			"chatgpt-account-id": session.accountId,
			originator: "Codex Desktop",
			"openai-beta": "codex-1",
			"content-type": "application/json",
			accept: "application/json",
			...attributionHeaders(),
		},
		body: JSON.stringify({ redeem_request_id: requestId, credit_id: creditId }),
		...(signal === undefined ? {} : { signal }),
	});
	if (!response.ok) {
		throw await oauthEndpointError(response, "codex consume reset");
	}
	const payload: unknown = await response.json();
	if (!isRecord(payload) || payload.code !== "reset") {
		throw new Error(
			"Reset was not confirmed. Verify the account in Codex before retrying.",
		);
	}
}

/** wham/usage のペイロードに含まれる `rate_limit.*_window` オブジェクト 1 件（使用する部分のみ） */
interface CodexUsageWindow {
	used_percent?: number;
	// Window duration in seconds (18000 = 5 hours, 604800 = 7 days).
	limit_window_seconds?: number;
	// Unix seconds at which the window resets.
	reset_at?: number;
	// Seconds until the window resets (fallback when `reset_at` is absent).
	reset_after_seconds?: number;
}

/** 標準のウィンドウ（5 時間のセッションと 7 日間の週次期間）の秒数 */
const SESSION_WINDOW_SECONDS = 5 * 60 * 60;
const WEEKLY_WINDOW_SECONDS = 7 * 24 * 60 * 60;

// Relative tolerance of a window-length match (±5%, both ends included).
// The usage window tracker's 5-hour and weekly classification ranges
// use it too, through {@link matchesWindow}.
/**
 * wham/usage のウィンドウを、応答に記載された期間で分類する
 *
 * バックエンドが週次ウィンドウを
 * `primary_window` として返し、セカンダリーウィンドウを省くケースが確認されている
 * スロットの位置だけでは判定できないため、呼び出し元は期間がない場合に限り位置で判定する
 */

function codexWindowKind(
	window: CodexUsageWindow,
	fallback: UsageWindow["kind"],
): UsageWindow["kind"] {
	const seconds = window.limit_window_seconds;
	if (
		typeof seconds !== "number" ||
		!Number.isFinite(seconds) ||
		seconds <= 0
	) {
		return fallback;
	}
	if (matchesWindow(seconds, SESSION_WINDOW_SECONDS)) {
		return "session";
	}
	if (matchesWindow(seconds, WEEKLY_WINDOW_SECONDS)) {
		return "weekly";
	}
	return "other";
}

/** wham/usage のペイロードに含まれる `credits` オブジェクト 1 件（使用する部分のみ） */
interface CodexCreditBalance {
	has_credits?: unknown;
	unlimited?: unknown;
	balance?: unknown;
	overage_limit_reached?: unknown;
}

/**
 * 有限の十進数で表された残高だけを残す
 *
 * 空欄や数値でない値は除外する
 */
function codexCreditBalanceString(value: unknown): string | undefined {
	if (typeof value === "number" && Number.isFinite(value)) {
		return String(value);
	}
	if (typeof value !== "string") {
		return undefined;
	}
	const trimmed = value.trim();
	return trimmed.length > 0 && Number.isFinite(Number(trimmed))
		? trimmed
		: undefined;
}

/**
 * `wham/usage` の購入済みクレジットのオブジェクトを変換する
 *
 * フィールドが応答になければ undefined を返し、
 * 欠落を残高ゼロとして報告しない
 *
 * @param value - 使用量レスポンスのクレジット欄
 * @returns 解釈したクレジット残高（形式が不正なら undefined）
 */
export function codexCreditBalance(value: unknown): CreditBalance | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return undefined;
	}
	const credits = value as CodexCreditBalance;
	const balance = codexCreditBalanceString(credits.balance);
	const unlimited = credits.unlimited === true;
	const hasCredits =
		typeof credits.has_credits === "boolean"
			? credits.has_credits
			: unlimited || (balance !== undefined && Number(balance) > 0);
	if (
		typeof credits.has_credits !== "boolean" &&
		!unlimited &&
		balance === undefined &&
		credits.overage_limit_reached !== true
	) {
		return undefined;
	}
	return {
		hasCredits,
		unlimited,
		...(balance === undefined ? {} : { balance }),
		...(credits.overage_limit_reached === true
			? { overageLimitReached: true }
			: {}),
	};
}

/**
 * wham/usage のウィンドウ 1 件を {@link UsageWindow} に変換する
 *
 * 使用できなければ undefined を返す
 */
function codexUsageWindow(
	value: unknown,
	fallbackKind: UsageWindow["kind"],
): UsageWindow | undefined {
	if (typeof value !== "object" || value === null) {
		return undefined;
	}
	const window = value as CodexUsageWindow;
	if (
		typeof window.used_percent !== "number" ||
		!Number.isFinite(window.used_percent)
	) {
		return undefined;
	}
	let resetsAt: number | undefined;
	if (typeof window.reset_at === "number" && window.reset_at > 0) {
		resetsAt = window.reset_at * 1000;
	} else if (
		typeof window.reset_after_seconds === "number" &&
		window.reset_after_seconds > 0
	) {
		resetsAt = Date.now() + window.reset_after_seconds * 1000;
	}
	const durationMs =
		typeof window.limit_window_seconds === "number"
			? window.limit_window_seconds * 1000
			: undefined;
	return {
		...(durationMs !== undefined &&
		Number.isFinite(durationMs) &&
		durationMs > 0
			? { durationMs }
			: {}),
		kind: codexWindowKind(window, fallbackKind),
		usedPercent: window.used_percent,
		...(resetsAt === undefined ? {} : { resetsAt }),
	};
}

/**
 * ChatGPT バックエンドの wham/usage エンドポイントから Codex サブスクリプションの使用量を取得する
 * Codex CLI の `/status` にあるレート制限の表示もこの情報を使う
 *
 * ウィンドウの分類にはスロットではなく
 * 応答に記載された期間（`limit_window_seconds`）を使う
 *
 * バックエンドが週次ウィンドウを
 * `primary_window` として返し、セカンダリーウィンドウを省くケースが確認されているため、
 * スロット順を使うのは期間がない場合に限る
 *
 * この照会自体はレート制限の枠を消費しない
 *
 * @param session - 保存済みのセッション（ここでは更新せず、そのまま使う）
 * @param fetchFn - fetch の実装（テストで差し替え可能）
 * @param signal - RPC トランスポートから受け取る呼び出し元の中断シグナル
 * @returns 変換後の使用量スナップショット
 */
export async function fetchCodexUsage(
	session: CodexSession,
	fetchFn: FetchFn = proxiedFetch,
	signal?: AbortSignal,
): Promise<ProviderUsage> {
	const response = await fetchFn(CODEX_USAGE_URL, {
		headers: {
			authorization: `Bearer ${session.accessToken}`,
			"chatgpt-account-id": session.accountId,
			originator: "codex_cli_rs",
			accept: "application/json",
			...attributionHeaders(),
		},
		...(signal === undefined ? {} : { signal }),
	});
	if (!response.ok) {
		throw await oauthEndpointError(response, "codex usage");
	}
	const body: unknown = await response.json();
	if (!isRecord(body)) {
		throw new Error("codex usage: unexpected response (not a JSON object)");
	}
	const payload = body;
	const rateLimit = isRecord(payload.rate_limit) ? payload.rate_limit : {};
	const windows: UsageWindow[] = [];
	const primary = codexUsageWindow(rateLimit.primary_window, "session");
	const secondary = codexUsageWindow(rateLimit.secondary_window, "weekly");
	if (primary !== undefined) {
		windows.push(primary);
	}
	if (secondary !== undefined) {
		windows.push(secondary);
	}
	const credits = codexCreditBalance(payload.credits);
	return {
		supported: true,
		windows,
		...(typeof payload.plan_type === "string" && payload.plan_type.length > 0
			? { plan: payload.plan_type }
			: {}),
		...(credits === undefined ? {} : { credits }),
	};
}
