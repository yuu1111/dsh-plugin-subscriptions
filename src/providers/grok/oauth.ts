import { decodeJwtPayload } from "../../auth/jwt.js";
import type { FlowSpec } from "../../auth/oauth-flow.js";
import type { GrokSession } from "../../auth/session-types.js";
import { proxiedFetch } from "../../core/http.js";
import { isRecord } from "../../core/is-record.js";
import {
	OAuthEndpointError,
	oauthEndpointError,
} from "../../core/oauth-error.js";
import {
	GROK_CALLBACK_PATH,
	GROK_CLIENT_ID,
	GROK_DISCOVERY_URL,
	GROK_SCOPE,
} from "./constants.js";

/**
 * Discovered OIDC endpoints for the xAI authorization server.
 */
export interface GrokDiscovery {
	authorizationEndpoint: string;
	tokenEndpoint: string;
}

/** A discovered URL must be https on x.ai or a subdomain; anything else is a hostile document. */
function assertXaiEndpoint(url: string, field: string): string {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch (error) {
		throw new Error(`grok OIDC discovery returned an invalid ${field}`, {
			cause: error,
		});
	}
	if (
		parsed.protocol !== "https:" ||
		(parsed.hostname !== "x.ai" && !parsed.hostname.endsWith(".x.ai"))
	) {
		throw new Error(`grok OIDC discovery returned a non-x.ai ${field}: ${url}`);
	}
	return url;
}

let discoveryCache: GrokDiscovery | undefined;

/**
 * Resolve the xAI OIDC endpoints (cached after the first fetch).
 *
 * @returns validated authorization and token endpoints.
 */
export async function grokDiscovery(): Promise<GrokDiscovery> {
	if (discoveryCache !== undefined) {
		return discoveryCache;
	}
	const response = await proxiedFetch(GROK_DISCOVERY_URL);
	if (!response.ok) {
		throw await oauthEndpointError(response, "grok OIDC discovery");
	}
	const document: unknown = await response.json();
	if (
		!isRecord(document) ||
		typeof document.authorization_endpoint !== "string" ||
		typeof document.token_endpoint !== "string"
	) {
		throw new Error("grok OIDC discovery document is missing endpoints");
	}
	discoveryCache = {
		authorizationEndpoint: assertXaiEndpoint(
			document.authorization_endpoint,
			"authorization_endpoint",
		),
		tokenEndpoint: assertXaiEndpoint(document.token_endpoint, "token_endpoint"),
	};
	return discoveryCache;
}

/**
 * Build the grok flow facts for the OAuth flow engine (async because the
 * authorize URL comes from OIDC discovery).
 *
 * @returns the flow spec for one attempt.
 */
export async function grokFlow(): Promise<FlowSpec> {
	const discovery = await grokDiscovery();
	return {
		callbackPath: GROK_CALLBACK_PATH,
		listen: { host: "127.0.0.1", ports: [56121] },
		buildAuthorizeUrl({ redirectUri, state, pkce, nonce }) {
			const params = new URLSearchParams({
				response_type: "code",
				client_id: GROK_CLIENT_ID,
				redirect_uri: redirectUri,
				scope: GROK_SCOPE,
				code_challenge: pkce.challenge,
				code_challenge_method: "S256",
				state,
				nonce,
				plan: "generic",
				referrer: "dsh-plugin-subscriptions",
			});
			return `${discovery.authorizationEndpoint}?${params.toString()}`;
		},
	};
}

/** Token endpoint response shape (subset). */
interface GrokTokenResponse {
	access_token?: string;
	refresh_token?: string;
	expires_in?: number;
	id_token?: string;
	scope?: string;
}

/** Keep only the token fields that arrived with their expected type. */
function parseTokenResponse(value: unknown): GrokTokenResponse {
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
		...(typeof value.scope === "string" ? { scope: value.scope } : {}),
	};
}

/**
 * Display names for the numeric `tier` claim xAI stamps on OAuth access
 * tokens (the `prod_auth.SubscriptionTier` proto enum; the mapping mirrors
 * grok-build's `jwt_tier_claim`). Unknown values fall through to the raw
 * number so a future tier still shows something.
 */
const GROK_TIER_NAMES: Record<number, string> = {
	0: "Free",
	1: "SuperGrok",
	2: "X Basic",
	3: "X Premium",
	4: "X Premium+",
	5: "SuperGrok Heavy",
	6: "SuperGrok Lite",
	7: "SuperGrok Plus",
};

/**
 * The subscription tier encoded in a grok access token's `tier` claim (no
 * verification — same trust posture as the other claim reads).
 *
 * @param accessToken - the stored access token.
 * @returns the display tier name, or undefined when the claim is absent.
 */
export function grokTierName(accessToken: string): string | undefined {
	const tier = decodeJwtPayload(accessToken)?.tier;
	if (typeof tier !== "number" || !Number.isInteger(tier)) {
		return undefined;
	}
	return GROK_TIER_NAMES[tier] ?? String(tier);
}

/** Pick a display account from an id token's claims. */
function grokAccount(idToken: string | undefined): string | undefined {
	const payload = idToken === undefined ? undefined : decodeJwtPayload(idToken);
	const claim =
		payload?.email ??
		payload?.preferred_username ??
		payload?.name ??
		payload?.sub;
	return typeof claim === "string" && claim.length > 0 ? claim : undefined;
}

/** Build a session from a token response. */
function grokSession(
	tokens: GrokTokenResponse,
	tokenEndpoint: string,
	fallbackRefreshToken?: string,
): GrokSession {
	if (
		typeof tokens.access_token !== "string" ||
		tokens.access_token.length === 0
	) {
		throw new Error("grok token endpoint returned no access token");
	}
	const refreshToken = tokens.refresh_token ?? fallbackRefreshToken;
	if (refreshToken === undefined) {
		throw new Error("grok token endpoint returned no refresh token");
	}
	if (typeof tokens.expires_in !== "number" || tokens.expires_in <= 0) {
		throw new Error("grok token endpoint returned no usable expiry");
	}
	const account = grokAccount(tokens.id_token);
	return {
		accessToken: tokens.access_token,
		refreshToken,
		expiresAt: Date.now() + tokens.expires_in * 1000,
		tokenEndpoint,
		...(typeof tokens.scope === "string" ? { scopes: tokens.scope } : {}),
		...(account === undefined ? {} : { account }),
	};
}

/**
 * Exchange an authorization code for a grok session (form-encoded grant that
 * echoes the PKCE challenge as well as the verifier, per the xAI flow).
 * A 403 here means the X plan lacks the API OAuth entitlement.
 *
 * @param code - the authorization code from the callback.
 * @param verifier - the PKCE verifier minted for the attempt.
 * @param redirectUri - the attempt's redirect URI.
 * @param challenge - the PKCE challenge sent at authorize time.
 * @returns the session to store.
 */
export async function exchangeGrokCode(
	code: string,
	verifier: string,
	redirectUri: string,
	challenge: string,
): Promise<GrokSession> {
	const discovery = await grokDiscovery();
	const response = await proxiedFetch(discovery.tokenEndpoint, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			client_id: GROK_CLIENT_ID,
			code,
			redirect_uri: redirectUri,
			code_verifier: verifier,
			code_challenge: challenge,
			code_challenge_method: "S256",
		}).toString(),
	});
	if (response.status === 403) {
		throw new OAuthEndpointError(
			"grok token endpoint refused the exchange (HTTP 403): your X plan does not include " +
				"the API OAuth entitlement; an X Premium or xAI subscription with API access is required",
			403,
		);
	}
	if (!response.ok) {
		throw await oauthEndpointError(response, "grok");
	}
	return grokSession(
		parseTokenResponse(await response.json()),
		discovery.tokenEndpoint,
	);
}

/**
 * Refresh a grok session (form-encoded grant).
 *
 * @param session - the stored session.
 * @returns the fresh session to store.
 */
export async function refreshGrok(session: GrokSession): Promise<GrokSession> {
	const response = await proxiedFetch(session.tokenEndpoint, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "refresh_token",
			client_id: GROK_CLIENT_ID,
			refresh_token: session.refreshToken,
		}).toString(),
	});
	if (!response.ok) {
		throw await oauthEndpointError(response, "grok");
	}
	const next = grokSession(
		parseTokenResponse(await response.json()),
		session.tokenEndpoint,
		session.refreshToken,
	);
	return {
		...next,
		...(session.account === undefined ? {} : { account: session.account }),
		...(next.scopes === undefined && session.scopes !== undefined
			? { scopes: session.scopes }
			: {}),
	};
}

/**
 * Whether a grok refresh failure means the login is permanently gone.
 *
 * @param error - the thrown refresh error.
 * @returns true when re-login is the only fix.
 */
export function isGrokPermanentRefreshError(error: unknown): boolean {
	return (
		error instanceof OAuthEndpointError && error.oauthCode === "invalid_grant"
	);
}
