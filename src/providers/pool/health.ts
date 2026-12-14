import { LlmError, QUOTA_EXCEEDED_CODE } from "@deepseek-ai/dsh-llm";
import { ACCOUNT_SUSPENDED_CODE } from "../../core/errors.js";
import type { ProviderId } from "../../core/provider-id.js";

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
			reason: string;
			scope: PoolFailureScope;
	  }
	| { action: "switch" }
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
	return error.failure.providerRetryAfterMs;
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
		case QUOTA_EXCEEDED_CODE:
		case "RATE_LIMIT":
			return {
				action: "switch",
				cooldownMs: retryAfterMs(error) ?? DEFAULT_QUOTA_COOLDOWN_MS,
				reason: error.code,
				scope: MODEL_SCOPED_QUOTA_PROVIDERS.has(provider)
					? "member"
					: "account",
			};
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

interface HealthRecord {
	unavailableUntil: number;
	reason: string;
}

/**
 * レジストリキーで識別するクールダウン記録 1 件
 */
export interface CoolingRecord {
	key: string;
	unavailableUntil: number;
	reason: string;
}

/**
 * {@link memberKey} をキーとするクールダウンのレジストリ
 */
export class PoolHealthRegistry {
	private readonly records = new Map<string, HealthRecord>();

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
		const record = this.records.get(key);
		if (record === undefined) {
			return true;
		}
		if (record.unavailableUntil <= now) {
			this.records.delete(key);
			return true;
		}
		return false;
	}

	markUnavailable(key: string, cooldownMs: number, reason: string): void {
		const until = Date.now() + cooldownMs;
		const existing = this.records.get(key);
		if (existing !== undefined && existing.unavailableUntil > until) {
			return;
		}
		this.records.set(key, { unavailableUntil: until, reason });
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
