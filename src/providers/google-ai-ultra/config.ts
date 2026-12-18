export interface GoogleAiUltraCredentials {
	clientId: string;
	clientSecret: string;
}

export function approvedGoogleAiUltraCredentials(
	env: NodeJS.ProcessEnv = process.env,
): GoogleAiUltraCredentials | undefined {
	if (env.GOOGLE_AI_ULTRA_APPROVED_CLIENT !== "1") {
		return undefined;
	}
	const clientId = env.GOOGLE_AI_ULTRA_CLIENT_ID?.trim();
	const clientSecret = env.GOOGLE_AI_ULTRA_CLIENT_SECRET?.trim();
	if (
		!clientId ||
		!clientSecret ||
		!/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(clientId)
	) {
		return undefined;
	}
	return { clientId, clientSecret };
}
