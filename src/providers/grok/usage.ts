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

/**
 * RFC3339 形式のタイムスタンプをエポックミリ秒に変換する
 *
 * 値がないか解析できなければ undefined を返す
 */
function grokResetsAt(value: unknown): number | undefined {
	if (typeof value !== "string" || value.length === 0) {
		return undefined;
	}
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Grok Build のクレジット使用率と現在の集計期間
 */
interface GrokCreditConfig {
	creditUsagePercent?: number;
	currentPeriod?: { type?: string; start?: string; end?: string };
}

function parseCreditConfig(value: Record<string, unknown>): GrokCreditConfig {
	const period = isRecord(value.currentPeriod)
		? {
				...stringField(value.currentPeriod, "type"),
				...stringField(value.currentPeriod, "start"),
				...stringField(value.currentPeriod, "end"),
			}
		: undefined;
	return {
		...(typeof value.creditUsagePercent === "number" &&
		Number.isFinite(value.creditUsagePercent)
			? { creditUsagePercent: value.creditUsagePercent }
			: {}),
		...(period === undefined ? {} : { currentPeriod: period }),
	};
}

/**
 * Grok Build のクレジット設定から使用量ウィンドウを作る
 *
 * @param config - 解析済みのクレジット設定
 * @returns 使用量ウィンドウ
 */
function grokCreditWindow(config: GrokCreditConfig): UsageWindow {
	const kind: UsageWindow["kind"] =
		config.currentPeriod?.type === "USAGE_PERIOD_TYPE_WEEKLY"
			? "weekly"
			: "other";
	const resetsAt = grokResetsAt(config.currentPeriod?.end);
	const start = grokResetsAt(config.currentPeriod?.start);
	return {
		kind,
		usedPercent: config.creditUsagePercent ?? 0,
		...(start !== undefined && resetsAt !== undefined && resetsAt > start
			? { durationMs: resetsAt - start }
			: {}),
		...(resetsAt === undefined ? {} : { resetsAt }),
	};
}

/**
 * Grok Build の旧月次課金形式を使用量ウィンドウに変換する
 *
 * @param config - Grok の課金応答に含まれる未加工の設定
 * @returns 月次上限が有効なら使用量ウィンドウ、なければ undefined
 */
function legacyGrokMonthlyWindow(
	config: Record<string, unknown>,
): UsageWindow | undefined {
	const monthlyLimit = isRecord(config.monthlyLimit)
		? config.monthlyLimit.val
		: undefined;
	if (!(typeof monthlyLimit === "number" && monthlyLimit > 0)) {
		return undefined;
	}
	const used = isRecord(config.used) ? config.used.val : undefined;
	const resetsAt = grokResetsAt(config.billingPeriodEnd);
	return {
		kind: "other",
		usedPercent: ((typeof used === "number" ? used : 0) / monthlyLimit) * 100,
		...(resetsAt === undefined ? {} : { resetsAt }),
	};
}

/**
 * Grok Build が旧月次課金形式も返すため、新形式の項目がないときだけ旧形式を読む
 *
 * @param config - Grok の課金応答に含まれる未加工の設定
 * @returns 使用量ウィンドウの一覧
 */
function grokUsageWindows(config: unknown): UsageWindow[] {
	if (!isRecord(config)) {
		return [];
	}
	const credits = parseCreditConfig(config);
	if (
		credits.currentPeriod !== undefined ||
		credits.creditUsagePercent !== undefined
	) {
		return [grokCreditWindow(credits)];
	}
	const legacy = legacyGrokMonthlyWindow(config);
	return legacy === undefined ? [] : [legacy];
}

/**
 * Grok Build CLI のチャットプロキシから Grok サブスクリプションの使用量を取得する
 *
 * @param session - 保存済みのセッション（ここでは更新せず、そのまま使う）
 * @param fetchFn - fetch の実装（テストで差し替え可能）
 * @param signal - RPC トランスポートから受け取る呼び出し元の中断シグナル
 * @returns 変換後の使用量スナップショット
 */
export async function fetchGrokUsage(
	session: GrokSession,
	fetchFn: FetchFn = proxiedFetch,
	signal?: AbortSignal,
): Promise<ProviderUsage> {
	const response = await fetchFn(GROK_BILLING_URL, {
		headers: {
			authorization: `Bearer ${session.accessToken}`,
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
	const windows = grokUsageWindows(payload.config);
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
