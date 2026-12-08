import { FALLBACK_VSCODE_VERSION } from "./constants.js";

/**
 * Header set presenting requests as the VS Code Copilot Chat extension; the
 * Copilot API rejects traffic without an editor identity.
 *
 * @param hasVision - whether the request carries image input.
 * @param vscodeVersion - Editor-Version value from {@link latestVsCodeVersion}.
 * @returns headers to merge into Copilot API requests.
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
