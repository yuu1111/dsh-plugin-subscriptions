/**
 * Proxy routing for every outbound subscription request. When a proxy is
 * configured, {@link proxiedFetch} attaches an undici {@link ProxyAgent} as the
 * fetch `dispatcher`, so token exchanges, model-API streams, usage lookups,
 * model discovery, and the `web_search` / `x_search` / `image_generate` / `video_generate`
 * tools all leave through the proxy without touching their call sites.
 *
 * The config lives at `~/.dsh/plugins/subscriptions/proxy.json` (mode 0600,
 * it may carry a password), sibling to the auth store. The `proxyGet` /
 * `proxySet` / `proxyTest` RPC endpoints drive it from the web Settings page;
 * a saved config applies immediately to subsequent requests.
 *
 * The OAuth authorize step opens in the user's browser, which uses the
 * browser/system proxy and is outside this module's reach.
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
import { parseJsonText } from "./json-text.js";

/**
 * undici's own fetch, typed to the DOM fetch signature: its bundled types are
 * stricter (Request requires `duplex`, `RequestInit.body` is non-null) and
 * incompatible with the DOM shapes the provider code passes. The runtime
 * object is the same Web-fetch implementation Node uses.
 */
const dispatchFetch = undiciFetch as typeof fetch;

/**
 * Stored proxy configuration (the proxy.json shape).
 */
export interface ProxyConfig {
	// Whether outbound subscription requests route through {@link url}.
	enabled: boolean;
	// Proxy origin: `http://host:port` or `https://host:port`.
	url: string;
	// Optional proxy user for basic auth.
	username?: string;
	// Optional proxy password for basic auth; never sent back to the client.
	password?: string;
	// Hostnames (exact, suffix, or `*.example.com`) that use host routing instead.
	bypass: string[];
}

/**
 * The proxy config as served to the client: secrets replaced by a flag.
 */
export interface ProxyConfigView {
	enabled: boolean;
	url: string;
	username?: string;
	// Whether a password is stored (the password itself never leaves the host).
	passwordSet: boolean;
	bypass: string[];
	// Last load/apply failure, when the stored config is unusable.
	error?: string;
}

/**
 * One `proxySet` payload.
 */
export interface ProxyInput {
	enabled: boolean;
	url: string;
	username?: string;
	// `undefined` keeps the stored password, `null`/`''` clears it.
	password?: string | null;
	bypass?: string[];
}

/**
 * One `proxyTest` result.
 */
export interface ProxyTestResult {
	// Whether the destination answered with an HTTP status.
	ok: boolean;
	// Whether the plugin proxy was used; false means host routing, not necessarily direct.
	viaProxy: boolean;
	// Status of the answered request, when one was received.
	status?: number;
	// Round-trip latency in milliseconds.
	latencyMs?: number;
	// Failure message, when no response was received.
	error?: string;
}

/**
 * A draft proxy for one test probe (never persisted).
 */
export interface ProxyDraft {
	url: string;
	username?: string;
	password?: string;
}

/**
 * Destination the `proxyTest` endpoint probes when none is given.
 */
export const DEFAULT_PROXY_TEST_URL = "https://api.x.ai/v1/models";

/**
 * Probe deadline; a hung proxy must not pin the Settings dialog forever.
 */
export const DEFAULT_PROXY_TEST_TIMEOUT_MS = 15_000;

/**
 * Minimum per-address connect attempt budget for Node's Happy Eyeballs
 * (`net.autoSelectFamilyAttemptTimeout`). Node's default is 250ms, which is
 * shorter than one TCP handshake to Cloudflare-fronted hosts (registry.npmjs.org,
 * chatgpt.com) on a high-latency link: every address then fails with
 * ETIMEDOUT and the whole fetch dies even though curl succeeds.
 */
export const MIN_CONNECT_ATTEMPT_TIMEOUT_MS = 1500;

/**
 * Raise the process-wide Happy Eyeballs attempt timeout to at least `minMs`.
 * Never lowers a host-configured value. The setting is per process (there is
 * no per-dispatcher knob that survives the host's global dispatcher), so the
 * plugin restores the previous value on dispose.
 *
 * @param minMs - the floor to enforce.
 * @returns the value in effect before the call.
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
 * Restore a value captured by {@link ensureConnectAttemptTimeout}.
 *
 * @param previous - ensureConnectAttemptTimeout が返した元の値
 */
export function restoreConnectAttemptTimeout(previous: number): void {
	setDefaultAutoSelectFamilyAttemptTimeout(previous);
}

/** Disabled configuration: the module state before the first load. */
const DISABLED: ProxyConfig = { enabled: false, url: "", bypass: [] };

/** Current config; updated by every load/apply/save. */
let current: ProxyConfig = DISABLED;
/** The live dispatcher, or undefined when proxies are off/errored. */
let agent: ProxyAgent | undefined;
/** Last load/apply failure, surfaced by the config view. */
let configError: string | undefined;
/** One lazy load of the on-disk config (module-import cheap; file read once). */
let ready: Promise<ProxyConfig> | undefined;

/**
 * Absolute path of the proxy config file.
 *
 * @returns プロキシ設定ファイルの絶対パス
 */
export function proxyFilePath(): string {
	return dshHomePath("plugins", "subscriptions", "proxy.json");
}

/**
 * The message of a thrown value, for warnings and error results.
 *
 * @param error - 投げられた値
 * @returns エラーメッセージ文字列
 */
export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * 原因チェーンの 1 層(投げられる値は何でもあり得るため緩く読む)
 */
interface FetchErrorLayer {
	errors?: unknown[];
	code?: unknown;
	cause?: unknown;
	message?: unknown;
}

/**
 * 空でなく未登録の文字列だけを末尾に加える
 *
 * @param parts - 追加先の配列
 * @param text - 追加する文字列
 */
function addDistinct(parts: string[], text: string): void {
	if (text !== "" && !parts.includes(text)) {
		parts.push(text);
	}
}

/**
 * AggregateError の各要素のメッセージを重複なく加える
 *
 * @param layer - 原因チェーンの 1 層
 * @param parts - 追加先の配列
 */
function collectAggregateErrors(layer: FetchErrorLayer, parts: string[]): void {
	if (!Array.isArray(layer.errors)) {
		return;
	}
	for (const child of layer.errors) {
		addDistinct(
			parts,
			child instanceof Error && child.message !== ""
				? child.message
				: String(child),
		);
	}
}

/**
 * 原因チェーンの 1 層を表す文字列を作る
 *
 * @param layer - 原因チェーンの 1 層
 * @param node - 層の元の値
 * @returns メッセージとエラーコードを合わせた文字列
 */
function layerText(layer: FetchErrorLayer, node: unknown): string {
	let text = "";
	if (layer instanceof Error) {
		text = layer.message;
	} else if (
		typeof node === "string" ||
		typeof node === "number" ||
		typeof node === "boolean"
	) {
		text = String(node);
	}
	const code = layer.code;
	if (typeof code !== "string" || code === "") {
		return text;
	}
	if (text === "") {
		return code;
	}
	return text.includes(code) ? text : `${text} (${code})`;
}

/**
 * Flatten a fetch failure into a readable message: undici wraps the true
 * cause (`connect ECONNREFUSED ...`) behind a bare "fetch failed", so walk
 * the cause chain and append each distinct layer (up to four, cycle-safe).
 * A hostname resolving to several addresses (e.g. `localhost` → ::1 and
 * 127.0.0.1) fails as an `AggregateError` with an empty message, so its
 * per-address `errors` entries are folded in too.
 *
 * @param error - fetch が投げた値
 * @returns 原因を連結した読みやすいメッセージ
 */
export function describeFetchError(error: unknown): string {
	const parts: string[] = [];
	let node: unknown = error;
	for (
		let depth = 0;
		depth < 4 && node !== undefined && node !== null;
		depth += 1
	) {
		const layer = node as FetchErrorLayer;
		collectAggregateErrors(layer, parts);
		addDistinct(parts, layerText(layer, node));
		const next = layer.cause;
		if (next === undefined || next === null || next === node) {
			break;
		}
		node = next;
	}
	return parts.join(" → ");
}

function withError(error: unknown): void {
	configError = errorMessage(error);
}

/**
 * Parse and validate a proxy URL. Only HTTP(S) proxies are supported because
 * the undici dispatcher speaks CONNECT over HTTP; socks5 is not supported.
 *
 * @param raw - the URL the user configured.
 * @returns the parsed URL (credentials attached by the caller).
 */
export function parseProxyUrl(raw: string): URL {
	let url: URL;
	try {
		url = new URL(raw);
	} catch (error) {
		throw new Error(`proxy URL "${raw}" is not a valid URL`, { cause: error });
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error(
			`proxy URL must use the http:// or https:// scheme (got "${raw}")`,
		);
	}
	if (url.hostname === "") {
		throw new Error("proxy URL must include a host");
	}
	return url;
}

/**
 * バイパス設定の 1 件をホスト名の比較用に正規化する
 *
 * @param raw - 設定された 1 件
 * @returns 正規化したエントリー、使えない値なら undefined
 */
function normalizeBypassEntry(raw: string): string | undefined {
	let entry = raw.trim().toLowerCase();
	if (entry === "") {
		return undefined;
	}
	if (entry.includes("://")) {
		try {
			entry = new URL(entry).hostname;
		} catch {
			return undefined;
		}
	}
	entry = entry.replace(/:\d+$/, "");
	return entry === "" || entry === "*" ? undefined : entry;
}

/**
 * ホスト名が 1 件のバイパスエントリーに一致するか判定する
 *
 * @param host - 小文字化したリクエストのホスト名
 * @param entry - 正規化済みのバイパスエントリー
 * @returns 一致するなら true
 */
function hostMatchesBypassEntry(host: string, entry: string): boolean {
	if (entry.startsWith("*.")) {
		return host.endsWith(entry.slice(1));
	}
	return host === entry || host.endsWith(`.${entry}`);
}

/**
 * Whether a request hostname bypasses the proxy.
 *
 * @param hostname - the request's hostname.
 * @param entries - configured bypass entries: exact host, plain suffix
 *   (`example.com` also matches `api.example.com`), or `*.example.com`.
 * @returns バイパス対象なら true
 */
export function matchesBypass(
	hostname: string,
	entries: readonly string[],
): boolean {
	const host = hostname.toLowerCase();
	for (const raw of entries) {
		const entry = normalizeBypassEntry(raw);
		if (entry !== undefined && hostMatchesBypassEntry(host, entry)) {
			return true;
		}
	}
	return false;
}

/** Validate and normalize one config (throws with a user-facing message). */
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

/** Build the undici agent for a config (throws on an unusable URL). */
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

/** Swap in a config and its agent; a failed agent falls back to host routing. */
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

/** Read the on-disk config. A missing file is the disabled default. */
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

/** Resolve the module state once from disk; failures disable the proxy. */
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

/** Persist a config atomically with owner-only permissions, then apply it. */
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
 * Close the live agent and drop the cached config. Test-only: lets a suite
 *  unwind the agent's keep-alive sockets before the process exits.
 *
 * @internal Exported for tests only; not part of the plugin's public surface.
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
 * Current proxy config as served to the client (secrets omitted).
 *
 * @returns the view; {@link ProxyConfigView.error} carries the last
 *   load/apply failure when the stored config is unusable.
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
 * Validate, persist, and apply one proxy config. A `password` of `undefined`
 * keeps the stored value; `null` or `''` clears it.
 *
 * @param input - the client's payload.
 * @returns the resulting view (secrets omitted).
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
 * The fetch caller all subscription code uses: routes through the configured
 * proxy unless the host bypasses it. Identity-passthrough otherwise: the host
 * may itself route global fetch through an environment-configured proxy.
 *
 * Proxied requests run on undici's own fetch (not the global one) so the
 * ProxyAgent dispatcher always comes from the same undici build the request
 * is issued with — a mismatched dispatcher can be silently ignored by the
 * host's global fetch.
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
 * Probe a destination through a proxy, answering with the HTTP status or a
 * flattened transport error. The probe uses `draft` when given (the dialog's
 * current inputs, without saving) and the stored config otherwise.
 *
 * @param target - `http(s)` URL to fetch; defaults to {@link DEFAULT_PROXY_TEST_URL}.
 * @param draft - unsaved proxy inputs to test; absent means the stored config.
 * @returns the result; any HTTP status counts as a successful connection,
 *   only a transport failure is an error.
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
