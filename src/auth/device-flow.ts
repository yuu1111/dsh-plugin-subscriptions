import { proxiedFetch } from "../core/http.js";
import { isRecord } from "../core/is-record.js";
import { requireHttpsAuthorizeUrl } from "./authorize-url.js";

/**
 * デバイスコードの応答にポーリング間隔の指定がない場合の既定値
 */
const DEFAULT_INTERVAL_SEC = 5;

/**
 * 応答にデバイスコードの有効期間の指定がない場合の既定値（GitHub は 15 分）
 */
const DEFAULT_EXPIRES_IN_SEC = 900;

/**
 * デバイスコードのリクエスト 1 件あたりの通信試行回数
 */
const DEVICE_CODE_ATTEMPTS = 3;

/**
 * デバイスコードのリクエストを再試行する際の基本待機時間
 */
const DEVICE_CODE_BACKOFF_MS = 400;

/**
 * ポーリングで通信に連続して失敗しても、ログインが失敗するまでに許容する回数
 */
const POLL_TRANSPORT_ATTEMPTS = 5;

/**
 * プロバイダーごとに固定のデバイスフロー情報
 */
export interface DeviceFlowSpec {
	clientId: string;
	scope?: string;
	deviceCodeUrl: string;
	tokenUrl: string;
	headers?: Readonly<Record<string, string>>;
	preferCompleteUri?: boolean;
}

export interface DeviceTokenSet {
	accessToken: string;
	refreshToken?: string;
	expiresIn?: number;
}

/**
 * 進行中のデバイスフローによるログイン試行 1 件
 */
export interface DeviceAttempt {
	readonly verificationUrl: string;
	readonly userCode: string;
	waitToken(): Promise<string>;
	waitTokens(): Promise<DeviceTokenSet>;
	cancel(): void;
}

/**
 * 未加工のデバイスコード応答の型（一部のフィールドのみ）
 */
interface DeviceCodeWire {
	device_code?: string;
	user_code?: string;
	verification_uri?: string;
	verification_uri_complete?: string;
	interval?: number;
	expires_in?: number;
}

/**
 * 未加工のトークンポーリング応答の型（一部のフィールドのみ）
 */
interface DeviceTokenWire {
	access_token?: string;
	refresh_token?: string;
	expires_in?: number;
	error?: string;
	error_description?: string;
}

/**
 * デバイスコードの応答から、想定した型で届いたフィールドだけを残す
 */
function parseDeviceCode(value: unknown): DeviceCodeWire {
	if (!isRecord(value)) {
		return {};
	}
	return {
		...(typeof value.device_code === "string"
			? { device_code: value.device_code }
			: {}),
		...(typeof value.user_code === "string"
			? { user_code: value.user_code }
			: {}),
		...(typeof value.verification_uri_complete === "string"
			? { verification_uri_complete: value.verification_uri_complete }
			: {}),
		...(typeof value.verification_uri === "string"
			? { verification_uri: value.verification_uri }
			: {}),
		...(typeof value.interval === "number" ? { interval: value.interval } : {}),
		...(typeof value.expires_in === "number"
			? { expires_in: value.expires_in }
			: {}),
	};
}

/**
 * トークンポーリングの応答から、想定した型で届いたフィールドだけを残す
 */
function parseDeviceToken(value: unknown): DeviceTokenWire {
	if (!isRecord(value)) {
		return {};
	}
	return {
		...(typeof value.access_token === "string"
			? { access_token: value.access_token }
			: {}),
		...(typeof value.refresh_token === "string"
			? { refresh_token: value.refresh_token }
			: {}),
		...(typeof value.expires_in === "number"
			? { expires_in: value.expires_in }
			: {}),
		...(typeof value.error === "string" ? { error: value.error } : {}),
		...(typeof value.error_description === "string"
			? { error_description: value.error_description }
			: {}),
	};
}

/**
 * `ms` ミリ秒待機する
 */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(
				signal.reason instanceof Error ? signal.reason : new Error("aborted"),
			);
			return;
		}
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		timer.unref();
		const onAbort = (): void => {
			clearTimeout(timer);
			reject(
				signal.reason instanceof Error ? signal.reason : new Error("aborted"),
			);
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * キャンセルシグナルなしで待機する（試行を作成する前に使う）
 */
function wait(ms: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

/**
 * リクエストごとに新しいデバイスコードが発行されるため、HTTP エラーを含め応答を受け取った場合は再試行しない
 *
 * @param spec - 対象プロバイダーのフロー情報
 * @returns 受信したデバイスコードの応答
 */
async function requestDeviceCode(spec: DeviceFlowSpec): Promise<Response> {
	for (let attempt = 1; ; attempt += 1) {
		try {
			return await proxiedFetch(spec.deviceCodeUrl, {
				method: "POST",
				headers: {
					...spec.headers,
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
				body: new URLSearchParams({
					client_id: spec.clientId,
					...(spec.scope === undefined ? {} : { scope: spec.scope }),
				}).toString(),
			});
		} catch (error) {
			if (attempt >= DEVICE_CODE_ATTEMPTS) {
				throw error;
			}
			await wait(DEVICE_CODE_BACKOFF_MS * attempt);
		}
	}
}

/**
 * 1 回のトークンポーリングの応答と対応する HTTP ステータスの組
 */
interface PolledToken {
	status: number;
	result: DeviceTokenWire;
}

/**
 * 1 回のポーリング応答を受けた後、ポーリングを続けるかログイン試行を終了するかの判定
 */
type PollStep =
	| { kind: "continue"; intervalMs: number }
	| { kind: "settle"; error?: Error; token?: DeviceTokenSet };

/**
 * トークンポーリングループの入力
 */
interface PollParams {
	provider: string;
	spec: DeviceFlowSpec;
	deviceCode: string;
	intervalSec: number;
	expiresInSec: number;
	signal: AbortSignal;
	settle: (error?: Error, token?: DeviceTokenSet) => void;
}

/**
 * トークンポーリングのリクエストを 1 回 POST する
 *
 * @param params - ポーリングの入力
 * @returns 解析済みの応答と HTTP ステータス
 */
async function requestToken(params: PollParams): Promise<PolledToken> {
	const { spec, deviceCode, signal } = params;
	const response = await proxiedFetch(spec.tokenUrl, {
		method: "POST",
		headers: {
			...spec.headers,
			accept: "application/json",
			"content-type": "application/x-www-form-urlencoded",
		},
		body: new URLSearchParams({
			client_id: spec.clientId,
			device_code: deviceCode,
			grant_type: "urn:ietf:params:oauth:grant-type:device_code",
		}).toString(),
		signal,
	});
	return {
		status: response.status,
		result: parseDeviceToken(await response.json()),
	};
}

/**
 * 1 回のポーリング応答を受けてループを続けるか判断する
 *
 * @param provider - エラーメッセージに使うプロバイダーのルート
 * @param polled - 解析済みのポーリング応答
 * @param intervalMs - 現在のポーリング間隔
 * @returns ポーリングの継続（次回の間隔を含む）またはログイン試行の終了
 */
function interpretPoll(
	provider: string,
	polled: PolledToken,
	intervalMs: number,
): PollStep {
	const { result } = polled;
	if (
		typeof result.access_token === "string" &&
		result.access_token.length > 0
	) {
		return {
			kind: "settle",
			token: {
				accessToken: result.access_token,
				...(result.refresh_token === undefined
					? {}
					: { refreshToken: result.refresh_token }),
				...(result.expires_in === undefined
					? {}
					: { expiresIn: result.expires_in }),
			},
		};
	}
	switch (result.error) {
		case "authorization_pending":
			return { kind: "continue", intervalMs };
		case "slow_down":
			return { kind: "continue", intervalMs: intervalMs + 5000 };
		case "access_denied":
			return {
				kind: "settle",
				error: new Error("login declined on the GitHub authorization page"),
			};
		case "expired_token":
			return {
				kind: "settle",
				error: new Error(
					"the device code expired before authorization completed",
				),
			};
		default:
			return {
				kind: "settle",
				error: new Error(
					`${provider} device-flow polling failed: ${result.error_description ?? result.error ?? `HTTP ${String(polled.status)}`}`,
				),
			};
	}
}

/**
 * ログイン試行の完了、タイムアウト、または失敗まで、トークンエンドポイントをポーリングする
 *
 * @param params - ポーリングの入力
 * @returns ログイン試行の結果が確定すると完了する Promise
 */
async function pollDeviceToken(params: PollParams): Promise<void> {
	const { provider, intervalSec, expiresInSec, signal, settle } = params;
	let intervalMs = intervalSec * 1000;
	let transportFailures = 0;
	const deadline = Date.now() + expiresInSec * 1000;
	while (true) {
		await sleep(intervalMs, signal);
		if (Date.now() >= deadline) {
			settle(
				new Error(`login timed out after ${String(Math.round(expiresInSec))}s`),
			);
			return;
		}
		let polled: PolledToken;
		try {
			polled = await requestToken(params);
		} catch (error) {
			transportFailures += 1;
			if (signal.aborted || transportFailures >= POLL_TRANSPORT_ATTEMPTS) {
				throw error;
			}
			continue;
		}
		transportFailures = 0;
		const step = interpretPoll(provider, polled, intervalMs);
		if (step.kind === "settle") {
			settle(step.error, step.token);
			return;
		}
		intervalMs = step.intervalMs;
	}
}

/**
 * 進行中のデバイスフローの試行をプロバイダー別に管理する
 */
export class DeviceFlowManager {
	private attempts = new Map<string, DeviceAttempt>();

	isBusy(provider: string): boolean {
		return this.attempts.has(provider);
	}

	pending(provider: string): DeviceAttempt | undefined {
		return this.attempts.get(provider);
	}

	async start(provider: string, spec: DeviceFlowSpec): Promise<DeviceAttempt> {
		if (this.attempts.has(provider)) {
			throw new Error(`a ${provider} login attempt is already in progress`);
		}
		const response = await requestDeviceCode(spec);
		if (!response.ok) {
			throw new Error(
				`${provider} device-code request failed (HTTP ${String(response.status)})`,
			);
		}
		const wire = parseDeviceCode(await response.json());
		if (
			typeof wire.device_code !== "string" ||
			wire.device_code.length === 0 ||
			typeof wire.user_code !== "string" ||
			wire.user_code.length === 0 ||
			typeof wire.verification_uri !== "string" ||
			wire.verification_uri.length === 0
		) {
			throw new Error(
				`${provider} device-code response is missing device_code/user_code/verification_uri`,
			);
		}
		const intervalSec =
			typeof wire.interval === "number" && wire.interval > 0
				? wire.interval
				: DEFAULT_INTERVAL_SEC;
		const expiresInSec =
			typeof wire.expires_in === "number" && wire.expires_in > 0
				? wire.expires_in
				: DEFAULT_EXPIRES_IN_SEC;

		const controller = new AbortController();
		let resolveToken!: (token: DeviceTokenSet) => void;
		let rejectToken!: (error: Error) => void;
		const tokenPromise = new Promise<DeviceTokenSet>((resolve, reject) => {
			resolveToken = resolve;
			rejectToken = reject;
		});
		tokenPromise.catch(() => undefined);

		const settle = (error?: Error, token?: DeviceTokenSet): void => {
			if (this.attempts.get(provider) !== attempt) {
				return;
			}
			this.attempts.delete(provider);
			if (error !== undefined) {
				rejectToken(error);
			} else if (token !== undefined) {
				resolveToken(token);
			}
		};

		const poll = (): Promise<void> =>
			pollDeviceToken({
				provider,
				spec,
				deviceCode: wire.device_code as string,
				intervalSec,
				expiresInSec,
				signal: controller.signal,
				settle,
			});

		const attempt: DeviceAttempt = {
			verificationUrl: requireHttpsAuthorizeUrl(
				spec.preferCompleteUri
					? (wire.verification_uri_complete ?? wire.verification_uri)
					: wire.verification_uri,
			),
			userCode: wire.user_code,
			waitToken: async () => (await tokenPromise).accessToken,
			waitTokens: () => tokenPromise,
			cancel: () => {
				controller.abort(new Error("login cancelled"));
				settle(new Error("login cancelled"));
			},
		};
		this.attempts.set(provider, attempt);

		void poll().catch((error: unknown) => {
			settle(error instanceof Error ? error : new Error(String(error)));
		});
		return attempt;
	}
}
