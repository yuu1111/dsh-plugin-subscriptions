/**
 * Mapping of failed HTTP and fetch responses onto the harness LlmError vocabulary.
 */

import type { ProviderRequestId } from "@deepseek-ai/dsh-llm";
import {
	CONTEXT_WINDOW_EXCEEDED_CODE,
	isContextWindowExceededError,
	isQuotaExceededError,
	LlmError,
	QUOTA_EXCEEDED_CODE,
} from "@deepseek-ai/dsh-llm";
import type { IdleWatchdog } from "./async.js";
import type { RateLimitResetReader } from "./rate-limit.js";
import {
	durationMs,
	rateLimitDiagnostics,
	retryAfterInstant,
	waitFromReset,
} from "./rate-limit.js";

/**
 * Re-raise an external or plugin-specific failure without losing its code or facts.
 * DSH 0.2.2 narrows the constructor to built-in codes and adds fromFailure;
 * earlier supported hosts accept arbitrary codes in the constructor instead.
 *
 * @param failure - 再送出する失敗
 * @param options - `cause` などのエラーオプション
 * @returns 生成した LlmError
 */
export function llmErrorFromFailure(
	failure: LlmError["failure"],
	options?: ErrorOptions,
): LlmError {
	const llmError = LlmError as typeof LlmError & {
		fromFailure?: (
			failure: LlmError["failure"],
			options?: ErrorOptions,
		) => LlmError;
	};
	if (typeof llmError.fromFailure === "function") {
		return llmError.fromFailure(failure, options);
	}
	const legacy: unknown = Reflect.construct(LlmError, [
		failure.message,
		failure.code,
		{ ...failure, ...options },
	]);
	if (!(legacy instanceof LlmError)) {
		throw new TypeError("LlmError construction did not produce an LlmError");
	}
	return legacy;
}

/**
 * The code for an account Google has disabled for a terms-of-service violation.
 *
 * The cast is deliberate. `BuiltinLlmFailureCode` is a closed union of the
 * codes dsh-llm ships, and none of them distinguishes a permanently suspended
 * account from a broken credential; widening that union is upstream's call, not
 * this plugin's. At runtime an LlmError accepts any non-empty string as its
 * code, so the value survives construction and reaches the UI intact, where
 * rendering previously showed every `AUTH` as an invalid API key and hid the
 * real reason the account was rejected.
 */
export const ACCOUNT_SUSPENDED_CODE =
	"ACCOUNT_SUSPENDED" as ConstructorParameters<typeof LlmError>[1];

/**
 * Optional per-call hooks {@link httpLlmError} uses to read a rate-limit window or diagnostic headers.
 */
export interface HttpLlmErrorOptions {
	// The calling provider's reader for the instant its rate-limit window
	// reopens. Consulted on a 429 only, and there ahead of the generic
	// `retry-after` header, because a provider's own field names the window while
	// `retry-after` often names a short backoff.
	rateLimitReset?: RateLimitResetReader;
	// Diagnostic sink for a 429 that disclosed no reset instant this code recognizes.
	onWarn?: (message: string) => void;

	// Non-secret response header carrying a provider-issued request id (e.g.
	// `x-github-request-id` for Copilot). When present and non-empty, attached
	// to `LlmError.failure.requestId` and included in the error message for
	// diagnostics.
	requestIdHeader?: string;
}

/**
 * Decide whether a 403 body reports an account Google has disabled for a
 * terms-of-service violation.
 *
 * Antigravity and Cloud Code Private API answer a ToS ban with a Google RPC
 * error carrying `details[].reason: "TOS_VIOLATION"`, an appeal URL, and the
 * wording "This service has been disabled in this account for violation of
 * Terms of Service". That is a permanent state of the account, not a rejected
 * request: re-authenticating cannot lift it and only an appeal can. Matching the
 * reason token rather than parsing the envelope keeps this working across the
 * response's positional variations, and the whole body is searched so a detail
 * object beyond the displayed 500-character prefix still decides the code.
 * @param body - the complete response body.
 * @returns whether the body carries the ToS-violation reason.
 */
function googleAccountSuspended(body: string): boolean {
	return body.includes("TOS_VIOLATION");
}

/**
 * Read the provider-issued request id from a response header.
 *
 * @param response - the failed response.
 * @param header - the header name, when the provider has one.
 * @returns the trimmed non-empty id, or undefined.
 */
function requestIdOf(
	response: Response,
	header: string | undefined,
): string | undefined {
	const raw =
		header === undefined ? undefined : response.headers.get(header)?.trim();
	return raw !== undefined && raw.length > 0 ? raw : undefined;
}

/**
 * Map a non-2xx response onto a stable error code.
 *
 * @param status - the HTTP status.
 * @param body - the complete response body.
 * @param shown - the display-truncated body.
 * @returns the error code.
 */
function codeOfFailure(
	status: number,
	body: string,
	shown: string,
): ConstructorParameters<typeof LlmError>[1] {
	// A 403 covers two unrelated failures: a credential this route will not
	// accept, and an account Google has permanently disabled. Only the former is
	// an authentication problem; classifying the ban as `AUTH` showed it to the
	// user as an invalid API key, so the real reason never reached the surface.
	// A 401 is always about the credential itself and is never a ToS ban.
	if (status === 401) {
		return "AUTH";
	}
	if (status === 403) {
		return googleAccountSuspended(body) ? ACCOUNT_SUSPENDED_CODE : "AUTH";
	}
	if (status === 429) {
		return "RATE_LIMIT";
	}
	if (isQuotaExceededError(shown)) {
		return QUOTA_EXCEEDED_CODE;
	}
	if (status === 400 && isContextWindowExceededError(shown)) {
		return CONTEXT_WINDOW_EXCEEDED_CODE;
	}
	if (status === 408 || status === 504) {
		return "TIMEOUT";
	}
	if (status >= 500) {
		return "SERVER";
	}
	return `HTTP_${String(status)}` as `HTTP_${number}`;
}

/**
 * Build an LlmError from a non-2xx provider response, mapping the status to a
 * stable code and, for a rate-limited request, the disclosed reset instant to
 * the `providerRetryAfterMs` the retry plugin waits out.
 *
 * A 429 classifies as `RATE_LIMIT` on the strength of the status alone, ahead
 * of the quota-wording check. On these routes there is no terminal quota to
 * distinguish: a subscription has no balance to top up, only a window that
 * reopens, and providers announce an exhausted window with wording
 * (`usage_limit_reached`) the shared classifier reads as permanent.
 *
 * @param response - the failed response.
 * @param label - diagnostic prefix naming the provider API.
 * @param options - the calling provider's rate-limit reader and warning sink.
 * @returns the classified error.
 */
export async function httpLlmError(
	response: Response,
	label: string,
	options: HttpLlmErrorOptions = {},
): Promise<LlmError> {
	let body = "";
	try {
		body = await response.text();
	} catch {
		// Only swallow error-body reading: the HTTP status still identifies the failure.
	}
	// Truncated for display only; the readers below need the whole body to parse it.
	const shown = body.slice(0, 500);
	const requestId = requestIdOf(response, options.requestIdHeader);
	const requestTag =
		requestId === undefined || options.requestIdHeader === undefined
			? ""
			: ` [${options.requestIdHeader}: ${requestId}]`;
	const message =
		shown.length > 0
			? `${label} error (HTTP ${String(response.status)})${requestTag}: ${shown}`
			: `${label} error (HTTP ${String(response.status)})${requestTag}`;
	const code = codeOfFailure(response.status, body, shown);
	const now = Date.now();
	// The provider's reader runs on a 429 and nowhere else. Providers attach
	// their rate-limit headers to every response, so reading them on a transient
	// 500 would report the current window's rollover — hours out — as the delay
	// before retrying a failure that has nothing to do with the window, and the
	// retry plugin honours `providerRetryAfterMs` for every retryable code.
	// `retry-after` stays readable on any status: there it is a real backoff the
	// provider asked for (a 503 shedding load), not a window snapshot.
	//
	// On a 429 the provider's own field wins outright rather than being raced
	// against `retry-after`: a rejected window often carries both, and the
	// generic header then names a short backoff that would burn the retry budget
	// re-hitting the same closed window.
	const rateLimited = response.status === 429;
	const reset = rateLimited
		? (options.rateLimitReset?.(response, body, now) ??
			googleQuotaReset(body, now) ??
			retryAfterInstant(response, now))
		: retryAfterInstant(response, now);
	if (reset === undefined && rateLimited) {
		options.onWarn?.(`${label}: ${rateLimitDiagnostics(response, body)}`);
	}
	return new LlmError(message, code, {
		status: response.status,
		...(reset === undefined
			? {}
			: { providerRetryAfterMs: waitFromReset(reset, now) }),
		...(requestId === undefined
			? {}
			: { requestId: requestId as ProviderRequestId }),
	});
}

/**
 * Read a Google RPC quota reset from a 429 body.
 *
 * Antigravity discloses the window in `quotaResetDelay` and
 * `quotaResetTimeStamp` and supplies no rate-limit reader. A wait beyond the
 * route's delay ceiling makes the retry plugin fail the turn immediately
 * rather than spending its local retry budget on a closed window. The
 * relative delay wins: it is measured from this response, so a skewed local
 * clock cannot stretch or erase it the way it would an absolute timestamp.
 * @param body - the complete response body.
 * @param now - the current epoch milliseconds.
 * @returns the reset instant, or undefined when the body does not name one.
 */
function googleQuotaReset(body: string, now: number): number | undefined {
	const delay = /"quotaResetDelay"\s*:\s*"([^"]+)"/.exec(body)?.[1];
	if (delay !== undefined) {
		const ms = durationMs(delay);
		if (ms !== undefined && ms > 0) {
			return now + ms;
		}
	}
	const stamp = /"quotaResetTimeStamp"\s*:\s*"([^"]+)"/.exec(body)?.[1];
	if (stamp === undefined) {
		return undefined;
	}
	const instant = Date.parse(stamp);
	return Number.isFinite(instant) && instant > now ? instant : undefined;
}

/**
 * Parse a response's `retry-after` header (seconds) into milliseconds.
 *
 * @param response - the failed response.
 * @returns the delay in ms, or undefined when absent/unusable.
 */
export function parseRetryAfterMs(response: Response): number | undefined {
	const retryAfter = response.headers.get("retry-after");
	if (retryAfter === null) {
		return undefined;
	}
	const seconds = Number(retryAfter);
	return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
}

/**
 * Classify a thrown fetch failure. Caller cancellation maps to ABORTED, idle
 * expiry to TIMEOUT, and everything else (DNS, TLS, refused connection) to
 * TRANSPORT with the cause chained.
 *
 * @param label - diagnostic prefix naming the provider API.
 * @param error - the thrown value.
 * @param watchdog - the request's idle watchdog.
 * @param caller - the request's own abort signal, when present.
 * @returns the classified error.
 */
export function mapFetchFailure(
	label: string,
	error: unknown,
	watchdog: IdleWatchdog,
	caller: AbortSignal | undefined,
): LlmError {
	if (watchdog.timedOut()) {
		return new LlmError(`${label} stream idle timeout`, "TIMEOUT", {
			cause: error,
		});
	}
	if (caller?.aborted === true) {
		return new LlmError(`${label} request aborted by caller`, "ABORTED", {
			cause: error,
		});
	}
	if (error instanceof LlmError) {
		return error;
	}
	return new LlmError(`${label} request failed`, "TRANSPORT", { cause: error });
}
