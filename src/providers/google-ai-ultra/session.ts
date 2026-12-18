import type { EcPrivateJwk } from "./dpop.js";

export interface GoogleAiUltraSession {
	accessToken: string;
	refreshToken: string;
	expiresAt: number;
	clientId: string;
	sub: string;
	account?: string;
	name?: string;
	scopes: string;
	dpopKey: EcPrivateJwk;
	dpopNonce?: string;
	refreshTokenExpiresAt?: number;
}

export function sameGoogleGrant(
	a: GoogleAiUltraSession,
	b: GoogleAiUltraSession,
): boolean {
	// A rotated refresh token is not a new grant; a new sign-in uses a different DPoP key.
	return (
		a.clientId === b.clientId && a.sub === b.sub && a.dpopKey.d === b.dpopKey.d
	);
}
