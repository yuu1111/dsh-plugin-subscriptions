// Parse the provider's shared quota windows; never infer them from equal model percentages.
import { antigravityQuotaScope } from "../../core/antigravity-model-id.js";
import { isRecord } from "../../core/is-record.js";
import type { UsageWindow } from "../../core/usage-types.js";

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
