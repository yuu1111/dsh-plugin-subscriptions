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
