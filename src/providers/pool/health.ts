import { LlmError, QUOTA_EXCEEDED_CODE } from "@deepseek-ai/dsh-llm";
import { ACCOUNT_SUSPENDED_CODE } from "../../core/errors.js";
import type { ProviderId } from "../../core/provider-id.js";
import { GOOGLE_ALLOWANCE_LIMIT_CODE } from "../google-ai-ultra/errors.js";

/**
 * プールメンバー 1 件を識別するレジストリキー
 *
 * @param provider - プロバイダー
 * @param account - アカウントキー
 * @param model - モデル ID
 * @returns メンバーのレジストリキー
 */
export function memberKey(
	provider: ProviderId,
	account: string,
	model: string,
): string {
	return `${provider}/${account}/${model}`;
}

/**
 * アカウント単位の失敗時に、そのアカウントの全メンバーをクールダウンさせるためのレジストリキー
 *
 * @param provider - プロバイダー
 * @param account - アカウントキー
 * @returns アカウント単位のレジストリキー
 */
export function accountKey(provider: ProviderId, account: string): string {
	return `${provider}/${account}/*`;
}

/**
 * クォータ超過やレート制限のエラーに `retry-after` がない場合の既定のクールダウン時間
 */
export const DEFAULT_QUOTA_COOLDOWN_MS = 5 * 60_000;

const MAX_ACCOUNT_QUOTA_COOLDOWN_MS = 60 * 60_000;

/**
 * 認証失敗は 1 日後に再確認する
 */
export const AUTH_COOLDOWN_MS = 24 * 60 * 60_000;

/**
 * 一時的なサーバー側の失敗には、短いクールダウンを設ける
 */
export const TRANSIENT_COOLDOWN_MS = 60_000;

/**
 * 失敗によるクールダウンの範囲
 */
export type PoolFailureScope = "member" | "account";

/**
 * メンバーが失敗した直後にプールが取る対応
 */
export type PoolFailureAction =
	| {
			action: "switch";
			cooldownMs: number;
			retryAfterMs?: number;
			reason: string;
			scope: PoolFailureScope;
	  }
	| { action: "switch"; scope?: PoolFailureScope }
	| { action: "throw" };

/**
 * クォータウィンドウがモデル別のプロバイダー
 */
const MODEL_SCOPED_QUOTA_PROVIDERS: ReadonlySet<ProviderId> = new Set([
	"claude",
	"antigravity",
]);

/**
 * アダプターが `httpLlmError` 経由で伝えた `retry-after` の値
 */
function retryAfterMs(error: LlmError): number | undefined {
	const delay = error.failure.providerRetryAfterMs;
	return delay !== undefined && Number.isFinite(delay) && delay > 0
		? delay
		: undefined;
}

function isQuotaFailure(reason: string): boolean {
	return reason === QUOTA_EXCEEDED_CODE || reason === "RATE_LIMIT";
}

/**
 * メンバーの失敗を分類する
 *
 * @param error - メンバーのアダプターのストリームが送出したエラー
 * @param provider - 失敗したメンバーのプロバイダー（クォータの範囲を決める）
 * @returns プールが取る対応
 */
export function classifyPoolFailure(
	error: unknown,
	provider: ProviderId,
): PoolFailureAction {
	if (!(error instanceof LlmError)) {
		return { action: "throw" };
	}
	switch (error.code) {
		case GOOGLE_ALLOWANCE_LIMIT_CODE: {
			const cooldownMs = retryAfterMs(error);
			return cooldownMs === undefined
				? { action: "switch", scope: "account" }
				: {
						action: "switch",
						scope: "account",
						cooldownMs,
						reason: error.code,
					};
		}
		case QUOTA_EXCEEDED_CODE:
		case "RATE_LIMIT": {
			const modelScoped = MODEL_SCOPED_QUOTA_PROVIDERS.has(provider);
			const disclosed = retryAfterMs(error) ?? DEFAULT_QUOTA_COOLDOWN_MS;
			const cooldownMs = modelScoped
				? disclosed
				: Math.min(disclosed, MAX_ACCOUNT_QUOTA_COOLDOWN_MS);
			return {
				action: "switch",
				cooldownMs,
				...(disclosed > cooldownMs ? { retryAfterMs: disclosed } : {}),
				reason: error.code,
				scope: modelScoped ? "member" : "account",
			};
		}
		case ACCOUNT_SUSPENDED_CODE:
			return {
				action: "switch",
				cooldownMs: AUTH_COOLDOWN_MS,
				reason: error.code,
				scope: "account",
			};
		case "AUTH":
		case "INVALID_CREDENTIAL":
		case "MISSING_CREDENTIAL":
			return {
				action: "switch",
				cooldownMs: AUTH_COOLDOWN_MS,
				reason: error.code,
				scope: "account",
			};
		case "SERVER":
			return {
				action: "switch",
				cooldownMs:
					(provider === "codex" ? retryAfterMs(error) : undefined) ??
					TRANSIENT_COOLDOWN_MS,
				reason: error.code,
				scope: "member",
			};
		case "TIMEOUT":
			return {
				action: "switch",
				cooldownMs: TRANSIENT_COOLDOWN_MS,
				reason: error.code,
				scope: "member",
			};
		case "EMPTY_RESPONSE":
		case "TRANSPORT":
			return { action: "switch" };
		case "HTTP_402":
		case "HTTP_404":
			return {
				action: "switch",
				cooldownMs: TRANSIENT_COOLDOWN_MS,
				reason: error.code,
				scope: "member",
			};
		default:
			return { action: "throw" };
	}
}

interface HealthRecord extends CoolingRecord {
	retryUntil: number;
	backoffUntil: number;
	recordedAt: number;
}

/**
 * レジストリキーで識別するクールダウン記録 1 件
 */
export interface CoolingRecord {
	key: string;
	unavailableUntil: number;
	reason: string;
}

/** 使用量で再判定できるアカウント単位の制限 */
interface QuotaPark {
	key: string;
	record: HealthRecord;
}

/**
 * {@link memberKey} をキーとするクールダウンのレジストリ
 */
export class PoolHealthRegistry {
	private readonly records = new Map<string, HealthRecord>();
	private enabled = true;

	setEnabled(enabled: boolean): void {
		this.enabled = enabled;
		if (!enabled) {
			this.records.clear();
		}
	}

	isMemberAvailable(
		provider: ProviderId,
		account: string,
		model: string,
	): boolean {
		const now = Date.now();
		return (
			this.isAvailable(accountKey(provider, account), now) &&
			this.isAvailable(memberKey(provider, account, model), now)
		);
	}

	isAvailable(key: string, now = Date.now()): boolean {
		return this.activeRecord(key, now) === undefined;
	}

	accountAllowanceRecovery(
		provider: ProviderId,
		account: string,
		now: number,
	): number | undefined {
		const record = this.activeRecord(accountKey(provider, account), now);
		return record?.reason === GOOGLE_ALLOWANCE_LIMIT_CODE
			? record.retryUntil
			: undefined;
	}

	private activeRecord(key: string, now: number): HealthRecord | undefined {
		const record = this.records.get(key);
		if (record !== undefined && record.unavailableUntil <= now) {
			this.records.delete(key);
			return undefined;
		}
		return record;
	}

	markUnavailable(
		key: string,
		cooldownMs: number,
		reason: string,
		retryAfterMs?: number,
	): void {
		if (!this.enabled) {
			return;
		}
		const now = Date.now();
		const until = now + cooldownMs;
		const existing = this.activeRecord(key, now);
		const accountQuota = key.endsWith("/*") && isQuotaFailure(reason);
		const priorQuota =
			existing !== undefined &&
			key.endsWith("/*") &&
			isQuotaFailure(existing.reason)
				? existing
				: undefined;
		if (
			existing !== undefined &&
			priorQuota === undefined &&
			(accountQuota || existing.unavailableUntil > until)
		) {
			return;
		}
		const prior = accountQuota ? priorQuota : undefined;
		this.records.set(key, {
			key,
			unavailableUntil: Math.max(until, prior?.unavailableUntil ?? 0),
			retryUntil: Math.max(
				now + (retryAfterMs ?? cooldownMs),
				prior?.retryUntil ?? 0,
			),
			backoffUntil: Math.max(
				retryAfterMs === undefined ? until : 0,
				prior?.backoffUntil ?? 0,
			),
			recordedAt: now,
			reason,
		});
	}

	quotaPark(
		provider: ProviderId,
		account: string,
		model: string,
	): QuotaPark | undefined {
		const now = Date.now();
		if (
			MODEL_SCOPED_QUOTA_PROVIDERS.has(provider) ||
			this.activeRecord(memberKey(provider, account, model), now) !== undefined
		) {
			return undefined;
		}
		const key = accountKey(provider, account);
		const record = this.activeRecord(key, now);
		return record !== undefined &&
			isQuotaFailure(record.reason) &&
			record.backoffUntil <= now
			? { key, record }
			: undefined;
	}

	releaseQuotaPark({ key, record }: QuotaPark): boolean {
		return this.records.get(key) === record && this.records.delete(key);
	}

	memberRecovery(
		provider: ProviderId,
		account: string,
		model: string,
		now: number,
	) {
		const accountRecord = this.activeRecord(accountKey(provider, account), now);
		const memberRecord = this.activeRecord(
			memberKey(provider, account, model),
			now,
		);
		if (accountRecord === undefined) {
			return memberRecord;
		}
		return memberRecord === undefined ||
			accountRecord.retryUntil >= memberRecord.retryUntil
			? accountRecord
			: memberRecord;
	}

	earliestRecovery(keys: ReadonlySet<string>): number | undefined {
		return this.earliestRecoveryRecord(keys)?.unavailableUntil;
	}

	earliestRecoveryRecord(
		keys: ReadonlySet<string>,
		now = Date.now(),
	): CoolingRecord | undefined {
		let earliest: CoolingRecord | undefined;
		for (const [key, record] of this.records) {
			if (record.unavailableUntil <= now) {
				this.records.delete(key);
				continue;
			}
			if (!keys.has(key)) {
				continue;
			}
			if (
				earliest === undefined ||
				record.unavailableUntil < earliest.unavailableUntil
			) {
				earliest = {
					key,
					unavailableUntil: record.unavailableUntil,
					reason: record.reason,
				};
			}
		}
		return earliest;
	}

	clear(provider: ProviderId, account: string): void {
		const prefix = `${provider}/${account}/`;
		for (const key of this.records.keys()) {
			if (key.startsWith(prefix)) {
				this.records.delete(key);
			}
		}
	}
}
