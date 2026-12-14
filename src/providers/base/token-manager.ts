import { LlmError } from "@deepseek-ai/dsh-llm";

/**
 * 更新せずにリクエストに使える、有効期限に余裕のあるセッション
 */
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
	displayName: string;
	preemptMs: number;
	load(): Promise<S | undefined>;
	save(session: S): Promise<void>;
	remove(): Promise<void>;
	refresh(session: S): Promise<S>;
	isPermanent(error: unknown): boolean;
	onRemoved(): void;
}

/**
 * プロバイダーごとにセッションの有効性を管理する
 *
 * @typeParam S - 管理するセッションの型
 */
export class TokenManager<S extends TimedSession> {
	private inflight: Promise<S> | undefined;
	private attempted: S | undefined;

	constructor(private readonly options: TokenManagerOptions<S>) {}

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
				this.options.onRemoved();
				throw new LlmError(
					`${this.options.displayName} login expired or was revoked; log in again via Settings → Subscriptions`,
					"INVALID_CREDENTIAL",
					{ cause: error },
				);
			}
			if (!forceRefresh && session.expiresAt > Date.now()) {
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
