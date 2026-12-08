import type { ClaudeSession } from "../../auth/session-types.js";
import type { FetchFn } from "../../core/async.js";
import { proxiedFetch } from "../../core/http.js";
import { isRecord } from "../../core/is-record.js";
import { oauthEndpointError } from "../../core/oauth-error.js";
import type { ProviderUsage, UsageWindow } from "../../core/usage-types.js";
import { claudeCliUserAgent, localClaudeCliVersion } from "./cli-identity.js";
import { CLAUDE_USAGE_URL } from "./constants.js";

/** RFC3339 `resets_at` value → epoch ms, or undefined when absent/unparsable. */
function claudeResetsAt(value: unknown): number | undefined {
	if (typeof value !== "string" || value.length === 0) {
		return undefined;
	}
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/** Map one legacy `{utilization, resets_at}` bucket; undefined when null or unusable. */
function claudeLegacyWindow(
	value: unknown,
	kind: "session" | "weekly",
	scope?: string,
): UsageWindow | undefined {
	if (typeof value !== "object" || value === null) {
		return undefined;
	}
	const bucket = value as { utilization?: number; resets_at?: string };
	if (
		typeof bucket.utilization !== "number" ||
		!Number.isFinite(bucket.utilization)
	) {
		return undefined;
	}
	const resetsAt = claudeResetsAt(bucket.resets_at);
	return {
		kind,
		...(scope === undefined ? {} : { scope }),
		usedPercent: bucket.utilization,
		durationMs: kind === "session" ? 5 * 3600_000 : 7 * 24 * 3600_000,
		...(resetsAt === undefined ? {} : { resetsAt }),
	};
}

/** One entry of the modern `limits` array (subset). */
interface ClaudeLimitEntry {
	kind?: string;
	percent?: number;
	resets_at?: string;
	scope?: { model?: { display_name?: string } };
}

/** Map the modern `limits` array; empty when absent or carrying nothing usable. */
function claudeLimitsWindows(value: unknown): UsageWindow[] {
	if (!Array.isArray(value)) {
		return [];
	}
	const windows: UsageWindow[] = [];
	for (const raw of value) {
		const window = claudeLimitWindow(raw);
		if (window !== undefined) {
			windows.push(window);
		}
	}
	return windows;
}

/**
 * Claude の limits 配列の 1 要素を使用量ウィンドウへ変換する
 *
 * @param raw - 信頼できない limits の要素
 * @returns 変換したウィンドウ、利用できない要素は undefined
 */
function claudeLimitWindow(raw: unknown): UsageWindow | undefined {
	if (typeof raw !== "object" || raw === null) {
		return undefined;
	}
	const entry = raw as ClaudeLimitEntry;
	if (typeof entry.percent !== "number" || !Number.isFinite(entry.percent)) {
		return undefined;
	}
	const kind = claudeLimitKind(entry.kind);
	const scope = entry.scope?.model?.display_name;
	const resetsAt = claudeResetsAt(entry.resets_at);
	return {
		kind,
		...(typeof scope === "string" && scope.length > 0 ? { scope } : {}),
		usedPercent: entry.percent,
		...(kind === "weekly" ? { durationMs: 7 * 24 * 3600_000 } : {}),
		...(resetsAt === undefined ? {} : { resetsAt }),
	};
}

/**
 * limits 要素の種別をウィンドウ種別へ対応づける
 *
 * @param kind - limits 要素の kind
 * @returns ウィンドウ種別
 */
function claudeLimitKind(kind: string | undefined): UsageWindow["kind"] {
	if (kind === "session") {
		return "session";
	}
	if (kind === "weekly_all" || kind === "weekly_scoped") {
		return "weekly";
	}
	return "other";
}

/**
 * Fetch the claude subscription usage from the OAuth usage endpoint (the
 * source of Claude Code's `/usage` screen). Newer responses carry a
 * structured `limits` array; older ones the flat `five_hour`/`seven_day*`
 * buckets — both shapes are read, the array winning when it has entries.
 *
 * @param session - the stored session (used as-is; never refreshed here).
 * @param fetchFn - fetch implementation (injectable for tests).
 * @param signal - caller cancellation from the RPC transport.
 * @param cliVersion - resolves the Claude Code version to present; defaults to the local floor.
 * @returns the mapped usage snapshot.
 */
export async function fetchClaudeUsage(
	session: ClaudeSession,
	fetchFn: FetchFn = proxiedFetch,
	signal?: AbortSignal,
	cliVersion: () => Promise<string> = localClaudeCliVersion,
): Promise<ProviderUsage> {
	const userAgent = claudeCliUserAgent(await cliVersion());
	const response = await fetchFn(CLAUDE_USAGE_URL, {
		headers: {
			authorization: `Bearer ${session.accessToken}`,
			"anthropic-beta": "oauth-2025-04-20",
			// Unrecognized clients are aggressively rate-limited on this endpoint,
			// so it presents as the CLI like every other subscription request.
			"user-agent": userAgent,
			accept: "application/json",
		},
		...(signal === undefined ? {} : { signal }),
	});
	if (!response.ok) {
		throw await oauthEndpointError(response, "claude usage");
	}
	const payload: unknown = await response.json();
	if (!isRecord(payload)) {
		throw new Error("claude usage endpoint returned an invalid payload");
	}
	const modern = claudeLimitsWindows(payload.limits);
	if (modern.length > 0) {
		return { supported: true, windows: modern };
	}
	const windows: UsageWindow[] = [];
	const legacy = [
		claudeLegacyWindow(payload.five_hour, "session"),
		claudeLegacyWindow(payload.seven_day, "weekly"),
		claudeLegacyWindow(payload.seven_day_opus, "weekly", "Opus"),
		claudeLegacyWindow(payload.seven_day_sonnet, "weekly", "Sonnet"),
	];
	for (const window of legacy) {
		if (window !== undefined) {
			windows.push(window);
		}
	}
	return { supported: true, windows };
}
