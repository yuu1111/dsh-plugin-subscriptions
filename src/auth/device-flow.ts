import { proxiedFetch } from "../core/http.js";
import { isRecord } from "../core/is-record.js";

/** Default poll interval when the device-code response omits one. */
const DEFAULT_INTERVAL_SEC = 5;

/** Default device-code lifetime when the response omits one (GitHub: 15 minutes). */
const DEFAULT_EXPIRES_IN_SEC = 900;

/** Transport attempts for one device-code request. */
const DEVICE_CODE_ATTEMPTS = 3;

/** Base backoff between device-code attempts; grows linearly per retry. */
const DEVICE_CODE_BACKOFF_MS = 400;

/** Consecutive transport failures a poll may survive before the login fails. */
const POLL_TRANSPORT_ATTEMPTS = 5;

/**
 * Static per-provider device-flow facts.
 */
export interface DeviceFlowSpec {
	clientId: string;
	scope: string;
	deviceCodeUrl: string;
	tokenUrl: string;
	fetchFn?: typeof fetch;
}

/**
 * One in-flight device-flow login attempt.
 */
export interface DeviceAttempt {
	readonly verificationUrl: string;
	readonly userCode: string;
	waitToken(): Promise<string>;
	cancel(): void;
}

/** Raw device-code response shape (subset). */
interface DeviceCodeWire {
	device_code?: string;
	user_code?: string;
	verification_uri?: string;
	interval?: number;
	expires_in?: number;
}

/** Raw token-poll response shape (subset): success or an RFC 8628 error code. */
interface DeviceTokenWire {
	access_token?: string;
	error?: string;
	error_description?: string;
}

/** Keep only the device-code fields that arrived with their expected type. */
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
		...(typeof value.verification_uri === "string"
			? { verification_uri: value.verification_uri }
			: {}),
		...(typeof value.interval === "number" ? { interval: value.interval } : {}),
		...(typeof value.expires_in === "number"
			? { expires_in: value.expires_in }
			: {}),
	};
}

/** Keep only the token-poll fields that arrived with their expected type. */
function parseDeviceToken(value: unknown): DeviceTokenWire {
	if (!isRecord(value)) {
		return {};
	}
	return {
		...(typeof value.access_token === "string"
			? { access_token: value.access_token }
			: {}),
		...(typeof value.error === "string" ? { error: value.error } : {}),
		...(typeof value.error_description === "string"
			? { error_description: value.error_description }
			: {}),
	};
}

/** Sleep for `ms`, rejecting early when the signal aborts. */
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

/** Sleep without a cancellation signal (used before an attempt exists). */
function wait(ms: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

/**
 * Request a device code, retrying transport failures.
 *
 * A device-code request is not idempotent: every call mints a new code. A retry
 * is therefore only safe when the transport failed before any response arrived,
 * which is exactly when `fetch` rejects. Any response — success or an HTTP error
 * — ends the retries so a slow network cannot orphan issued codes.
 * @param fetchFn - fetch implementation (injected by tests).
 * @param spec - the flow facts for this provider.
 * @returns the device-code response, once one arrives.
 */
async function requestDeviceCode(
	fetchFn: typeof fetch,
	spec: DeviceFlowSpec,
): Promise<Response> {
	for (let attempt = 1; ; attempt += 1) {
		try {
			return await fetchFn(spec.deviceCodeUrl, {
				method: "POST",
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
				body: new URLSearchParams({
					client_id: spec.clientId,
					scope: spec.scope,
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

/** One token-poll response paired with its HTTP status. */
interface PolledToken {
	status: number;
	result: DeviceTokenWire;
}

/** What one poll response means for the loop: keep polling or settle the login. */
type PollStep =
	| { kind: "continue"; intervalMs: number }
	| { kind: "settle"; error?: Error; token?: string };

/** Inputs of the token-poll loop. */
interface PollParams {
	provider: string;
	spec: DeviceFlowSpec;
	fetchFn: typeof fetch;
	deviceCode: string;
	intervalSec: number;
	expiresInSec: number;
	signal: AbortSignal;
	settle: (error?: Error, token?: string) => void;
}

/**
 * Post one token-poll request.
 *
 * @param params - the poll inputs.
 * @returns the parsed response with its HTTP status.
 */
async function requestToken(params: PollParams): Promise<PolledToken> {
	const { spec, fetchFn, deviceCode, signal } = params;
	const response = await fetchFn(spec.tokenUrl, {
		method: "POST",
		headers: {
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
 * Decide what one poll response means for the polling loop.
 *
 * @param provider - the provider route, used in the failure message.
 * @param polled - the parsed poll response.
 * @param intervalMs - the current poll interval.
 * @returns whether to keep polling (with the next interval) or settle the login.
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
		return { kind: "settle", token: result.access_token };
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
 * Poll the token endpoint until the login settles, times out, or fails.
 *
 * @param params - the poll inputs.
 * @returns resolves once the login has settled.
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
 * Own the set of in-flight device-flow attempts, keyed by provider. One
 * attempt per provider at a time; an attempt removes itself when it settles.
 */
export class DeviceFlowManager {
	private attempts = new Map<string, DeviceAttempt>();

	// Whether a device-flow attempt is running for one provider.
	// @param provider - the provider route.
	// @returns true while an attempt is polling.
	isBusy(provider: string): boolean {
		return this.attempts.has(provider);
	}

	// The pending attempt for one provider, when any.
	// @param provider - the provider route.
	// @returns the in-flight attempt, or `undefined`.
	pending(provider: string): DeviceAttempt | undefined {
		return this.attempts.get(provider);
	}

	// Start a device-flow attempt: request a device code, then poll the token
	// endpoint in the background of `waitToken`.
	// @param provider - the provider route (one attempt at a time).
	// @param spec - static flow facts for this provider.
	// @returns the live attempt; its `waitToken()` settles the login.
	// @throws when an attempt is already running or the device-code request fails.
	async start(provider: string, spec: DeviceFlowSpec): Promise<DeviceAttempt> {
		if (this.attempts.has(provider)) {
			throw new Error(`a ${provider} login attempt is already in progress`);
		}
		const fetchFn = spec.fetchFn ?? proxiedFetch;
		const response = await requestDeviceCode(fetchFn, spec);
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
		let resolveToken!: (token: string) => void;
		let rejectToken!: (error: Error) => void;
		const tokenPromise = new Promise<string>((resolve, reject) => {
			resolveToken = resolve;
			rejectToken = reject;
		});
		tokenPromise.catch(() => undefined);

		const settle = (error?: Error, token?: string): void => {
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
				fetchFn,
				deviceCode: wire.device_code as string,
				intervalSec,
				expiresInSec,
				signal: controller.signal,
				settle,
			});

		const attempt: DeviceAttempt = {
			verificationUrl: wire.verification_uri,
			userCode: wire.user_code,
			waitToken: () => tokenPromise,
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
