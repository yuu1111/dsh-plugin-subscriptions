/**
 * サブスクリプション関連のすべての外向きリクエストのプロキシ経路を設定する
 *
 * プロキシ設定がある場合、{@link proxiedFetch} は undici の {@link ProxyAgent} を fetch の `dispatcher` に指定する
 * これにより、トークン交換、モデル API のストリーム、使用量照会、モデルの検出、`web_search` / `x_search` / `image_generate` / `video_generate` ツールは、呼び出し箇所を変更せずにプロキシを経由する
 *
 * 設定ファイルは認証ストアと同じディレクトリの `~/.dsh/plugins/subscriptions/proxy.json` にある
 *
 * パスワードを含むことがあるため、パーミッションは 0600
 * Web の設定ページでは `proxyGet` / `proxySet` / `proxyTest` RPC エンドポイントを使い、保存した設定は以降のリクエストに直ちに適用される
 *
 * OAuth の認可画面はユーザーのブラウザーで開く
 *
 * ブラウザーまたはシステムのプロキシ設定に従うため、このモジュールの設定は適用されない
 */

import {
	chmod,
	mkdir,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import {
	getDefaultAutoSelectFamilyAttemptTimeout,
	setDefaultAutoSelectFamilyAttemptTimeout,
} from "node:net";
import { dirname } from "node:path";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import { ProxyAgent, fetch as undiciFetch } from "undici";
import { describeFetchError } from "./fetch-error.js";
import { parseJsonText } from "./json-text.js";
import { matchesBypass, parseProxyUrl } from "./proxy-bypass.js";
import type {
	ProxyConfig,
	ProxyConfigView,
	ProxyDraft,
	ProxyInput,
	ProxyTestResult,
} from "./proxy-types.js";

/**
 * undici 自身の fetch を DOM の fetch シグネチャーで型付けする
 *
 * undici の同梱型はより厳密で、Request に `duplex` が必須で `RequestInit.body` に null を許さず、プロバイダーのコードが渡す DOM の型とは互換性がない
 * 実行時のオブジェクトは Node が使う Web fetch と同じ実装
 */
const dispatchFetch = undiciFetch as typeof fetch;

/**
 * 宛先の指定がない場合に `proxyTest` エンドポイントが接続を試す宛先
 */
export const DEFAULT_PROXY_TEST_URL = "https://api.x.ai/v1/models";

/**
 * 接続テストの制限時間
 *
 * プロキシから応答がなくても、設定ダイアログを待機させ続けない
 */
export const DEFAULT_PROXY_TEST_TIMEOUT_MS = 15_000;

/**
 * Node の Happy Eyeballs（`net.autoSelectFamilyAttemptTimeout`）が各アドレスへの接続試行にかける最短時間
 * Node の既定値 250 ミリ秒は、遅延の大きい回線で Cloudflare を経由するホスト（registry.npmjs.org、chatgpt.com）への TCP ハンドシェイク 1 回にかかる時間よりも短い
 * そのため、curl では接続できても、すべてのアドレスが ETIMEDOUT になり、fetch 全体が失敗する
 */
export const MIN_CONNECT_ATTEMPT_TIMEOUT_MS = 1500;

/**
 * プロセス全体の Happy Eyeballs の接続試行タイムアウトを `minMs` 以上にする
 *
 * ホストが設定した値を引き下げることはない
 * 設定はプロセス単位で、ホストのグローバルディスパッチャーを通しても有効なディスパッチャー単位の設定はない
 *
 * そのため、プラグインの破棄時に元の値へ戻す
 *
 * @param minMs - 設定する下限
 * @returns 呼び出し前に使われていた値
 */
export function ensureConnectAttemptTimeout(
	minMs = MIN_CONNECT_ATTEMPT_TIMEOUT_MS,
): number {
	const previous = getDefaultAutoSelectFamilyAttemptTimeout();
	if (previous < minMs) {
		setDefaultAutoSelectFamilyAttemptTimeout(minMs);
	}
	return previous;
}

/**
 * {@link ensureConnectAttemptTimeout} で取得した値に戻す
 *
 * @param previous - ensureConnectAttemptTimeout が返した元の値
 */
export function restoreConnectAttemptTimeout(previous: number): void {
	setDefaultAutoSelectFamilyAttemptTimeout(previous);
}

/**
 * プロキシを無効にした設定
 *
 * 初回読み込み前のモジュールの状態
 */
const DISABLED: ProxyConfig = { enabled: false, url: "", bypass: [] };

/**
 * 現在の設定
 *
 * 読み込み・適用・保存のたびに更新する
 */
let current: ProxyConfig = DISABLED;
/** 現在のディスパッチャー（プロキシが無効かエラーなら `undefined`） */
let agent: ProxyAgent | undefined;
/** 設定ビューに表示する、直近の読み込みまたは適用時のエラー */
let configError: string | undefined;
/** インポート時には実行せず、必要になった時点で設定ファイルを一度だけ読む処理 */
let ready: Promise<ProxyConfig> | undefined;

/**
 * プロキシ設定ファイルの絶対パスを返す
 *
 * @returns プロキシ設定ファイルの絶対パス
 */
export function proxyFilePath(): string {
	return dshHomePath("plugins", "subscriptions", "proxy.json");
}

/**
 * 警告やエラー結果に使う、投げられた値のメッセージ
 *
 * @param error - 投げられた値
 * @returns エラーメッセージ文字列
 */
export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function withError(error: unknown): void {
	configError = errorMessage(error);
}

/**
 * 設定を検証して正規化する
 *
 * 不正な場合はユーザー向けのメッセージを付けて例外を投げる
 */
function normalizeConfig(input: ProxyInput): ProxyConfig {
	const url = input.url.trim();
	if (input.enabled && url === "") {
		throw new Error("a proxy URL is required when the proxy is enabled");
	}
	if (url !== "") {
		parseProxyUrl(url);
	}
	const bypass = Array.from(
		new Set(
			(input.bypass ?? [])
				.map((entry) => entry.trim())
				.filter((entry) => entry !== ""),
		),
	);
	return {
		enabled: input.enabled,
		url,
		...(input.username !== undefined && input.username !== ""
			? { username: input.username.trim() }
			: {}),
		...(input.password !== undefined &&
		input.password !== "" &&
		input.password !== null
			? { password: input.password }
			: {}),
		bypass,
	};
}

/**
 * 設定に対応する undici エージェントを作成する
 *
 * URL が使えなければ例外を投げる
 */
function buildAgent(cfg: ProxyConfig): ProxyAgent | undefined {
	if (!cfg.enabled || cfg.url === "") {
		return undefined;
	}
	const url = parseProxyUrl(cfg.url);
	if (cfg.username !== undefined) {
		url.username = cfg.username;
	}
	if (cfg.password !== undefined) {
		url.password = cfg.password;
	}
	return new ProxyAgent(url.toString());
}

/**
 * 設定とエージェントを差し替える
 *
 * エージェントの作成に失敗した場合はホスト側のルーティングに戻す
 */
async function applyConfig(cfg: ProxyConfig | undefined): Promise<void> {
	let next: ProxyAgent | undefined;
	if (cfg !== undefined) {
		configError = undefined;
		try {
			next = buildAgent(cfg);
		} catch (error) {
			withError(error);
			next = undefined;
		}
		current = cfg;
	}
	const previous = agent;
	agent = next;
	if (previous !== undefined) {
		void previous.close().catch(() => undefined);
	}
}

/**
 * ディスク上の設定ファイルを読み取る
 *
 * ファイルがなければ、既定どおりプロキシを無効にする
 */
async function loadConfigFile(path: string): Promise<ProxyConfig> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") {
			return { ...DISABLED, bypass: [] };
		}
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = parseJsonText(text);
	} catch (error) {
		throw new Error(
			`subscriptions proxy config at ${path} is not valid JSON; fix or delete the file`,
			{ cause: error },
		);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("subscriptions proxy config must be a JSON object");
	}
	const record: Record<string, unknown> = { ...parsed };
	const enabled = record.enabled === true;
	const url = typeof record.url === "string" ? record.url : "";
	const username =
		typeof record.username === "string" ? record.username : undefined;
	const password =
		typeof record.password === "string" ? record.password : undefined;
	const bypass = Array.isArray(record.bypass)
		? record.bypass.filter(
				(entry): entry is string => typeof entry === "string",
			)
		: [];
	return normalizeConfig({
		enabled,
		url,
		...(username === undefined ? {} : { username }),
		...(password === undefined ? {} : { password }),
		bypass,
	});
}

/**
 * ディスク上の設定からモジュールの状態を一度だけ初期化する
 *
 * 失敗した場合はプロキシを無効にする
 */
async function ensureReady(): Promise<ProxyConfig> {
	ready ??= loadConfigFile(proxyFilePath()).then(
		async (cfg) => {
			await applyConfig(cfg);
			return current;
		},
		async (error) => {
			withError(error);
			await applyConfig(undefined);
			return current;
		},
	);
	return ready;
}

/** 所有者だけにアクセス権を付与し、設定を原子的に保存してから適用する */
async function persistConfig(cfg: ProxyConfig, path: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
	try {
		await writeFile(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
		await chmod(tmp, 0o600);
		await rename(tmp, path);
	} catch (error) {
		await rm(tmp, { force: true });
		throw error;
	}
}

/**
 * 使用中のエージェントを閉じ、キャッシュした設定を破棄する
 *
 * テスト専用で、テストスイートがプロセス終了前にエージェントの keep-alive ソケットを閉じられるようにする
 *
 * @internal テスト用にのみエクスポートする
 *   プラグインの公開 API には含まれない
 */
export async function resetProxyForTests(): Promise<void> {
	const previous = agent;
	agent = undefined;
	current = { ...DISABLED, bypass: [] };
	ready = undefined;
	configError = undefined;
	if (previous !== undefined) {
		await previous.close().catch(() => undefined);
	}
}

/**
 * クライアントに返す現在のプロキシ設定
 *
 * 機密情報は含まない
 *
 * @returns 設定ビュー
 *   保存済みの設定を使えない場合、{@link ProxyConfigView.error} に直近の読み込みまたは適用の失敗が入る
 */
export async function proxyGetConfig(): Promise<ProxyConfigView> {
	await ensureReady();
	return {
		enabled: current.enabled,
		url: current.url,
		...(current.username === undefined ? {} : { username: current.username }),
		passwordSet: current.password !== undefined && current.password !== "",
		bypass: [...current.bypass],
		...(configError === undefined ? {} : { error: configError }),
	};
}

/**
 * 入力されたパスワードから保存する値を決める
 *
 * @param input - クライアントが送ったパスワード
 * @returns 保存するパスワード、未設定なら undefined
 */
function resolvePassword(input: string | null | undefined): string | undefined {
	if (input === undefined) {
		return current.password;
	}
	return input === null || input === "" ? undefined : input;
}

/**
 * プロキシ設定を検証し、保存して適用する
 *
 * `password` が `undefined` なら保存済みの値を保持し、`null` または `''` なら削除する
 *
 * @param input - クライアントのペイロード
 * @returns 適用後の設定ビュー（機密情報は含まない）
 */
export async function proxySetConfig(
	input: ProxyInput,
): Promise<ProxyConfigView> {
	await ensureReady();
	const password = resolvePassword(input.password);
	const next = normalizeConfig({
		enabled: input.enabled,
		url: input.url,
		...(input.username === undefined ? {} : { username: input.username }),
		...(password === undefined ? {} : { password }),
		bypass: input.bypass ?? current.bypass,
	});
	await persistConfig(next, proxyFilePath());
	await applyConfig(next);
	return proxyGetConfig();
}

/**
 * fetch の入力からリクエスト先の URL を取り出す
 *
 * @param input - fetch に渡された入力
 * @returns リクエスト先の URL
 */
function requestUrl(input: RequestInfo | URL): URL {
	if (typeof input === "string") {
		return new URL(input);
	}
	return input instanceof URL ? input : new URL(input.url);
}

/**
 * すべてのサブスクリプション処理で使う fetch のラッパー
 *
 * リクエストのホスト名がバイパス対象でなければ、設定済みのプロキシを経由する
 * プロキシを使わない場合は、入力をそのままグローバルの fetch に渡す
 *
 * ホスト自身が環境設定のプロキシ経由でグローバルの fetch を実行する場合があるため
 *
 * プロキシ経由では、グローバルの fetch ではなく undici 自身の fetch を使い、ProxyAgent のディスパッチャーとリクエストを発行する fetch を同じ undici ビルドに揃える
 * ビルドが異なるディスパッチャーは、ホストのグローバルの fetch に通知なしで無視されることがある
 *
 * @param input - リクエスト先
 * @param init - fetch に渡すオプション
 * @returns fetch のレスポンス
 */
export async function proxiedFetch(
	input: RequestInfo | URL,
	init: RequestInit = {},
): Promise<Response> {
	await ensureReady();
	let dispatcher: ProxyAgent | undefined;
	if (current.enabled && agent !== undefined) {
		let hostname = "";
		try {
			hostname = requestUrl(input).hostname;
		} catch {
			hostname = "";
		}
		if (!matchesBypass(hostname, current.bypass)) {
			dispatcher = agent;
		}
	}
	if (dispatcher === undefined) {
		return fetch(input, init);
	}
	const proxied = { ...init, dispatcher } as RequestInit;
	return dispatchFetch(input, proxied);
}

/**
 * 接続テストの宛先を検証する
 *
 * @param target - 宛先の URL 文字列
 * @returns 解析済みの URL、または失敗メッセージ
 */
function parseTestTarget(target: string): { url: URL } | { error: string } {
	try {
		const url = new URL(target);
		if (url.protocol !== "https:" && url.protocol !== "http:") {
			return {
				error: `test destination must be http or https (got "${url.protocol}//")`,
			};
		}
		return { url };
	} catch (error) {
		return { error: errorMessage(error) };
	}
}

/**
 * 接続テストで使うエージェントと経路を決める
 *
 * @param url - 接続テストの宛先
 * @param draft - 保存前のプロキシ入力、なければ保存済みの設定を使う
 * @returns 使うエージェント、プロキシ経由か、テスト後に閉じるか、または失敗メッセージ
 */
function resolveProbe(
	url: URL,
	draft: ProxyDraft | undefined,
):
	| {
			probeAgent: ProxyAgent | undefined;
			viaProxy: boolean;
			closeProbe: boolean;
	  }
	| { error: string } {
	if (draft === undefined) {
		const viaProxy =
			current.enabled &&
			agent !== undefined &&
			!matchesBypass(url.hostname, current.bypass);
		return {
			probeAgent: viaProxy ? agent : undefined,
			viaProxy,
			closeProbe: false,
		};
	}
	// Test the typed values: a throw here is a config problem, not a route one.
	try {
		const probeAgent = buildAgent(
			normalizeConfig({
				enabled: true,
				url: draft.url,
				...(draft.username === undefined || draft.username === ""
					? {}
					: { username: draft.username }),
				...(draft.password === undefined || draft.password === ""
					? {}
					: { password: draft.password }),
				bypass: [],
			}),
		);
		return { probeAgent, viaProxy: probeAgent !== undefined, closeProbe: true };
	} catch (error) {
		return { error: errorMessage(error) };
	}
}

/**
 * プロキシ経由で宛先への接続を試し、HTTP ステータスまたは原因をまとめた通信エラーを返す
 *
 * `draft` を指定した場合はダイアログの現在の入力を保存せずに使い、指定しなかった場合は保存済みの設定を使う
 *
 * @param target - 取得する `http(s)` の URL
 *   既定値は {@link DEFAULT_PROXY_TEST_URL}
 * @param draft - テストする保存前のプロキシ設定
 *   省略時は保存済みの設定を使う
 * @returns 接続テストの結果
 *   HTTP ステータスが返れば値を問わず接続成功とみなし、通信の失敗だけをエラーとする
 */
export async function proxyTestConnection(
	target = DEFAULT_PROXY_TEST_URL,
	draft?: ProxyDraft,
): Promise<ProxyTestResult> {
	const parsed = parseTestTarget(target);
	if ("error" in parsed) {
		return { ok: false, viaProxy: false, error: parsed.error };
	}
	await ensureReady();
	const probe = resolveProbe(parsed.url, draft);
	if ("error" in probe) {
		return { ok: false, viaProxy: false, error: probe.error };
	}
	const { probeAgent, viaProxy, closeProbe } = probe;
	const started = Date.now();
	try {
		const init = {
			method: "GET",
			...(probeAgent === undefined ? {} : { dispatcher: probeAgent }),
			signal: AbortSignal.timeout(DEFAULT_PROXY_TEST_TIMEOUT_MS),
		};
		const response =
			probeAgent === undefined
				? await fetch(parsed.url.toString(), init)
				: await dispatchFetch(parsed.url.toString(), init as RequestInit);
		// Drain so the connection can be released; the body is irrelevant.
		void response.arrayBuffer().catch(() => undefined);
		return {
			ok: true,
			viaProxy,
			status: response.status,
			latencyMs: Date.now() - started,
		};
	} catch (error) {
		return {
			ok: false,
			viaProxy,
			latencyMs: Date.now() - started,
			error: describeFetchError(error),
		};
	} finally {
		if (closeProbe && probeAgent !== undefined) {
			await probeAgent.close().catch(() => undefined);
		}
	}
}
