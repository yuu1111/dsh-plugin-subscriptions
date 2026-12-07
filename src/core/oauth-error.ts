/**
 * Failure of an OAuth token or device-code endpoint, with the Retry-After it disclosed.
 */

import { parseRetryAfterMs } from "./errors.js";
import { isRecord } from "./is-record.js";

/** OAuth token-endpoint failure carrying the provider's `error` code when it sent one. */
export class OAuthEndpointError extends Error {
	/** HTTP status of the token endpoint response. */
	readonly status: number;
	/** The provider's OAuth `error` code (e.g. `invalid_grant`), when present. */
	readonly oauthCode: string | undefined;

	/**
	 * The endpoint's `retry-after`, in ms, when it sent one. Usage/models
	 * endpoints reuse this error type and can rate-limit progressively (each
	 * hit within the window extends the next one), so a caller retrying on a
	 * fixed schedule instead of honoring this can keep an account locked out
	 * indefinitely.
	 */
	readonly retryAfterMs: number | undefined;

	constructor(
		message: string,
		status: number,
		oauthCode?: string,
		retryAfterMs?: number,
	) {
		super(message);
		this.name = "OAuthEndpointError";
		this.status = status;
		this.oauthCode = oauthCode;
		this.retryAfterMs = retryAfterMs;
	}
}

/**
 * Read an OAuth JSON error body into an {@link OAuthEndpointError}. Two body
 * shapes are understood: RFC 6749 (`{ error: "invalid_grant", error_description }`)
 * and the OpenAI API envelope the auth.openai.com token endpoint now answers
 * with (`{ error: { code: "refresh_token_reused", message } }`). The code
 * must land in `oauthCode` either way — the permanent-failure classifiers
 * key on it, and an unrecognized shape would keep a dead login forever.
 * @param response - the failed token-endpoint response.
 * @param label - diagnostic prefix naming the provider.
 * @returns the error to throw.
 */
export async function oauthEndpointError(
	response: Response,
	label: string,
): Promise<OAuthEndpointError> {
	let oauthCode: string | undefined;
	let detail = "";
	try {
		const parsed: unknown = await response.json();
		if (isRecord(parsed)) {
			if (typeof parsed.error === "string") {
				oauthCode = parsed.error;
			} else if (isRecord(parsed.error)) {
				const nested = parsed.error;
				if (typeof nested.code === "string" && nested.code.length > 0) {
					oauthCode = nested.code;
				}
				if (typeof nested.message === "string") {
					detail = nested.message;
				}
			}
			if (typeof parsed.error_description === "string") {
				detail = parsed.error_description;
			}
		}
		if (detail.length === 0) {
			detail = oauthCode ?? "";
		}
	} catch {
		// Only swallow error-body parsing: the HTTP status still identifies the failure.
	}
	const message =
		detail.length > 0
			? `${label} token endpoint error (HTTP ${String(response.status)}): ${detail}`
			: `${label} token endpoint error (HTTP ${String(response.status)})`;
	return new OAuthEndpointError(
		message,
		response.status,
		oauthCode,
		parseRetryAfterMs(response),
	);
}
