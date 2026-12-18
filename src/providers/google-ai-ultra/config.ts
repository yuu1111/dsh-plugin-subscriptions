export interface GoogleAiUltraCredentials {
	clientId: string;
	clientSecret: string;
}

export interface GoogleAiUltraConfig {
	clientId?: string;
	clientSecretEnv?: string;
}

export function googleAiUltraClientPair(
	clientId: unknown,
	clientSecret: unknown,
): GoogleAiUltraCredentials | undefined {
	if (typeof clientId !== "string" || typeof clientSecret !== "string") {
		return undefined;
	}
	const id = clientId.trim();
	const secret = clientSecret.trim();
	return secret && /^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(id)
		? { clientId: id, clientSecret: secret }
		: undefined;
}

export function approvedGoogleAiUltraCredentials(
	env: NodeJS.ProcessEnv = process.env,
): GoogleAiUltraCredentials | undefined {
	if (env.GOOGLE_AI_ULTRA_APPROVED_CLIENT !== "1") {
		return undefined;
	}
	return googleAiUltraClientPair(
		env.GOOGLE_AI_ULTRA_CLIENT_ID,
		env.GOOGLE_AI_ULTRA_CLIENT_SECRET,
	);
}
