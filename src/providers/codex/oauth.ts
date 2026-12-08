import { decodeJwtPayload } from "../../auth/jwt.js";
import type { FlowSpec } from "../../auth/oauth-flow.js";
import type { CodexSession } from "../../auth/session-types.js";
import { proxiedFetch } from "../../core/http.js";
import { isRecord } from "../../core/is-record.js";
import {
	OAuthEndpointError,
	oauthEndpointError,
} from "../../core/oauth-error.js";
import {
	CODEX_AUTHORIZE_URL,
	CODEX_CLIENT_ID,
	CODEX_TOKEN_URL,
} from "./constants.js";

const CODEX_SCOPE =
	"openid profile email offline_access api.connectors.read api.connectors.invoke";
const CODEX_CALLBACK_PATH = "/auth/callback";

/** Refresh-grant rejections that mean the login is gone for good. */
const PERMANENT_REFRESH_CODES = new Set([
	"refresh_token_expired",
	"refresh_token_reused",
	"refresh_token_invalidated",
	"invalid_grant",
]);

/**
 * Static codex flow facts for the OAuth flow engine.
 */
export const codexFlow: FlowSpec = {
	callbackPath: CODEX_CALLBACK_PATH,
	listen: { host: "localhost", ports: [1455, 1457] },
	buildAuthorizeUrl({ redirectUri, state, pkce }) {
		const params = new URLSearchParams({
			response_type: "code",
			client_id: CODEX_CLIENT_ID,
			redirect_uri: redirectUri,
			scope: CODEX_SCOPE,
			code_challenge: pkce.challenge,
			code_challenge_method: "S256",
			state,
			id_token_add_organizations: "true",
			codex_cli_simplified_flow: "true",
			originator: "codex_cli_rs",
		});
		return `${CODEX_AUTHORIZE_URL}?${params.toString()}`;
	},
};

/** Token endpoint response shape (subset). */
interface CodexTokenResponse {
	access_token?: string;
	refresh_token?: string;
	expires_in?: number;
	id_token?: string;
}

/** Keep only the token fields that arrived with their expected type. */
function parseTokenResponse(value: unknown): CodexTokenResponse {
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
		...(typeof value.id_token === "string" ? { id_token: value.id_token } : {}),
	};
}

/** Pull `chatgpt_account_id` out of an id token payload. */
function accountIdOf(idToken: string | undefined): string {
	const payload = idToken === undefined ? undefined : decodeJwtPayload(idToken);
	const auth = payload?.["https://api.openai.com/auth"];
	const accountId = isRecord(auth) ? auth.chatgpt_account_id : undefined;
	if (typeof accountId !== "string" || accountId.length === 0) {
		throw new Error(
			"codex login did not return a chatgpt account id; cannot use the subscription",
		);
	}
	return accountId;
}

/**
 * User identity claims decoded from a codex id token.
 */
export interface CodexProfileClaims {
	emailAddress?: string;
	planType?: string;
}

/**
 * Decode the user-identity claims of a codex id token (pure, cheap — no
 * verification, same trust posture as {@link accountIdOf}). Claim paths
 * mirror codex-rs `login/src/token_data.rs`: the email is the top-level
 * `email` claim, falling back to `https://api.openai.com/profile`.email; the
 * plan is `https://api.openai.com/auth`.chatgpt_plan_type.
 *
 * @param idToken - a stored or freshly issued id token, when present.
 * @returns whichever claims the token carried; empty when undecodable.
 */
export function codexProfileClaims(
	idToken: string | undefined,
): CodexProfileClaims {
	const payload = idToken === undefined ? undefined : decodeJwtPayload(idToken);
	if (payload === undefined) {
		return {};
	}
	const profile = payload["https://api.openai.com/profile"];
	const profileEmail = isRecord(profile) ? profile.email : undefined;
	const email = payload.email ?? profileEmail;
	const auth = payload["https://api.openai.com/auth"];
	const plan = isRecord(auth) ? auth.chatgpt_plan_type : undefined;
	return {
		...(typeof email === "string" && email.length > 0
			? { emailAddress: email }
			: {}),
		...(typeof plan === "string" && plan.length > 0 ? { planType: plan } : {}),
	};
}

/**
 * Expiry of a token response in epoch milliseconds; expires_in wins, JWT exp is the fallback.
 *
 * @param tokens - the token endpoint response
 * @param accessToken - the access token whose JWT exp is the fallback
 * @returns the expiry, or undefined when neither source gives one
 */
function codexExpiresAt(
	tokens: CodexTokenResponse,
	accessToken: string,
): number | undefined {
	if (typeof tokens.expires_in === "number" && tokens.expires_in > 0) {
		return Date.now() + tokens.expires_in * 1000;
	}
	const exp = decodeJwtPayload(accessToken)?.exp;
	return typeof exp === "number" && exp > 0 ? exp * 1000 : undefined;
}

/** Build a session from a token response; expires_in wins, JWT exp is the fallback. */
function codexSession(
	tokens: CodexTokenResponse,
	fallback?: CodexSession,
): CodexSession {
	if (
		typeof tokens.access_token !== "string" ||
		tokens.access_token.length === 0
	) {
		throw new Error("codex token endpoint returned no access token");
	}
	const refreshToken = tokens.refresh_token ?? fallback?.refreshToken;
	if (refreshToken === undefined) {
		throw new Error("codex token endpoint returned no refresh token");
	}
	const expiresAt = codexExpiresAt(tokens, tokens.access_token);
	if (expiresAt === undefined) {
		throw new Error("codex token endpoint returned no usable expiry");
	}
	// Identity claims come from the freshest id token; a refresh that omits
	// one keeps the claims the stored session already had.
	const idToken = tokens.id_token ?? fallback?.idToken;
	const claims = {
		...(fallback?.emailAddress === undefined
			? {}
			: { emailAddress: fallback.emailAddress }),
		...(fallback?.planType === undefined
			? {}
			: { planType: fallback.planType }),
		...codexProfileClaims(tokens.id_token),
	};
	return {
		accessToken: tokens.access_token,
		refreshToken,
		expiresAt,
		accountId:
			tokens.id_token === undefined && fallback !== undefined
				? fallback.accountId
				: accountIdOf(tokens.id_token),
		...(idToken === undefined ? {} : { idToken }),
		...claims,
	};
}

/**
 * Exchange an authorization code for a codex session (form-encoded grant).
 *
 * @param code - the authorization code from the callback.
 * @param verifier - the PKCE verifier minted for the attempt.
 * @param redirectUri - the attempt's redirect URI.
 * @returns the session to store.
 */
export async function exchangeCodexCode(
	code: string,
	verifier: string,
	redirectUri: string,
): Promise<CodexSession> {
	const response = await proxiedFetch(CODEX_TOKEN_URL, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			code,
			redirect_uri: redirectUri,
			client_id: CODEX_CLIENT_ID,
			code_verifier: verifier,
		}).toString(),
	});
	if (!response.ok) {
		throw await oauthEndpointError(response, "codex");
	}
	return codexSession(parseTokenResponse(await response.json()));
}

/**
 * Refresh a codex session (JSON grant — unlike the code exchange).
 *
 * @param session - the stored session.
 * @returns the fresh session to store.
 */
export async function refreshCodex(
	session: CodexSession,
): Promise<CodexSession> {
	const response = await proxiedFetch(CODEX_TOKEN_URL, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			client_id: CODEX_CLIENT_ID,
			grant_type: "refresh_token",
			refresh_token: session.refreshToken,
		}),
	});
	if (!response.ok) {
		throw await oauthEndpointError(response, "codex");
	}
	return codexSession(parseTokenResponse(await response.json()), session);
}

/**
 * Whether a codex refresh failure means the login is permanently gone.
 *
 * @param error - the thrown refresh error.
 * @returns true when re-login is the only fix.
 */
export function isCodexPermanentRefreshError(error: unknown): boolean {
	return (
		error instanceof OAuthEndpointError &&
		error.oauthCode !== undefined &&
		PERMANENT_REFRESH_CODES.has(error.oauthCode)
	);
}
