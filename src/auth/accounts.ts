import type { ProviderId } from "../core/provider-id.js";
import { codexProfileClaims } from "../providers/codex/oauth.js";
import type {
	AntigravitySession,
	ClaudeSession,
	CodexSession,
	CopilotSession,
	GlmSession,
	GrokSession,
	KimiSession,
	QwenSession,
	StoredSession,
} from "./session-types.js";

/**
 * ステータス用エンドポイントで表示する、保存済みセッションのアカウント情報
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
		case "kimi":
			return (session as KimiSession).account;
		case "glm":
			return (session as GlmSession).account;
		case "qwen":
			return (session as QwenSession).account;
		case "antigravity":
			return (session as AntigravitySession).account;
	}
}

/**
 * プロバイダーから通知された場合に、保存済みセッションに記録されているプラン名を返す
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
		case "glm":
			return (session as GlmSession).station;
		case "qwen":
			return (session as QwenSession).plan;
		case "kimi":
		case "grok":
			return undefined;
		case "copilot":
			return undefined;
	}
}
