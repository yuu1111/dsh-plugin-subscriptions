import type { StoredSession } from "../../auth/session-types.js";
import { AccountTokenManager } from "../../providers/base/accounts.js";
import { GoogleAiUltraAdapter } from "../../providers/google-ai-ultra/adapter.js";
import type { GoogleAiUltraCredentials } from "../../providers/google-ai-ultra/config.js";
import {
	GOOGLE_AI_ULTRA_PREEMPT_MS,
	isGoogleAiUltraPermanentRefreshError,
	refreshGoogleAiUltra,
} from "../../providers/google-ai-ultra/oauth.js";
import type { GoogleAiUltraSession } from "../../providers/google-ai-ultra/session.js";
import { sameGoogleGrant } from "../../providers/google-ai-ultra/session.js";
import { defaultEffortOf } from "../../settings/model-defaults.js";
import type { Runtime } from "../runtime.js";

export function createGoogleAiUltraProvider(
	runtime: Runtime,
	credentials: GoogleAiUltraCredentials,
): void {
	const provider = "google-ai-ultra";
	const tokens = new AccountTokenManager<GoogleAiUltraSession>({
		provider,
		displayName: "Google AI Ultra",
		sameGrant: sameGoogleGrant,
		makeOptions: () => ({
			preemptMs: GOOGLE_AI_ULTRA_PREEMPT_MS,
			refresh: (session) => refreshGoogleAiUltra(session, credentials),
			isPermanent: isGoogleAiUltraPermanentRefreshError,
		}),
		onAccountRemoved: (account) => runtime.authChanged(provider, account),
	});
	const adapter = new GoogleAiUltraAdapter({
		clientId: credentials.clientId,
		models: runtime.resolved.catalog[provider],
		streamIdleTimeoutMs: runtime.resolved.streamIdleTimeoutMs,
		tokens,
		resolveAttachments: runtime.resolveAttachments,
		defaultEffortOf: (model) => defaultEffortOf(provider, model),
	});
	runtime.accountTokens.set(
		provider,
		tokens as AccountTokenManager<StoredSession>,
	);
	runtime.adapters.set(provider, adapter);
	runtime.handles.set(provider, runtime.register(provider, adapter));
}
