/**
 * プールメンバーの状態を管理し、失敗後にどの `(provider, account, model)` のメンバーが
 * どれだけの時間クールダウンするかを記録する
 *
 * 再起動後は通常のリクエストで各メンバーを再試行するため、
 * 記録はメモリ上だけに保持し、永続化しない
 *
 * アダプターが返す安定した `LlmError` コード（`common.ts` の `httpLlmError` / `mapFetchFailure` を参照）に応じて、対応を 3 つに分ける
 * クールダウンを記録して別メンバーへ切り替えるか、記録せずに切り替えるか、例外を再送出する
 * 一時的な通信障害や空の生成結果だけではアカウントの状態を判断できないため、クールダウンを記録しない
 * リクエスト自体に原因があり、別のアカウントでも同様に失敗する場合は、例外を再送出する
 */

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
 *
 * 再ログインした場合は直ちに記録を削除する
 */
export const AUTH_COOLDOWN_MS = 24 * 60 * 60_000;

/**
 * 一時的なサーバー側の失敗には、短いクールダウンを設ける
 */
export const TRANSIENT_COOLDOWN_MS = 60_000;

/**
 * 失敗によるクールダウンの範囲
 *
 * メンバー 1 件か、アカウントのクォータ全体かを表す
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
 *
 * あるモデルがクォータを使い切っても、同じアカウントの他モデルには影響しない
 * Claude の Opus と Sonnet は別枠であり、Antigravity もモデルごとにクォータを持つ
 * Antigravity の 429 には使い切ったモデル名が含まれ、リセットまで 35 時間と通知される場合もあるが、
 * その間、同じアカウントの別の Gemini モデルをクールダウンさせてはならない
 * その他のプロバイダーはアカウント全体で使用量を計測する
 *
 * 1 メンバーが上限に達すると、
 * 同じアカウントの他メンバーも上限に達するため、アカウント全体をクールダウンさせる
 * 同じプロバイダーの別アカウントには影響しない
 */
const MODEL_SCOPED_QUOTA_PROVIDERS: ReadonlySet<ProviderId> = new Set([
	"claude",
	"antigravity",
]);

/**
 * アダプターが `httpLlmError` 経由で伝えた `retry-after` の値
 *
 * 通知された場合のみ取得できる
 */
function retryAfterMs(error: LlmError): number | undefined {
	return error.failure.providerRetryAfterMs;
}

/**
 * メンバーの失敗を分類する
 *
 * クォータ超過とレート制限ではクールダウンさせる
 * プロバイダーが `retry-after` を返した場合は、固定の推定値より正確なため、その値を使う
 * アカウント単位で計測するプロバイダーではアカウント全体を、モデル単位の場合はメンバーだけを対象にする
 * 認証情報はアカウント単位なので、認証失敗では再ログインまでアカウントをクールダウンさせる
 * サーバーエラーとタイムアウトでは、失敗したメンバーを短時間だけクールダウンさせる
 * 通信障害や空の生成結果では、クールダウンを記録せずに切り替える
 * 空の結果はリクエストに起因する場合があり、クールダウンを共有すると、そのリクエストを送っていないセッションまで止めてしまう
 * それ以外、特に CONTEXT_WINDOW_EXCEEDED と ABORTED はリクエスト側の問題として、例外をそのまま再送出する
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
			// A ToS ban is a permanent state of the account, not a credential fault
			// that a re-login clears, and retrying the same account can never succeed:
			// only a Google appeal lifts it. The pool therefore has to park it exactly
			// as it parks a rejected credential — switch away from every member of the
			// account — while the surfaced code keeps the real reason visible. The
			// cooldown deliberately stays AUTH_COOLDOWN_MS rather than something
			// longer: nothing here can tell a banned account from one whose appeal
			// succeeded, and a day-long park is already long enough that the member is
			// not retried within a session.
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
			// Codex Responses may disclose a member-local overload wait inside an SSE error.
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
			// Plan/model availability is account-shaped: another account of the
			// same subscription may still serve. A 400 that is not a context-window
			// error stays HTTP_400 and throws (the request itself is at fault).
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
 *
 * プールに利用可能なメンバーがいない場合の診断に使う
 */
export interface CoolingRecord {
	key: string;
	unavailableUntil: number;
	// The failure code that parked the member (`RATE_LIMIT`, `AUTH`, `SERVER`, …).
	reason: string;
}

/**
 * {@link memberKey} をキーとするクールダウンのレジストリ
 *
 * 期限が切れたメンバーは再び選択できる
 * バックグラウンドで動作確認はせず、次の実際のリクエストで復旧を確認する
 */
export class PoolHealthRegistry {
	private readonly records = new Map<string, HealthRecord>();

	// Whether a member may serve: neither it nor its whole account is cooling.
	isMemberAvailable(
		provider: ProviderId,
		account: string,
		model: string,
		now = Date.now(),
	): boolean {
		return (
			this.isAvailable(accountKey(provider, account), now) &&
			this.isAvailable(memberKey(provider, account, model), now)
		);
	}

	// Whether one registry key is clear right now.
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

	// Park a member for `cooldownMs`; a longer existing cooldown wins.
	markUnavailable(
		key: string,
		cooldownMs: number,
		reason: string,
		now = Date.now(),
	): void {
		const until = now + cooldownMs;
		const existing = this.records.get(key);
		if (existing !== undefined && existing.unavailableUntil > until) {
			return;
		}
		this.records.set(key, { unavailableUntil: until, reason });
	}

	// Epoch ms at which the earliest cooling record among `keys` recovers;
	// `undefined` when none of them is cooling. The registry is shared by
	// every pool, so the caller passes the keys of ITS members (member and
	// account keys alike) — an unrelated pool's cooldown must not shape this
	// pool's retry hint. Feeds the pool-exhausted error's
	// `providerRetryAfterMs`.
	earliestRecovery(
		keys: ReadonlySet<string>,
		now = Date.now(),
	): number | undefined {
		return this.earliestRecoveryRecord(keys, now)?.unavailableUntil;
	}

	// The earliest-recovering cooling record among `keys` (with the failure
	// code that parked it), or `undefined` when none of them is cooling. Lets
	// an exhausted pool say WHY its members are parked, instead of assuming a
	// rate limit.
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

	// Drop records of one provider, or of a single account when given (auth changes).
	clear(provider: ProviderId, account?: string): void {
		const prefix =
			account === undefined ? `${provider}/` : `${provider}/${account}/`;
		for (const key of this.records.keys()) {
			if (key.startsWith(prefix)) {
				this.records.delete(key);
			}
		}
	}
}
