import type { ProviderId } from "../core/provider-id.js";
import { codexProfileClaims } from "../providers/codex/oauth.js";
import type {
	AntigravitySession,
	ClaudeSession,
	CodexSession,
	CopilotSession,
	GrokSession,
	StoredSession,
} from "./session-types.js";

/**
 * The display account of a stored session, for the status endpoint.
 *
 * @param provider - 対象プロバイダー
 * @param session - 保存済みセッション
 * @returns 表示用アカウント
 */
export function accountOf(
	provider: ProviderId,
	session: StoredSession | undefined,
): string | undefined {
	if (session === undefined) {
		return undefined;
	}
	switch (provider) {
		case "codex": {
			const codex = session as CodexSession;
			return (
				codex.emailAddress ??
				codexProfileClaims(codex.idToken).emailAddress ??
				codex.accountId
			);
		}
		case "claude":
			return (session as ClaudeSession).emailAddress;
		case "grok":
			return (session as GrokSession).account;
		case "copilot":
			return (session as CopilotSession).account;
		case "antigravity":
			return (session as AntigravitySession).account;
	}
}

/**
 * The plan name a stored session carries, when the provider told us.
 *
 * @param provider - 対象プロバイダー
 * @param session - 保存済みセッション
 * @returns プラン名
 */
export function planOf(
	provider: ProviderId,
	session: StoredSession,
): string | undefined {
	switch (provider) {
		case "codex":
			return (session as CodexSession).planType;
		case "claude":
			return (session as ClaudeSession).subscriptionType;
		case "grok":
			return undefined;
		case "copilot":
			return undefined;
	}
}
