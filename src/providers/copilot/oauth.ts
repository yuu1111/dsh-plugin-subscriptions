import type { DeviceFlowSpec } from "../../auth/device-flow.js";
import type { CopilotSession } from "../../auth/session-types.js";
import type { FetchFn } from "../../core/async.js";
import { proxiedFetch } from "../../core/http.js";
import { isRecord } from "../../core/is-record.js";
import {
	OAuthEndpointError,
	oauthEndpointError,
} from "../../core/oauth-error.js";
import {
	COPILOT_CLIENT_ID,
	COPILOT_DEVICE_CODE_URL,
	COPILOT_DEVICE_TOKEN_URL,
	COPILOT_SCOPE,
	COPILOT_TOKEN_URL,
	GITHUB_USER_URL,
} from "./constants.js";
import { copilotHeaders } from "./headers.js";
import { latestVsCodeVersion } from "./vscode-version.js";

/**
 * The device-flow facts for the auth controller's DeviceFlowManager.
 *
 * @returns the flow spec for one attempt.
 */
export function copilotDeviceFlow(): DeviceFlowSpec {
	return {
		clientId: COPILOT_CLIENT_ID,
		scope: COPILOT_SCOPE,
		deviceCodeUrl: COPILOT_DEVICE_CODE_URL,
		tokenUrl: COPILOT_DEVICE_TOKEN_URL,
	};
}

/** Copilot token-exchange response shape (subset). */
interface CopilotTokenWire {
	token?: string;
	// Epoch SECONDS at which the Copilot API token expires.
	expires_at?: number;
}

/** The freshly exchanged Copilot API token half of a session. */
interface CopilotTokenPair {
	accessToken: string;
	expiresAt: number;
}

/**
 * Exchange a long-lived GitHub OAuth token for a short-lived Copilot API
 * token. A 401/403 means the GitHub token is revoked or the account lost its
 * Copilot subscription — permanent, re-login required.
 *
 * @param githubToken - the GitHub OAuth token from the device flow.
 * @param fetchFn - fetch implementation (injectable for tests).
 * @returns the Copilot API token and its expiry.
 */
export async function exchangeCopilotToken(
	githubToken: string,
	fetchFn: FetchFn = proxiedFetch,
): Promise<CopilotTokenPair> {
	const response = await fetchFn(COPILOT_TOKEN_URL, {
		headers: {
			authorization: `Bearer ${githubToken}`,
			accept: "application/json",
			...copilotHeaders(false, await latestVsCodeVersion(fetchFn)),
		},
	});
	if (!response.ok) {
		throw await oauthEndpointError(response, "copilot");
	}
	const body: unknown = await response.json();
	const wire: CopilotTokenWire = isRecord(body)
		? {
				...(typeof body.token === "string" ? { token: body.token } : {}),
				...(typeof body.expires_at === "number"
					? { expires_at: body.expires_at }
					: {}),
			}
		: {};
	if (wire.token === undefined || wire.token.length === 0) {
		throw new Error("copilot token endpoint returned no token");
	}
	return {
		accessToken: wire.token,
		// A missing expiry falls back to a conservative 25 minutes (the tokens
		// typically live ~30).
		expiresAt:
			typeof wire.expires_at === "number" && wire.expires_at > 0
				? wire.expires_at * 1000
				: Date.now() + 25 * 60_000,
	};
}

/**
 * Complete a device-flow login: exchange the GitHub token for a Copilot API
 * token and read the GitHub login name for the status display.
 *
 * @param githubToken - the GitHub OAuth token the device flow released.
 * @param fetchFn - fetch implementation (injectable for tests).
 * @returns the session to store.
 */
export async function completeCopilotLogin(
	githubToken: string,
	fetchFn: FetchFn = proxiedFetch,
): Promise<CopilotSession> {
	const pair = await exchangeCopilotToken(githubToken, fetchFn);
	let account: string | undefined;
	try {
		const response = await fetchFn(GITHUB_USER_URL, {
			headers: {
				authorization: `Bearer ${githubToken}`,
				accept: "application/json",
				// api.github.com only demands a user agent; no editor disguise needed.
				"user-agent": "GitHubCopilotChat/0.35.0",
			},
		});
		if (response.ok) {
			const profile: unknown = await response.json();
			if (
				isRecord(profile) &&
				typeof profile.login === "string" &&
				profile.login.length > 0
			) {
				account = profile.login;
			}
		}
	} catch {
		// A profile lookup failure must not fail the login; the session works without a display name.
	}
	return {
		accessToken: pair.accessToken,
		refreshToken: githubToken,
		expiresAt: pair.expiresAt,
		...(account === undefined ? {} : { account }),
	};
}

/**
 * Refresh a copilot session: re-exchange the long-lived GitHub token for a
 * fresh Copilot API token.
 *
 * @param session - the stored session.
 * @param fetchFn - fetch implementation (injectable for tests).
 * @returns the fresh session to store.
 */
export async function refreshCopilot(
	session: CopilotSession,
	fetchFn: FetchFn = proxiedFetch,
): Promise<CopilotSession> {
	const pair = await exchangeCopilotToken(session.refreshToken, fetchFn);
	return {
		accessToken: pair.accessToken,
		refreshToken: session.refreshToken,
		expiresAt: pair.expiresAt,
		...(session.account === undefined ? {} : { account: session.account }),
	};
}

/**
 * Whether a copilot refresh failure means the login is permanently gone.
 *
 * @param error - the thrown refresh error.
 * @returns true when re-login is the only fix (GitHub token revoked or the subscription lost).
 */
export function isCopilotPermanentRefreshError(error: unknown): boolean {
	return (
		error instanceof OAuthEndpointError &&
		(error.status === 401 || error.status === 403)
	);
}
