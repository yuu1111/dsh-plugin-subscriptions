// Account scheduling shared by image generation and editing, independent of chat catalogs/quota.
import { LlmError } from "@deepseek-ai/dsh-llm";
import { ACCOUNT_SUSPENDED_CODE, httpLlmError } from "../../core/errors.js";
import type { RateLimitResetReader } from "../../core/rate-limit.js";
import type { AccountTokenManager } from "../base/accounts.js";
import {
	AUTH_COOLDOWN_MS,
	DEFAULT_QUOTA_COOLDOWN_MS,
	memberKey,
	PoolHealthRegistry,
	TRANSIENT_COOLDOWN_MS,
} from "./health.js";

type ImageProvider = "codex" | "grok";

interface ImageSession {
	accessToken: string;
	refreshToken: string;
	expiresAt: number;
}

/**
 * 画像アカウント選択リクエスト
 *
 * @typeParam S - 画像セッションの型
 */
export interface ImageAccountRequest<S extends ImageSession> {
	provider: ImageProvider;
	tokens: AccountTokenManager<S>;
	signal: AbortSignal;
	// Session object identity provides bounded-lifetime affinity, also across generate/edit.
	owner?: object | undefined;
	rateLimitReset: RateLimitResetReader;
	send: (session: S) => Promise<Response>;
}

const AUTH_CODES: readonly string[] = [
	ACCOUNT_SUSPENDED_CODE,
	"AUTH",
	"INVALID_CREDENTIAL",
	"MISSING_CREDENTIAL",
];

const SWITCHABLE_CODES: readonly string[] = [
	...AUTH_CODES,
	"RATE_LIMIT",
	"HTTP_402",
	"HTTP_404",
];

/**
 * 失敗したアカウントを休ませる時間を決める
 *
 * @param failure - アカウントが返した失敗
 * @returns クールダウンのミリ秒
 */
function cooldownFor(failure: LlmError): number {
	const retryAfter = failure.failure.providerRetryAfterMs;
	if (retryAfter !== undefined) {
		return retryAfter;
	}
	if (failure.code === "RATE_LIMIT") {
		return DEFAULT_QUOTA_COOLDOWN_MS;
	}
	return AUTH_CODES.includes(failure.code)
		? AUTH_COOLDOWN_MS
		: TRANSIENT_COOLDOWN_MS;
}

/**
 * 応答が 401 のときだけセッションを更新して 1 度再送する
 *
 * @param request - 画像アカウント選択リクエスト
 * @param account - 送信先アカウントのキー
 * @typeParam S - 画像セッションの型
 * @returns 最終的な応答
 */
async function sendWithRefresh<S extends ImageSession>(
	request: ImageAccountRequest<S>,
	account: string,
): Promise<Response> {
	const { tokens, signal, send } = request;
	let session = await tokens.session(account);
	signal.throwIfAborted();
	let response = await send(session);
	// Only a definitive unauthorized rejection permits retrying this account.
	if (response.status === 401) {
		await response.body?.cancel();
		session = await tokens.session(account, true);
		signal.throwIfAborted();
		response = await send(session);
	}
	signal.throwIfAborted();
	return response;
}

/**
 * 画像生成用のアカウントプール
 */
export class ImageAccountPool {
	// Deliberately separate from chat health: image quotas/entitlements need not match chat.
	private readonly health = new PoolHealthRegistry();
	private sticky = new WeakMap<object, Map<ImageProvider, string>>();

	constructor(
		private readonly options: {
			enabled?: boolean;
			onWarn?: (message: string) => void;
		} = {},
	) {}

	// Login/logout clears cooling image members and stale session affinity.
	clear(provider: ImageProvider, account?: string): void {
		this.health.clear(provider, account);
		this.sticky = new WeakMap();
	}

	async request<S extends ImageSession>(
		request: ImageAccountRequest<S>,
	): Promise<Response> {
		const { provider, tokens, signal, owner } = request;
		signal.throwIfAborted();
		const accounts = await tokens.list();
		if (accounts.length === 0) {
			await tokens.session(); // standard provider-specific login hint
			throw new LlmError(
				"image_generate: no image account is logged in",
				"MISSING_CREDENTIAL",
			);
		}
		const pooling = this.options.enabled !== false;
		const members = (pooling ? accounts : accounts.slice(0, 1)).map(
			(entry) => entry.key,
		);
		const ordered = this.orderAccounts(provider, owner, members, pooling);
		let lastError: unknown;
		for (const account of ordered) {
			signal.throwIfAborted();
			const key = memberKey(provider, account, "images");
			if (pooling && !this.health.isAvailable(key)) {
				continue;
			}
			const outcome = await this.attempt(request, account, pooling);
			if (!(outcome instanceof LlmError)) {
				return outcome;
			}
			if (!pooling) {
				throw outcome;
			}
			this.health.markUnavailable(key, cooldownFor(outcome), outcome.code);
			this.options.onWarn?.(
				`image pool ${provider}: account ${members.indexOf(account) + 1}/${members.length} rejected (${outcome.code}); checking remaining accounts`,
			);
			lastError = outcome;
		}
		if (lastError !== undefined) {
			throw lastError;
		}
		const recovery = this.health.earliestRecovery(
			new Set(members.map((account) => memberKey(provider, account, "images"))),
		);
		throw new LlmError(
			`image_generate: all ${provider} image accounts are cooling down`,
			"RATE_LIMIT",
			recovery === undefined
				? {}
				: { providerRetryAfterMs: Math.max(0, recovery - Date.now()) },
		);
	}

	private orderAccounts(
		provider: ImageProvider,
		owner: object | undefined,
		members: string[],
		pooling: boolean,
	): string[] {
		const sticky =
			pooling && owner !== undefined
				? this.sticky.get(owner)?.get(provider)
				: undefined;
		return sticky !== undefined && members.includes(sticky)
			? [sticky, ...members.filter((key) => key !== sticky)]
			: members;
	}

	private rememberAccount(
		owner: object,
		provider: ImageProvider,
		account: string,
	): void {
		let affinity = this.sticky.get(owner);
		if (affinity === undefined) {
			affinity = new Map();
			this.sticky.set(owner, affinity);
		}
		affinity.set(provider, account);
	}

	// 1 つのアカウントで試み、成功した応答か、別アカウントへ切り替える失敗を返す
	private async attempt<S extends ImageSession>(
		request: ImageAccountRequest<S>,
		account: string,
		pooling: boolean,
	): Promise<Response | LlmError> {
		const { provider, signal, owner, rateLimitReset } = request;
		try {
			const response = await sendWithRefresh(request, account);
			if (response.ok) {
				if (pooling && owner !== undefined) {
					this.rememberAccount(owner, provider, account);
				}
				return response;
			}
			// Images can be produced despite timeouts/server failures. Switch only on
			// explicit auth/quota/entitlement rejection, never ambiguous transport/5xx.
			const failure = await httpLlmError(response, "image_generate", {
				rateLimitReset,
			});
			if (![401, 402, 403, 404, 429].includes(response.status)) {
				throw failure;
			}
			return failure;
		} catch (error) {
			signal.throwIfAborted();
			if (
				!(error instanceof LlmError) ||
				!SWITCHABLE_CODES.includes(error.code)
			) {
				throw error;
			}
			return error;
		}
	}
}
