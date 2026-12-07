import { proxiedFetch } from "../core/http.js";
import { CodexWebSearchProvider } from "../providers/codex/search.js";
import { createImageGenerateTool } from "../tools/image-generate.js";
import { registerWithAlias } from "../tools/registration.js";
import { createVideoGenerateTool } from "../tools/video-generate.js";
import { createXSearchTool } from "../tools/x-search.js";
import type { Runtime } from "./runtime.js";

/**
 * Registers Codex behind the host's native web_search tool when the `web`
 * capability seam is mounted. The Codex switch gates this provider's
 * `available()` rather than the tool itself: turned off, the seam picks another
 * registered provider, whereas denying the tool per agent would take
 * web_search away from every other provider in the composition.
 *
 * @param runtime - プラグインのランタイム
 */
export function registerCodexWebSearch(runtime: Runtime): void {
	const tokens = runtime.codexTokens;
	if (tokens === undefined) {
		return;
	}
	runtime.ctx.inject(["web"], (webCtx) => {
		webCtx.web.registerSearchProvider(
			new CodexWebSearchProvider({
				tokens,
				enabled: () => runtime.preferences.toolEnabled("codex", "web_search"),
				fetchFn: proxiedFetch,
			}),
		);
	});
}

/**
 * Registers x_search, video_generate and image_generate once the optional
 * `tools` service exists. x_search and video_generate follow the grok provider;
 * image_generate prefers the codex provider and falls back to grok.
 *
 * @param runtime - プラグインのランタイム
 */
export function registerSubscriptionTools(runtime: Runtime): void {
	const { ctx, preferences } = runtime;
	ctx.inject(["tools"], (toolsCtx) => {
		const { codexTokens, grokTokens } = runtime;
		const registeredNames = new Map<string, string>();
		if (grokTokens !== undefined) {
			for (const definition of [
				createXSearchTool({ tokens: grokTokens }),
				createVideoGenerateTool({ tokens: grokTokens }),
			]) {
				const result = registerWithAlias(toolsCtx.tools, definition);
				if (result !== undefined) {
					registeredNames.set(definition.name, result.name);
				}
			}
		}
		if (codexTokens !== undefined || grokTokens !== undefined) {
			const result = registerWithAlias(
				toolsCtx.tools,
				createImageGenerateTool({
					imagePool: runtime.imagePool,
					...(codexTokens === undefined ? {} : { codexTokens }),
					...(grokTokens === undefined ? {} : { grokTokens }),
					resolveAttachments: runtime.resolveAttachments,
					resolveLlm: () => ctx.get("llm"),
					providerEnabled: (provider, createdAt) =>
						preferences.toolEnabled(provider, "image_generate", createdAt),
				}),
			);
			if (result !== undefined) {
				registeredNames.set("image_generate", result.name);
			}
		}
		toolsCtx.on("agent/created", ({ agent }) => {
			const at = agent.session.header.createdAt;
			const deny: string[] = [];
			if (grokTokens !== undefined) {
				for (const tool of ["x_search", "video_generate"] as const) {
					const registered = registeredNames.get(tool);
					if (
						registered !== undefined &&
						!preferences.toolEnabled("grok", tool, at)
					) {
						deny.push(registered);
					}
				}
			}
			if (
				(codexTokens !== undefined || grokTokens !== undefined) &&
				!(
					codexTokens !== undefined &&
					preferences.toolEnabled("codex", "image_generate", at)
				) &&
				!(
					grokTokens !== undefined &&
					preferences.toolEnabled("grok", "image_generate", at)
				)
			) {
				const registered = registeredNames.get("image_generate");
				if (registered !== undefined) {
					deny.push(registered);
				}
			}
			if (deny.length) {
				agent.ctx.tools.restrict({ deny });
			}
			return undefined;
		});
	});
}
