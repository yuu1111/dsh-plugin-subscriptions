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
 * Read available banked resets. This endpoint is private and intentionally read-only.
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
 * Spend one banked reset. The caller must already have confirmed the credit is still available.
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

/** One `rate_limit.*_window` object of the wham/usage payload (subset). */
interface CodexUsageWindow {
	used_percent?: number;
	// Window duration in seconds (18000 = 5 hours, 604800 = 7 days).
	limit_window_seconds?: number;
	// Unix seconds at which the window resets.
	reset_at?: number;
	// Seconds until the window resets (fallback when `reset_at` is absent).
	reset_after_seconds?: number;
}

/** Seconds of the canonical 5-hour session and 7-day weekly windows. */
const SESSION_WINDOW_SECONDS = 5 * 60 * 60;
const WEEKLY_WINDOW_SECONDS = 7 * 24 * 60 * 60;

// Relative tolerance of a window-length match (±5%, both ends included).
// The usage window tracker's 5-hour and weekly classification ranges
// use it too, through {@link matchesWindow}.
/**
 * Classify a wham/usage window by its reported duration. The backend has been
 * observed to place the weekly lane in `primary_window` with no secondary
 * window, so slot position alone is unreliable; the caller's positional
 * fallback applies only when the duration is absent.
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

/** One `credits` object of the wham/usage payload (subset). */
interface CodexCreditBalance {
	has_credits?: unknown;
	unlimited?: unknown;
	balance?: unknown;
	overage_limit_reached?: unknown;
}

/** Keep a finite decimal balance; drop blanks and non-numeric values. */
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
 * Map the purchased-credit object from `wham/usage`. Undefined when the
 * backend omitted it, so a missing field is not reported as a zero balance.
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

/** Map one wham/usage window into a {@link UsageWindow}; undefined when unusable. */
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
 * Fetch the codex subscription usage from the ChatGPT backend wham/usage
 * endpoint (the source of the codex CLI `/status` rate-limit lines). The
 * windows are classified by their reported duration (`limit_window_seconds`)
 * rather than by slot, since the backend has been observed to report the
 * weekly lane as `primary_window` without a secondary window; slot order is
 * kept only as a fallback when the duration is absent. The lookup itself
 * consumes no rate-limit budget.
 *
 * @param session - the stored session (used as-is; never refreshed here).
 * @param fetchFn - fetch implementation (injectable for tests).
 * @param signal - caller cancellation from the RPC transport.
 * @returns the mapped usage snapshot.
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
