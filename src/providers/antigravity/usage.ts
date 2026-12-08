// Parse the provider's shared quota windows; never infer them from equal model percentages.
import { LlmError } from "@deepseek-ai/dsh-llm";
import type { AntigravitySession } from "../../auth/session-types.js";
import {
	ANTIGRAVITY_QUOTA_SCOPES,
	antigravityQuotaApplies,
	antigravityQuotaScope,
} from "../../core/antigravity-model-id.js";
import type { FetchFn } from "../../core/async.js";
import { ACCOUNT_SUSPENDED_CODE } from "../../core/errors.js";
import { proxiedFetch } from "../../core/http.js";
import { isRecord } from "../../core/is-record.js";
import type { ProviderUsage, UsageWindow } from "../../core/usage-types.js";
import { isDiscoveryAborted } from "../base/catalog-cache.js";
import {
	type AntigravityModelsResponse,
	type AntigravityWireModel,
	parseModelsResponse,
} from "./catalog.js";
import type { AntigravityRuntimeConfig } from "./config.js";
import { callInternal } from "./http.js";
import { isAntigravityChatModel } from "./models.js";
import { parseLoadCodeAssist } from "./oauth.js";

function record(value: unknown): Record<string, unknown> | undefined {
	return isRecord(value) ? value : undefined;
}

/**
 * クォータの残量割合を 0 から 1 の数値へ変換する
 *
 * @param raw - 上流の残量割合(数値、または "%" 付きを含む文字列)
 * @returns 変換した割合(解釈できない場合は NaN)
 */
function parseFraction(raw: unknown): number {
	if (typeof raw === "number") {
		return raw;
	}
	if (typeof raw !== "string" || !raw.trim()) {
		return Number.NaN;
	}
	const text = raw.trim();
	return text.endsWith("%") ? Number(text.slice(0, -1)) / 100 : Number(text);
}

/**
 * バケットの説明文からウィンドウ種別を判定する
 *
 * @param bucket - 上流のバケット
 * @returns ウィンドウ種別(判定できない場合は undefined)
 */
function bucketKind(
	bucket: Record<string, unknown>,
): UsageWindow["kind"] | undefined {
	const label = [
		bucket.window,
		bucket.displayName,
		bucket.display_name,
		bucket.description,
	]
		.filter((value) => typeof value === "string")
		.join(" ")
		.toLowerCase();
	if (/week|7[ _-]?(?:day|d)\b/.test(label)) {
		return "weekly";
	}
	if (/(?:5|five)[ _-]?(?:hour|h)\b/.test(label)) {
		return "session";
	}
	return undefined;
}

/**
 * 単一のバケットを使用量ウィンドウに変換する
 *
 * @param value - 上流のバケット
 * @param scope - クォータのスコープ
 * @returns 使用量ウィンドウ(変換できない場合は undefined)
 */
function parseBucket(
	value: unknown,
	scope: NonNullable<ReturnType<typeof antigravityQuotaScope>>,
): UsageWindow | undefined {
	const bucket = record(value);
	if (!bucket) {
		return undefined;
	}
	const fraction = parseFraction(
		bucket.remainingFraction ?? bucket.remaining_fraction,
	);
	if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
		return undefined;
	}
	const kind = bucketKind(bucket);
	if (!kind) {
		return undefined;
	}
	const reset = bucket.resetTime ?? bucket.reset_time;
	const resetsAt = typeof reset === "string" ? Date.parse(reset) : Number.NaN;
	return {
		kind,
		scope,
		usedPercent: (1 - fraction) * 100,
		...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
	};
}

/**
 * Antigravity のクォータ概要を使用量ウィンドウに変換する
 *
 * @param payload - 上流のレスポンス本文
 * @returns 使用量ウィンドウの一覧
 */
export function parseAntigravityQuotaSummary(payload: unknown): UsageWindow[] {
	const groups = record(payload)?.groups;
	if (!Array.isArray(groups)) {
		return [];
	}
	const windows: UsageWindow[] = [];
	for (const value of groups) {
		const group = record(value);
		const name = group?.displayName ?? group?.display_name;
		const scope = antigravityQuotaScope(
			typeof name === "string" ? name : undefined,
		);
		if (!scope || !Array.isArray(group?.buckets)) {
			continue;
		}
		for (const bucketValue of group.buckets) {
			const window = parseBucket(bucketValue, scope);
			if (window) {
				windows.push(window);
			}
		}
	}
	return windows;
}

function resetTime(value: unknown): number | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function usageWindow(
	kind: UsageWindow["kind"],
	scope: string,
	quota: { remainingFraction?: number; resetTime?: string } | undefined,
): UsageWindow | undefined {
	const remaining = quota?.remainingFraction;
	if (typeof remaining !== "number" || !Number.isFinite(remaining)) {
		return undefined;
	}
	const resetsAt = resetTime(quota?.resetTime);
	return {
		kind,
		scope,
		usedPercent: Math.max(0, Math.min(100, (1 - remaining) * 100)),
		...(resetsAt === undefined ? {} : { resetsAt }),
	};
}

interface UsageReadContext {
	session: AntigravitySession;
	runtime: AntigravityRuntimeConfig;
	fetchFn: FetchFn;
	signal: AbortSignal | undefined;
}

/**
 * Read the shared quota summary; failures that would repeat on every call are rethrown.
 *
 * @param ctx - セッションと通信設定
 * @returns 共有クォータのウィンドウと、必要なスコープがすべて揃ったか
 */
async function readSharedWindows(
	ctx: UsageReadContext,
): Promise<{ shared: UsageWindow[]; complete: boolean }> {
	const { session, runtime, fetchFn, signal } = ctx;
	try {
		const summary = await callInternal(
			"retrieveUserQuotaSummary",
			{ project: session.projectId },
			session.accessToken,
			runtime,
			fetchFn,
			signal,
		);
		const shared = parseAntigravityQuotaSummary(summary);
		const complete = ANTIGRAVITY_QUOTA_SCOPES.slice(0, 2).every((scope) =>
			shared.some((window) => window.scope === scope),
		);
		return { shared, complete };
	} catch (error) {
		if (isDiscoveryAborted(error, signal)) {
			throw error;
		}
		// Auth, suspension and throttling failures must surface rather than
		// trigger extra requests: a disabled account answers every supplemental
		// call the same way, so falling through would only repeat the rejection.
		if (
			error instanceof LlmError &&
			[ACCOUNT_SUSPENDED_CODE, "AUTH", "RATE_LIMIT"].includes(error.code)
		) {
			throw error;
		}
		return { shared: [], complete: false };
	}
}

/**
 * Quota windows reported per model that the shared summary does not already cover.
 *
 * @param models - fetchAvailableModels の応答
 * @param shared - 共有クォータのウィンドウ
 * @returns 共有分に追加するウィンドウ
 */
function perModelWindows(
	models: AntigravityModelsResponse,
	shared: readonly UsageWindow[],
): UsageWindow[] {
	const roster = (models.agentModelSorts ?? []).flatMap((sort) =>
		(sort.groups ?? []).flatMap((group) => group.modelIds ?? []),
	);
	const selectable = roster.length ? new Set(roster) : undefined;
	const windows: UsageWindow[] = [];
	for (const [id, model] of Object.entries(models.models ?? {})) {
		if (
			model.isInternal ||
			model.disabled ||
			model.selectable === false ||
			!(selectable ? selectable.has(id) : isAntigravityChatModel(id))
		) {
			continue;
		}
		// Missing groups (notably Argon) retain their explicitly reported model quota.
		if (shared.some((window) => antigravityQuotaApplies(window.scope, id))) {
			continue;
		}
		windows.push(...modelQuotaWindows(id, model));
	}
	return windows;
}

/**
 * The ordinary and weekly quota windows one model reports.
 *
 * @param id - モデル ID
 * @param model - 取得したモデル情報
 * @returns 報告されたウィンドウ
 */
function modelQuotaWindows(
	id: string,
	model: AntigravityWireModel,
): UsageWindow[] {
	return [
		usageWindow("other", id, model.quotaInfo),
		usageWindow("weekly", id, model.weeklyQuotaInfo ?? model.weeklyQuota),
	].filter((window): window is UsageWindow => window !== undefined);
}

/**
 * Shared quota windows, supplemented by per-model windows when the summary is incomplete.
 *
 * @param ctx - セッションと通信設定
 * @returns 使用量ウィンドウの一覧
 */
async function readAntigravityWindows(
	ctx: UsageReadContext,
): Promise<UsageWindow[]> {
	const { session, runtime, fetchFn, signal } = ctx;
	const { shared, complete } = await readSharedWindows(ctx);
	if (complete) {
		return shared;
	}
	let models: AntigravityModelsResponse;
	try {
		models = parseModelsResponse(
			await callInternal(
				"fetchAvailableModels",
				{ project: session.projectId },
				session.accessToken,
				runtime,
				fetchFn,
				signal,
			),
		);
	} catch (error) {
		if (isDiscoveryAborted(error, signal) || shared.length === 0) {
			throw error;
		}
		// A missing supplemental lane must not discard valid shared quotas.
		return shared;
	}
	return [...shared, ...perModelWindows(models, shared)];
}

/**
 * Fetch plan and per-model quota windows when the upstream exposes them.
 *
 * @param session - セッション
 * @param runtime - 実行時設定
 * @param fetchFn - 通信に使う fetch 関数
 * @param signal - 中断用シグナル
 * @returns プランとクォータの使用量
 */
export async function fetchAntigravityUsage(
	session: AntigravitySession,
	runtime: AntigravityRuntimeConfig = {},
	fetchFn: FetchFn = proxiedFetch,
	signal?: AbortSignal,
): Promise<ProviderUsage> {
	const metadata = {
		ideType: "ANTIGRAVITY",
		platform: "PLATFORM_UNSPECIFIED",
		pluginType: "GEMINI",
	};
	const [windows, account] = await Promise.all([
		readAntigravityWindows({ session, runtime, fetchFn, signal }),
		callInternal(
			"loadCodeAssist",
			{ metadata },
			session.accessToken,
			runtime,
			fetchFn,
			signal,
		).then(parseLoadCodeAssist),
	]);
	const plan =
		account.paidTier?.name ??
		account.paidTier?.id ??
		account.currentTier?.name ??
		account.currentTier?.id ??
		session.plan;
	const credits = account.paidTier?.availableCredits?.[0]?.creditAmount;
	const displayPlan =
		credits === undefined
			? plan
			: `${plan ?? "Antigravity"} · ${String(credits)} credits`;
	return {
		supported: true,
		windows,
		...(displayPlan === undefined ? {} : { plan: displayPlan }),
	};
}
