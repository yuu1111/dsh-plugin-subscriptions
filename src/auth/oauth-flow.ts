/**
 * OAuth 認可コードフローの汎用実装
 *
 * ログイン試行ごとに一時的なループバック HTTP サーバーを 1 つ立てて、プロバイダーからのリダイレクトを受け付け、`state` を検証し、認可 `code` を返す
 * ブラウザーからのリダイレクトに代えて、コールバック URL またはコード単体を貼り付けることもできる（`manual`）
 *
 * ユーザーは試行を中止できる（`cancel`）
 * 同時に実行できる試行はプロバイダーごとに 1 件まで
 */

import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createPkce, type PkcePair, randomHex, randomToken } from "./pkce.js";

/**
 * 試行の既定の有効期間
 *
 * ユーザーがログインを完了するまで 3 分間待つ
 */
export const DEFAULT_FLOW_TIMEOUT_MS = 180_000;

/**
 * 一時コールバックサーバーの待ち受け先
 *
 * ポート 0 を指定すると、OS が一時ポートを割り当てる
 */
export interface ListenSpec {
	host: string;
	// Tried in order; the first free port wins (covers the codex 1455→1457 fallback).
	ports: readonly number[];
}

/**
 * 認可 URL の組み立て処理が 1 回の試行に使う入力
 */
export interface AuthorizeInput {
	// Loopback redirect URI pointing at the temporary server.
	redirectUri: string;
	state: string;
	pkce: PkcePair;
	// Random hex nonce; only providers that require one use it.
	nonce: string;
}

/**
 * プロバイダーごとに固定のフロー情報
 */
export interface FlowSpec {
	// Path the provider redirects to on the loopback server.
	callbackPath: string;
	listen: ListenSpec;
	timeoutMs?: number;

	// Build the provider authorize URL for one attempt.
	// @param input - redirect URI, state, PKCE pair, and nonce minted for this attempt.
	// @returns the URL the user's browser should open.
	buildAuthorizeUrl(input: AuthorizeInput): string;
}

/**
 * 進行中のログイン試行 1 件
 */
export interface OAuthAttempt {
	// URL to open in the user's browser.
	readonly authorizeUrl: string;
	// Redirect URI registered for this attempt (echoed at the token exchange).
	readonly redirectUri: string;
	// PKCE pair minted for this attempt.
	readonly pkce: PkcePair;
	// State parameter minted for this attempt (some providers echo it at exchange).
	readonly state: string;

	// Wait for the authorization code from the browser callback or `manual`.
	// @returns the authorization code; rejects on timeout, provider error, or cancel.
	waitCode(): Promise<string>;

	// Feed a pasted full callback URL (code + state extracted and validated) or
	// a bare authorization code (state cannot be checked) into this attempt.
	// @param input - the pasted text.
	// @throws when the input carries no code or a mismatched state.
	manual(input: string): void;
	// Abort the attempt and close its callback server.
	cancel(): void;
}

const SUCCESS_PAGE =
	'<!doctype html><html><head><meta charset="utf-8"><title>Login successful</title></head>' +
	'<body style="font-family:sans-serif"><h1>Login successful</h1>' +
	"<p>You can close this tab and return to DeepSeek Harness.</p></body></html>";

function failurePage(detail: string): string {
	return (
		'<!doctype html><html><head><meta charset="utf-8"><title>Login failed</title></head>' +
		`<body style="font-family:sans-serif"><h1>Login failed</h1><p>${detail.replace(/[<>&]/g, "")}</p></body></html>`
	);
}

/**
 * 1 つの待ち受けホストに対応するループバックアドレス
 *
 * クライアントによって `localhost` は ::1 または 127.0.0.1 に解決されるが、Node は listen を 1 回呼び出すごとに、そのうち片方だけにバインドする
 * ブラウザーが待ち受けていない側を選ぶと接続が拒否されてログインがタイムアウトするため、両方のアドレスファミリーでコールバックを受け付ける
 */
function listenHosts(host: string): readonly string[] {
	return host === "localhost" ? ["127.0.0.1", "::1"] : [host];
}

/**
 * コールバック用にバインドした 1 つのポート
 *
 * 全サーバーが同じポートで同じハンドラーを使って応答する
 */
interface BoundServers {
	servers: Server[];
	port: number;
}

/**
 * このマシンにアドレスファミリーが存在しない場合に true
 *
 * ポートが使用中の場合とは異なり、そのアドレスファミリーはスキップしてよい
 */
function familyUnavailable(error: unknown): boolean {
	const code =
		error instanceof Error && "code" in error ? error.code : undefined;
	return code === "EADDRNOTAVAIL" || code === "EPROTONOSUPPORT";
}

/**
 * サーバーを指定のホストとポートで待ち受けさせる
 *
 * @param server - 待ち受けさせるサーバー
 * @param port - 待ち受けるポート
 * @param host - ループバックのホスト
 * @returns 待ち受けが始まると解決する Promise
 */
function listenServer(
	server: Server,
	port: number,
	host: string,
): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		const onError = (error: Error): void => reject(error);
		server.once("error", onError);
		server.listen(port, host, () => {
			server.removeListener("error", onError);
			resolve();
		});
	});
}

/**
 * 一覧のサーバーをすべて閉じる
 *
 * @param servers - 閉じるサーバー
 */
function closeServers(servers: Server[]): void {
	for (const server of servers) {
		server.close();
	}
}

interface CandidateResult {
	bound?: BoundServers;
	failed: boolean;
	error?: unknown;
}

/**
 * 1 つの候補ポートを全ホストで束ねる
 *
 * @param handler - 全サーバーで共有するリクエストハンドラ
 * @param hosts - 束ねるループバックのホスト
 * @param candidate - 試すポート(0 は動的割り当て)
 * @returns 束ねたサーバー、またはホストが使えなかった失敗
 */
async function bindCandidate(
	handler: RequestListener,
	hosts: readonly string[],
	candidate: number,
): Promise<CandidateResult> {
	const servers: Server[] = [];
	let port = candidate;
	for (const host of hosts) {
		const server = createServer(handler);
		try {
			await listenServer(server, port, host);
			const address = server.address() as AddressInfo | null;
			if (address === null) {
				throw new Error(`callback server on ${host}:${port} has no address`);
			}
			if (port === 0) {
				port = address.port;
			}
			servers.push(server);
		} catch (error) {
			server.close();
			if (familyUnavailable(error)) {
				continue;
			}
			closeServers(servers);
			return { failed: true, error };
		}
	}
	if (servers.length === 0) {
		return { failed: false };
	}
	return { bound: { servers, port }, failed: false };
}

/**
 * 指定されたポートのうち、すべてのループバックアドレスファミリーで空いている最初のポートで待ち受ける
 *
 * すべての候補ポートで失敗した場合は Promise を拒否する
 * 一時ポート（0）を指定した場合は、最初のファミリーに割り当てられたポートに各ファミリーをバインドできるように再試行する
 */
async function listen(
	handler: RequestListener,
	spec: ListenSpec,
): Promise<BoundServers> {
	const hosts = listenHosts(spec.host);
	const candidates = spec.ports.flatMap((port) =>
		port === 0 ? [0, 0, 0] : [port],
	);
	let lastError: unknown;
	for (const candidate of candidates) {
		const result = await bindCandidate(handler, hosts, candidate);
		if (result.bound !== undefined) {
			return result.bound;
		}
		if (result.failed) {
			lastError = result.error;
		}
	}
	throw lastError instanceof Error
		? lastError
		: new Error(
				`callback server could not listen on ${spec.host} (ports ${spec.ports.join(", ")})`,
			);
}

/**
 * 貼り付けられた入力から認可コードと state を取り出す
 *
 * @param trimmed - 前後を除いた貼り付け文字列(リダイレクト URL、クエリ文字列、コード単体のいずれか)
 * @returns 見つかったコードと state(無ければ undefined)
 */
function parsePastedInput(trimmed: string): {
	code: string | undefined;
	state: string | undefined;
} {
	if (/^https?:\/\//i.test(trimmed)) {
		return paramsCodeAndState(new URL(trimmed).searchParams);
	}
	if (trimmed.includes("code=")) {
		return paramsCodeAndState(new URLSearchParams(trimmed));
	}
	if (trimmed.length > 0 && !/\s/.test(trimmed)) {
		return { code: trimmed, state: undefined };
	}
	return { code: undefined, state: undefined };
}

/**
 * クエリからコードと state を読み取る
 *
 * @param params - 解析済みのクエリパラメータ
 * @returns コードと state(無ければ undefined)
 */
function paramsCodeAndState(params: URLSearchParams): {
	code: string | undefined;
	state: string | undefined;
} {
	return {
		code: params.get("code") ?? undefined,
		state: params.get("state") ?? undefined,
	};
}

/**
 * 進行中のログイン試行をプロバイダー別に管理する
 * 同時に進められる試行はプロバイダーごとに 1 件で、結果が確定した試行は自ら一覧から外れる
 */
export class OAuthFlowManager {
	private attempts = new Map<string, OAuthAttempt>();

	// Whether a login attempt is running for one provider.
	// @param provider - the provider route.
	// @returns true while an attempt is waiting for its code.
	isBusy(provider: string): boolean {
		return this.attempts.has(provider);
	}

	// The pending attempt for one provider, when any.
	// @param provider - the provider route.
	// @returns the in-flight attempt, or `undefined`.
	pending(provider: string): OAuthAttempt | undefined {
		return this.attempts.get(provider);
	}

	// Start a login attempt: mint PKCE/state, open the loopback callback
	// server, and build the authorize URL.
	// @param provider - the provider route (one attempt at a time).
	// @param spec - static flow facts for this provider.
	// @returns the live attempt; its `waitCode()` settles the login.
	// @throws when an attempt is already running or no callback port is free.
	async start(provider: string, spec: FlowSpec): Promise<OAuthAttempt> {
		if (this.attempts.has(provider)) {
			throw new Error(`a ${provider} login attempt is already in progress`);
		}
		const input: AuthorizeInput = {
			redirectUri: "",
			state: randomToken(32),
			pkce: createPkce(),
			nonce: randomHex(8),
		};
		const timeoutMs = spec.timeoutMs ?? DEFAULT_FLOW_TIMEOUT_MS;

		let resolveCode!: (code: string) => void;
		let rejectCode!: (error: Error) => void;
		const codePromise = new Promise<string>((resolve, reject) => {
			resolveCode = resolve;
			rejectCode = reject;
		});

		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let servers: Server[] = [];
		const handler: RequestListener = (request, response) => {
			const url = new URL(request.url ?? "/", "http://localhost");
			if (url.pathname !== spec.callbackPath) {
				response.writeHead(404, { "content-type": "text/plain" });
				response.end("not found");
				return;
			}
			const errorDescription =
				url.searchParams.get("error_description") ??
				url.searchParams.get("error");
			if (errorDescription !== null) {
				response.writeHead(200, { "content-type": "text/html" });
				response.end(failurePage(errorDescription));
				settle(new Error(`authorization failed: ${errorDescription}`));
				return;
			}
			if (url.searchParams.get("state") !== input.state) {
				response.writeHead(400, { "content-type": "text/plain" });
				response.end("state mismatch");
				return;
			}
			const code = url.searchParams.get("code");
			if (code === null || code.length === 0) {
				response.writeHead(400, { "content-type": "text/plain" });
				response.end("missing authorization code");
				return;
			}
			response.writeHead(200, { "content-type": "text/html" });
			response.end(SUCCESS_PAGE);
			settle(undefined, code);
		};

		const settle = (error?: Error, code?: string): void => {
			if (settled) {
				return;
			}
			settled = true;
			if (timer !== undefined) {
				clearTimeout(timer);
			}
			for (const server of servers) {
				server.close();
				server.closeAllConnections();
			}
			this.attempts.delete(provider);
			if (error !== undefined) {
				rejectCode(error);
			} else if (code !== undefined) {
				resolveCode(code);
			}
		};

		const bound = await listen(handler, spec.listen);
		servers = bound.servers;
		input.redirectUri = `http://${spec.listen.host}:${bound.port}${spec.callbackPath}`;

		timer = setTimeout(() => {
			settle(
				new Error(`login timed out after ${Math.round(timeoutMs / 1000)}s`),
			);
		}, timeoutMs);
		timer.unref();

		const attempt: OAuthAttempt = {
			authorizeUrl: spec.buildAuthorizeUrl(input),
			redirectUri: input.redirectUri,
			pkce: input.pkce,
			state: input.state,
			waitCode: () => codePromise,
			manual(rawInput: string) {
				if (settled) {
					throw new Error(`the ${provider} login attempt already finished`);
				}
				const { code, state: pastedState } = parsePastedInput(rawInput.trim());
				if (code === undefined || code.length === 0) {
					throw new Error("no authorization code found in the pasted input");
				}
				if (pastedState !== undefined && pastedState !== input.state) {
					throw new Error(
						"state mismatch: the pasted URL belongs to a different login attempt",
					);
				}
				settle(undefined, code);
			},
			cancel() {
				settle(new Error("login cancelled"));
			},
		};
		this.attempts.set(provider, attempt);
		return attempt;
	}
}
