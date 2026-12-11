import { FALLBACK_VSCODE_VERSION } from "./constants.js";

/**
 * VS Code Copilot Chat 拡張機能からのリクエストとして識別されるためのヘッダー一式
 * Copilot API は、エディターの識別情報がないリクエストを拒否する
 *
 * @param hasVision - リクエストに画像入力が含まれるかどうか
 * @param vscodeVersion - {@link latestVsCodeVersion} が返す Editor-Version の値
 * @returns Copilot API のリクエストに追加するヘッダー
 */
export function copilotHeaders(
	hasVision = false,
	vscodeVersion = FALLBACK_VSCODE_VERSION,
): Record<string, string> {
	return {
		"user-agent": "GitHubCopilotChat/0.35.0",
		"editor-version": `vscode/${vscodeVersion}`,
		"editor-plugin-version": "copilot-chat/0.35.0",
		"copilot-integration-id": "vscode-chat",
		"openai-intent": "conversation-edits",
		"x-github-api-version": "2026-06-01",
		...(hasVision ? { "copilot-vision-request": "true" } : {}),
	};
}
