/**
 * プロバイダーごとにセッションの有効性を管理する TokenManager
 * 同じプロバイダーへの同時更新では処理中の Promise を共有するため、ローテーションするリフレッシュトークンを二重に使わない
 */

import { LlmError } from "@deepseek-ai/dsh-llm";

/** 更新せずにリクエストに使える、有効期限に余裕のあるセッション */
interface TimedSession {
	accessToken: string;
	refreshToken: string;
	expiresAt: number;
}

/**
 * トークンマネージャーに必要なプロバイダー側のフック
 *
 * @typeParam S - 管理するセッションの型
 */
export interface TokenManagerOptions<S extends TimedSession> {
	// Human-readable provider name for error messages.
	displayName: string;
	// Refresh this long before `expiresAt`.
	preemptMs: number;
	load(): Promise<S | undefined>;
	save(session: S): Promise<void>;
	remove(): Promise<void>;
	// Perform the provider's refresh-token grant.
	refresh(session: S): Promise<S>;
	// Whether a refresh failure is permanent (re-login required).
	isPermanent(error: unknown): boolean;
	// Called after a permanent refresh failure deleted the stored session.
	onRemoved?(): void;
}

/**
 * プロバイダーごとにセッションの有効性を管理する
 *
 * 保存済みのセッションを読み込み、
 * 期限前の更新期間に入った場合は先回りして、401 を受けた場合はその時点で更新する
 * 同時更新では処理中の Promise を共有する
 *
 * 回復不能な更新エラーでは保存済みのセッションを削除し、
 * 再ログインを案内する `INVALID_CREDENTIAL` を返す
 *
 * 一時的な失敗では、まだ有効なトークンを使う
 *
 * @typeParam S - 管理するセッションの型
 */
export class TokenManager<S extends TimedSession> {
	private inflight: Promise<S> | undefined;
	// The session whose refresh token the in-flight refresh is spending.
	private attempted: S | undefined;

	constructor(private readonly options: TokenManagerOptions<S>) {}

	// Read the stored session without any refresh side effect. Catalog queries
	// (`listModels`) use this to decide whether the provider is logged in.
	// @returns the stored session, or `undefined` when logged out.
	peek(): Promise<S | undefined> {
		return this.options.load();
	}

	// Whether a session is currently stored (cheap; never refreshes).
	// @returns true when logged in.
	async hasSession(): Promise<boolean> {
		return (await this.options.load()) !== undefined;
	}

	// Resolve a usable session, refreshing proactively or on demand.
	// @param forceRefresh - refresh regardless of expiry (used after a 401).
	// @returns the persisted session to send.
	// @throws LlmError MISSING_CREDENTIAL when logged out, INVALID_CREDENTIAL
	//   when the refresh grant is permanently rejected.
	async session(forceRefresh = false): Promise<S> {
		const session = await this.options.load();
		if (session === undefined) {
			throw new LlmError(
				`dsh-plugin-subscriptions: not logged in to ${this.options.displayName}; ` +
					"log in via Settings → Subscriptions in the dsh web app",
				"MISSING_CREDENTIAL",
			);
		}
		if (
			!forceRefresh &&
			session.expiresAt - Date.now() > this.options.preemptMs
		) {
			return session;
		}
		this.inflight ??= this.doRefresh(session).finally(() => {
			this.inflight = undefined;
		});
		try {
			return await this.inflight;
		} catch (error) {
			if (this.options.isPermanent(error)) {
				// A re-login may have landed while this refresh was failing: its
				// session carries a different refresh token, and deleting it would
				// log out an account that just signed in. Serve it instead.
				const attempted = this.attempted;
				const stored = await this.options.load();
				if (
					stored !== undefined &&
					attempted !== undefined &&
					stored.refreshToken !== attempted.refreshToken
				) {
					return stored;
				}
				await this.options.remove();
				this.options.onRemoved?.();
				throw new LlmError(
					`${this.options.displayName} login expired or was revoked; log in again via Settings → Subscriptions`,
					"INVALID_CREDENTIAL",
					{ cause: error },
				);
			}
			if (!forceRefresh && session.expiresAt > Date.now()) {
				// Transient refresh failure with a still-valid token: use it.
				return session;
			}
			throw error instanceof LlmError
				? error
				: new LlmError(
						`${this.options.displayName} token refresh failed`,
						"AUTH",
						{ cause: error },
					);
		}
	}

	private async doRefresh(session: S): Promise<S> {
		// A concurrent caller may have refreshed while this one waited: re-read
		// the store and skip the round trip when the stored session is fresh.
		const current = await this.options.load();
		if (
			current !== undefined &&
			current.accessToken !== session.accessToken &&
			current.expiresAt - Date.now() > this.options.preemptMs
		) {
			return current;
		}
		const attempted = current ?? session;
		this.attempted = attempted;
		const next = await this.options.refresh(attempted);
		await this.options.save(next);
		return next;
	}
}
