import type {
	GenerateOptions,
	LlmModelInfo,
	LlmResolvedModelInfo,
	StreamChunk,
} from "@deepseek-ai/dsh-llm";
import { type LlmAdapter, LlmError } from "@deepseek-ai/dsh-llm";
import type { AccountEntry } from "../../auth/session-types.js";
import {
	deleteAccountSession,
	deleteMatchingAccountSession,
	getAccountSession,
	listAccounts,
	resolveAccountKey,
	saveAccountSession,
	updateMatchingAccountSession,
} from "../../auth/store.js";
import { DISCOVERY_TIMEOUT_MS, withTimeout } from "../../core/async.js";
import { defined } from "../../core/defined.js";
import type { ProviderId } from "../../core/provider-id.js";
import type { TokenManagerOptions } from "./token-manager.js";
import { TokenManager } from "./token-manager.js";

/**
 * トークンマネージャーに必要なセッションの最小構造（`common.ts` と同じ形）
 */
interface TimedSession {
	accessToken: string;
	refreshToken: string;
	expiresAt: number;
}

/**
 * 名前で指定したアカウントを使ってストリーミングできるアダプター
 */
export interface AccountAwareAdapter
	extends Pick<
		LlmAdapter,
		"providerInfo" | "providerRetryPolicy" | "listModels" | "resolveModel"
	> {
	streamAccount(
		options: GenerateOptions,
		account: string,
	): AsyncIterable<StreamChunk>;
	listOwnModels(
		provider: string,
		account: string | undefined,
		signal: AbortSignal | undefined,
		preferCached: boolean,
	): Promise<readonly LlmModelInfo[]>;
	lastKnownOwnModels?(
		provider: string,
		account: string,
	): Promise<readonly LlmModelInfo[] | undefined>;
	resolveOwnModel(
		provider: string,
		model: string,
		account?: string,
	): Promise<LlmResolvedModelInfo>;
	clearAccountCatalog(account?: string): void;
}

/**
 * プロバイダーが提示した場合に使うカタログの並び順（Codex の `priority`）
 */
function catalogPriority(model: LlmModelInfo): number {
	const ranked = model as LlmModelInfo & { priority?: number };
	return typeof ranked.priority === "number"
		? ranked.priority
		: Number.MAX_SAFE_INTEGER;
}

/**
 * アカウント別のカタログを統合し、モデル ID ごとに最初の項目を残す
 *
 * @param accounts - 対象アカウント
 * @param listOne - 1 アカウントのカタログを取得する関数
 * @param caller - 呼び出し元の中断シグナル
 * @returns 統合したモデル一覧
 */
export async function unionAccountCatalogs(
	accounts: readonly string[],
	listOne: (
		account: string,
		signal: AbortSignal,
	) => Promise<readonly LlmModelInfo[]>,
	caller: AbortSignal | undefined,
): Promise<LlmModelInfo[]> {
	const catalogs = await Promise.all(
		accounts.map(async (account) => {
			try {
				const models = await withTimeout(
					(timeoutSignal) =>
						listOne(
							account,
							caller === undefined
								? timeoutSignal
								: AbortSignal.any([timeoutSignal, caller]),
						),
					DISCOVERY_TIMEOUT_MS,
				);
				return models ?? [];
			} catch (error: unknown) {
				if (caller?.aborted === true) {
					throw error;
				}
				return [];
			}
		}),
	);
	const seen = new Set<string>();
	const models: LlmModelInfo[] = [];
	for (const catalog of catalogs) {
		for (const model of catalog) {
			if (seen.has(model.id)) {
				continue;
			}
			seen.add(model.id);
			models.push(model);
		}
	}
	models.sort((left, right) => catalogPriority(left) - catalogPriority(right));
	return models;
}

/**
 * アカウント別トークン管理の設定
 *
 * @typeParam S - セッションの型
 */
export interface AccountTokenManagerOptions<S extends TimedSession> {
	provider: ProviderId;
	displayName: string;
	makeOptions: () => Omit<
		TokenManagerOptions<S>,
		"load" | "save" | "remove" | "onRemoved" | "displayName"
	>;
	onAccountRemoved: (account: string) => void;
	sameGrant?(current: S, attempted: S): boolean;
}

/**
 * アカウントごとにトークンマネージャーを束ねる管理クラス
 *
 * @typeParam S - セッションの型
 */
export class AccountTokenManager<S extends TimedSession> {
	private readonly managers = new Map<string, TokenManager<S>>();

	constructor(private readonly options: AccountTokenManagerOptions<S>) {}

	list(): Promise<AccountEntry<S>[]> {
		return listAccounts(this.options.provider) as Promise<AccountEntry<S>[]>;
	}

	async defaultAccount(): Promise<string | undefined> {
		return (await this.list())[0]?.key;
	}

	async session(account?: string, forceRefresh = false): Promise<S> {
		const requested = account ?? (await this.defaultAccount());
		if (requested === undefined) {
			throw this.missingCredential();
		}
		const key = await this.resolveAccount(requested);
		return this.tokensFor(key).session(forceRefresh);
	}

	resolveAccount(account: string): Promise<string> {
		return resolveAccountKey(this.options.provider, account);
	}

	async peek(account: string): Promise<S | undefined> {
		return getAccountSession(
			this.options.provider,
			await this.resolveAccount(account),
		) as Promise<S | undefined>;
	}

	async hasSession(account: string): Promise<boolean> {
		return (await this.peek(account)) !== undefined;
	}

	private tokensFor(account: string): TokenManager<S> {
		let manager = this.managers.get(account);
		if (manager === undefined) {
			const { provider } = this.options;
			const matches = this.options.sameGrant;
			let boundAccount = account;
			manager = new TokenManager<S>({
				displayName: this.options.displayName,
				...this.options.makeOptions(),
				load: () =>
					getAccountSession(provider, boundAccount) as Promise<S | undefined>,
				save: async (session) => {
					await saveAccountSession(provider, boundAccount, session as never);
					const canonical = await this.resolveAccount(boundAccount);
					if (canonical !== boundAccount) {
						this.managers.set(
							canonical,
							defined(manager, "manager is missing"),
						);
						if (this.managers.get(boundAccount) === manager) {
							this.managers.delete(boundAccount);
						}
						boundAccount = canonical;
					}
				},
				remove: () => deleteAccountSession(provider, boundAccount),
				...(matches === undefined
					? {}
					: {
							saveIfCurrent: (session: S, attempted: S) =>
								updateMatchingAccountSession(
									provider,
									boundAccount,
									session as never,
									(current) => matches(current as S, attempted),
								),
							removeIfCurrent: (attempted: S) =>
								deleteMatchingAccountSession(
									provider,
									boundAccount,
									(current) => matches(current as S, attempted),
								),
						}),
				onRemoved: () => {
					this.options.onAccountRemoved(boundAccount);
				},
			});
			this.managers.set(account, manager);
		}
		return manager;
	}

	private missingCredential(): LlmError {
		return new LlmError(
			`dsh-plugin-subscriptions: not logged in to ${this.options.displayName}; ` +
				"log in via Settings → Subscriptions in the dsh web app",
			"MISSING_CREDENTIAL",
		);
	}
}
