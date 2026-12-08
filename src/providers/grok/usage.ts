import { attributionHeaders } from "@deepseek-ai/dsh-llm";
import type { GrokSession } from "../../auth/session-types.js";
import type { FetchFn } from "../../core/async.js";
import { proxiedFetch } from "../../core/http.js";
import { isRecord } from "../../core/is-record.js";
import { oauthEndpointError } from "../../core/oauth-error.js";
import type { ProviderUsage, UsageWindow } from "../../core/usage-types.js";
import { GROK_BILLING_URL } from "./constants.js";
import { grokTierName } from "./oauth.js";
import { stringField } from "./wire.js";

/** RFC3339 timestamp → epoch ms, or undefined when absent/unparsable. */
function grokResetsAt(value: unknown): number | undefined {
	if (typeof value !== "string" || value.length === 0) {
		return undefined;
	}
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/** The billing payload subset this plugin reads (both credits-config shapes). */
interface GrokBillingConfig {
	// Included credit usage as a percentage of the allowance (0–100; newer shape).
	creditUsagePercent?: number;
	// Current usage period; `type` is e.g. `USAGE_PERIOD_TYPE_WEEKLY`, `end` the reset time.
	currentPeriod?: { type?: string; start?: string; end?: string };
	// Deprecated shape: included credit budget in USD cents.
	monthlyLimit?: { val?: number };
	// Deprecated shape: credits used this period in USD cents.
	used?: { val?: number };
	// Deprecated shape: RFC3339 end of the billing period.
	billingPeriodEnd?: string;
}

function valField(value: unknown): { val?: number } | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	return typeof value.val === "number" ? { val: value.val } : {};
}

/** Keep only the billing fields that arrived with their expected type. */
function parseBillingConfig(value: unknown): GrokBillingConfig {
	if (!isRecord(value)) {
		return {};
	}
	const period = isRecord(value.currentPeriod)
		? {
				...stringField(value.currentPeriod, "type"),
				...stringField(value.currentPeriod, "start"),
				...stringField(value.currentPeriod, "end"),
			}
		: undefined;
	const monthlyLimit = valField(value.monthlyLimit);
	const used = valField(value.used);
	return {
		...(typeof value.creditUsagePercent === "number"
			? { creditUsagePercent: value.creditUsagePercent }
			: {}),
		...(period === undefined ? {} : { currentPeriod: period }),
		...(monthlyLimit === undefined ? {} : { monthlyLimit }),
		...(used === undefined ? {} : { used }),
		...(typeof value.billingPeriodEnd === "string"
			? { billingPeriodEnd: value.billingPeriodEnd }
			: {}),
	};
}

/**
 * 課金設定の現在期間またはクレジット使用率から使用量の窓を作る
 *
 * @param config - 解析済みの課金設定
 * @returns 使用量の窓
 */
function grokCreditWindow(config: GrokBillingConfig): UsageWindow {
	const kind: UsageWindow["kind"] =
		config.currentPeriod?.type === "USAGE_PERIOD_TYPE_WEEKLY"
			? "weekly"
			: "other";
	const resetsAt = grokResetsAt(config.currentPeriod?.end);
	const usedPercent =
		typeof config.creditUsagePercent === "number" &&
		Number.isFinite(config.creditUsagePercent)
			? config.creditUsagePercent
			: 0;
	const start = grokResetsAt(config.currentPeriod?.start);
	return {
		kind,
		usedPercent,
		...(start !== undefined && resetsAt !== undefined && resetsAt > start
			? { durationMs: resetsAt - start }
			: {}),
		...(resetsAt === undefined ? {} : { resetsAt }),
	};
}

/**
 * 従来形式の月次上限と使用額から使用量の窓を作る
 *
 * @param config - 解析済みの課金設定
 * @param monthlyLimit - 月次上限(正の値)
 * @returns 使用量の窓
 */
function grokLegacyWindow(
	config: GrokBillingConfig,
	monthlyLimit: number,
): UsageWindow {
	const used = typeof config.used?.val === "number" ? config.used.val : 0;
	const resetsAt = grokResetsAt(config.billingPeriodEnd);
	return {
		kind: "other",
		usedPercent: (used / monthlyLimit) * 100,
		...(resetsAt === undefined ? {} : { resetsAt }),
	};
}

/**
 * 課金設定の形式に応じて使用量の窓を作る
 *
 * @param config - 解析済みの課金設定
 * @returns 使用量の窓(情報がなければ空)
 */
function grokUsageWindows(config: GrokBillingConfig): UsageWindow[] {
	const hasCreditUsage =
		typeof config.creditUsagePercent === "number" &&
		Number.isFinite(config.creditUsagePercent);
	if (config.currentPeriod || hasCreditUsage) {
		return [grokCreditWindow(config)];
	}
	const monthlyLimit = config.monthlyLimit?.val;
	if (typeof monthlyLimit === "number" && monthlyLimit > 0) {
		return [grokLegacyWindow(config, monthlyLimit)];
	}
	return [];
}

/**
 * Fetch the grok subscription usage from the Grok Build CLI chat proxy. The
 * newer credits config carries a ready-made percentage plus the current
 * (typically weekly) period; the legacy shape carries cent-valued
 * `monthlyLimit`/`used`, from which the percentage is derived.
 *
 * @param session - the stored session (used as-is; never refreshed here).
 * @param fetchFn - fetch implementation (injectable for tests).
 * @param signal - caller cancellation from the RPC transport.
 * @returns the mapped usage snapshot.
 */
export async function fetchGrokUsage(
	session: GrokSession,
	fetchFn: FetchFn = proxiedFetch,
	signal?: AbortSignal,
): Promise<ProviderUsage> {
	const response = await fetchFn(GROK_BILLING_URL, {
		headers: {
			authorization: `Bearer ${session.accessToken}`,
			// The proxy only honors bearer tokens presented as the Grok CLI.
			"x-xai-token-auth": "xai-grok-cli",
			accept: "application/json",
			...attributionHeaders(),
		},
		...(signal === undefined ? {} : { signal }),
	});
	if (!response.ok) {
		throw await oauthEndpointError(response, "grok billing");
	}
	const payload: unknown = await response.json();
	if (!isRecord(payload)) {
		throw new Error("grok billing: unexpected response (not a JSON object)");
	}
	const windows = grokUsageWindows(parseBillingConfig(payload.config));
	// The upstream billing response rarely carries `subscriptionTier` (the CLI
	// enriches it locally from its settings cache), so the access token's
	// `tier` claim is the working fallback.
	const plan =
		typeof payload.subscriptionTier === "string" &&
		payload.subscriptionTier.length > 0
			? payload.subscriptionTier
			: grokTierName(session.accessToken);
	return {
		supported: true,
		windows,
		...(plan === undefined ? {} : { plan }),
	};
}
