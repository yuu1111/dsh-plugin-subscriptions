// Codex-backed provider for DSH's native web_search capability.
import { randomUUID } from "node:crypto";
import { attributionHeaders } from "@deepseek-ai/dsh-llm";
import type {
	WebSearchProvider,
	WebSearchRequest,
	WebSearchResult,
	WebSearchSource,
} from "@deepseek-ai/dsh-web";
import { WebError } from "@deepseek-ai/dsh-web";
import type { CodexSession } from "../../auth/session-types.js";
import type { AccountTokenManager } from "../base/accounts.js";

/**
 * 検索プロバイダーとして登録する Codex の ID
 */
export const CODEX_SEARCH_PROVIDER_ID = "codex";

/**
 * Codex 検索エンドポイントの URL
 */
export const CODEX_SEARCH_URL =
	"https://chatgpt.com/backend-api/codex/alpha/search";

/**
 * Codex 検索に使うモデル
 */
export const CODEX_SEARCH_MODEL = "gpt-5.6-terra";
const MAX_ATTEMPTS = 5;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const RETRY_BASE_MS = 100;

/**
 * Codex の Web 検索プロバイダーの生成オプション
 */
export interface CodexWebSearchOptions {
	tokens: Pick<AccountTokenManager<CodexSession>, "session">;

	// Current state of the Codex `web_search` tool switch. Absent counts as
	// enabled. Read on every {@link CodexWebSearchProvider.available} call so
	// turning the switch off releases the seam to another search provider
	// instead of denying the host's tool.
	enabled?: () => boolean;
	fetchFn?: typeof fetch;
	requestId?: () => string;
	retryBaseMs?: number;
}

/**
 * Search provider registered behind DSH's stock web_search tool and citation UI.
 */
export class CodexWebSearchProvider implements WebSearchProvider {
	readonly id = CODEX_SEARCH_PROVIDER_ID;

	constructor(private readonly options: CodexWebSearchOptions) {}

	available(): boolean {
		return this.options.enabled?.() ?? true;
	}

	async search(
		request: WebSearchRequest,
		signal?: AbortSignal,
	): Promise<WebSearchResult> {
		throwIfAborted(signal);
		let session: CodexSession;
		try {
			session = await this.options.tokens.session();
		} catch (cause) {
			throw new WebError(
				"Codex Web Search requires a logged-in Codex account; log in via Settings → Subscriptions",
				"CODEX_AUTH_REQUIRED",
				{ cause },
			);
		}
		const body = {
			id: this.options.requestId?.() ?? randomUUID(),
			model: CODEX_SEARCH_MODEL,
			input: request.query,
			commands: { search_query: [{ q: request.query }] },
			settings: {
				search_context_size: "medium",
				allowed_callers: ["direct"],
				external_web_access: "live",
			},
			max_output_tokens: 2048,
		};
		const value = await this.dispatch(body, session, signal);
		return normalizeCodexSearchResponse(value);
	}

	private async dispatch(
		body: object,
		session: CodexSession,
		signal?: AbortSignal,
	): Promise<unknown> {
		const fetchFn = this.options.fetchFn ?? fetch;
		const retryBaseMs = this.options.retryBaseMs ?? RETRY_BASE_MS;
		for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
			throwIfAborted(signal);
			const sent = await postSearch(fetchFn, body, session, signal);
			if ("failure" in sent) {
				if (attempt < MAX_ATTEMPTS) {
					await abortableDelay(retryBaseMs * 2 ** (attempt - 1), signal);
					continue;
				}
				throw new WebError(
					"Codex Web Search failed after five transport attempts",
					"CODEX_SEARCH_NETWORK",
					{ cause: sent.failure },
				);
			}
			if ((await checkSearchStatus(sent.response, attempt)) === "retry") {
				await abortableDelay(retryBaseMs * 2 ** (attempt - 1), signal);
				continue;
			}
			return parseSearchJson(await boundedText(sent.response, signal));
		}
		throw new WebError(
			"Codex Web Search exhausted its retry policy",
			"CODEX_SEARCH_UPSTREAM",
		);
	}
}

/**
 * 検索リクエストを 1 回送る
 *
 * @param fetchFn - fetch の実装
 * @param body - リクエスト本文
 * @param session - Codex のセッション
 * @param signal - 呼び出し元のキャンセル信号
 * @returns レスポンス、通信に失敗したときはその原因
 */
async function postSearch(
	fetchFn: typeof fetch,
	body: object,
	session: CodexSession,
	signal?: AbortSignal,
): Promise<{ response: Response } | { failure: unknown }> {
	try {
		const response = await fetchFn(CODEX_SEARCH_URL, {
			method: "POST",
			headers: {
				authorization: `Bearer ${session.accessToken}`,
				"chatgpt-account-id": session.accountId,
				"content-type": "application/json",
				originator: "codex_cli_rs",
				...attributionHeaders(),
			},
			body: JSON.stringify(body),
			...(signal === undefined ? {} : { signal }),
		});
		return { response };
	} catch (cause) {
		if (signal?.aborted) {
			throw cancelled(cause);
		}
		return { failure: cause };
	}
}

/**
 * レスポンスのステータスを検査し、再試行すべきか判定する
 *
 * @param response - 検索のレスポンス
 * @param attempt - 何回目の試行か
 * @returns 本文を読めるなら "ok"、再試行すべきなら "retry"
 */
async function checkSearchStatus(
	response: Response,
	attempt: number,
): Promise<"ok" | "retry"> {
	if (response.status === 429) {
		await discard(response);
		throw new WebError(
			"Codex Web Search was rate-limited; retry later",
			"CODEX_SEARCH_RATE_LIMIT",
		);
	}
	if (
		response.status >= 500 &&
		response.status <= 599 &&
		attempt < MAX_ATTEMPTS
	) {
		await discard(response);
		return "retry";
	}
	if (!response.ok) {
		await discard(response);
		throw new WebError(
			`Codex Web Search returned HTTP ${response.status}`,
			"CODEX_SEARCH_UPSTREAM",
		);
	}
	return "ok";
}

/**
 * レスポンス本文を JSON として解析する
 *
 * @param text - レスポンス本文
 * @returns 解析した値
 */
function parseSearchJson(text: string): unknown {
	try {
		return JSON.parse(text) as unknown;
	} catch (cause) {
		throw new WebError(
			"Codex Web Search returned invalid JSON",
			"CODEX_SEARCH_RESPONSE",
			{ cause },
		);
	}
}

/**
 * 検索結果の 1 件を出典へ変換する
 *
 * @param candidate - レスポンスの results の 1 件
 * @param seen - 採用済みの URL
 * @returns 出典、使えない・重複する場合は undefined
 */
function toSearchSource(
	candidate: unknown,
	seen: Set<string>,
): WebSearchSource | undefined {
	if (!record(candidate)) {
		return undefined;
	}
	const rawUrl =
		safeString(candidate.url, 8192) ?? safeString(candidate.source_url, 8192);
	const url = rawUrl === undefined ? undefined : httpUrl(rawUrl);
	if (url === undefined || seen.has(url)) {
		return undefined;
	}
	seen.add(url);
	const title =
		safeString(candidate.title, 1000) ??
		safeString(candidate.source_title, 1000);
	const snippet =
		safeString(candidate.snippet, 4000) ?? safeString(candidate.text, 4000);
	return {
		url,
		...(title ? { title } : {}),
		...(snippet ? { snippet } : {}),
	};
}

/**
 * Codex 検索のレスポンスを Web 検索結果に正規化する
 *
 * @param value - 解析済みのレスポンス本文
 * @returns 正規化した検索結果
 */
export function normalizeCodexSearchResponse(value: unknown): WebSearchResult {
	if (!record(value) || typeof value.output !== "string") {
		throw new WebError(
			"Codex Web Search returned an unusable response",
			"CODEX_SEARCH_RESPONSE",
		);
	}
	const sources: WebSearchSource[] = [];
	const seen = new Set<string>();
	if (Array.isArray(value.results)) {
		for (const candidate of value.results) {
			const source = toSearchSource(candidate, seen);
			if (source !== undefined) {
				sources.push(source);
			}
		}
	}
	return { content: value.output, sources, truncated: false };
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasControlCharacter(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		if (value.charCodeAt(i) <= 0x1f) {
			return true;
		}
	}
	return false;
}

function safeString(value: unknown, max: number): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const text = value.trim();
	if (!text || text.length > max || hasControlCharacter(text)) {
		return undefined;
	}
	return text;
}

function httpUrl(value: string): string | undefined {
	try {
		const parsed = new URL(value);
		return parsed.protocol === "http:" || parsed.protocol === "https:"
			? parsed.href
			: undefined;
	} catch {
		return undefined;
	}
}

async function discard(response: Response): Promise<void> {
	try {
		await response.body?.cancel();
	} catch {
		/* best effort */
	}
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) {
		throw cancelled(signal.reason);
	}
}

function cancelled(cause?: unknown): WebError {
	return new WebError(
		"Codex Web Search was cancelled",
		"CODEX_SEARCH_CANCELLED",
		{ cause },
	);
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0) {
		throwIfAborted(signal);
		return Promise.resolve();
	}
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			cleanup();
			resolve();
		}, ms);
		const onAbort = () => {
			cleanup();
			reject(cancelled(signal?.reason));
		};
		const cleanup = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

async function boundedText(
	response: Response,
	signal?: AbortSignal,
): Promise<string> {
	const declared = Number(response.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
		await discard(response);
		throw new WebError(
			"Codex Web Search response exceeded the safe size limit",
			"CODEX_SEARCH_RESPONSE_TOO_LARGE",
		);
	}
	if (response.body === null) {
		return "";
	}
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let bytes = 0;
	let text = "";
	try {
		while (true) {
			throwIfAborted(signal);
			const chunk = await reader.read();
			if (chunk.done) {
				break;
			}
			bytes += chunk.value.byteLength;
			if (bytes > MAX_RESPONSE_BYTES) {
				throw new WebError(
					"Codex Web Search response exceeded the safe size limit",
					"CODEX_SEARCH_RESPONSE_TOO_LARGE",
				);
			}
			text += decoder.decode(chunk.value, { stream: true });
		}
		return text + decoder.decode();
	} catch (cause) {
		if (signal?.aborted) {
			throw cancelled(cause);
		}
		throw cause;
	} finally {
		try {
			reader.releaseLock();
		} catch {
			/* best effort */
		}
	}
}
