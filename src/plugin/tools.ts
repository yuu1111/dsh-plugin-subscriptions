import { proxiedFetch } from "../core/http.js";
import { CodexWebSearchProvider } from "../providers/codex/search.js";
import { createImageGenerateTool } from "../tools/image-generate.js";
import { registerWithAlias } from "../tools/registration.js";
import { createVideoGenerateTool } from "../tools/video-generate.js";
import { createXSearchTool } from "../tools/x-search.js";
import type { Runtime } from "./runtime.js";

/**
 * `web` の機能拡張ポイントが利用可能な場合、ホスト標準の web_search ツールの
 * プロバイダーとして Codex を登録する
 *
 * Codex の設定はツール自体ではなく、
 * このプロバイダーの `available()` を切り替える
 *
 * 無効にすると別の登録済みプロバイダーが
 * 選ばれるが、エージェント単位でツールを禁止すると、同じ構成にあるほかのプロバイダーでも
 * web_search が使えなくなる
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

type ToolRegistry = Parameters<typeof registerWithAlias>[0];

/**
 * Grok のトークンを使う x_search と video_generate を登録する
 *
 * @param registry - ホストのツールレジストリ
 * @param grokTokens - Grok トークンの取得元
 * @param registeredNames - 各ツールの登録名の格納先
 */
function registerGrokTools(
	registry: ToolRegistry,
	grokTokens: NonNullable<Runtime["grokTokens"]>,
	registeredNames: Map<string, string>,
): void {
	for (const definition of [
		createXSearchTool({ tokens: grokTokens }),
		createVideoGenerateTool({ tokens: grokTokens }),
	]) {
		const result = registerWithAlias(registry, definition);
		if (result !== undefined) {
			registeredNames.set(definition.name, result.name);
		}
	}
}

/**
 * image_generate を登録する
 *
 * Codex を優先し、使えなければ Grok に切り替える
 *
 * @param runtime - プラグインのランタイム
 * @param registry - ホストのツールレジストリ
 * @param registeredNames - ツールの登録名の格納先
 */
function registerImageTool(
	runtime: Runtime,
	registry: ToolRegistry,
	registeredNames: Map<string, string>,
): void {
	const { ctx, preferences, codexTokens, grokTokens } = runtime;
	const result = registerWithAlias(
		registry,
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

/**
 * セッションで無効になっている登録済みツールを集める
 *
 * @param runtime - プラグインのランタイム
 * @param registeredNames - ツールの正規名から実際の登録名への対応
 * @param at - セッションの作成時刻
 * @returns そのセッションで使用を禁止するツールの登録名
 */
function disabledTools(
	runtime: Runtime,
	registeredNames: ReadonlyMap<string, string>,
	at: Parameters<Runtime["preferences"]["toolEnabled"]>[2],
): string[] {
	const { preferences, codexTokens, grokTokens } = runtime;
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
	return deny;
}

/**
 * オプションの `tools` サービスが利用可能になった時点で、x_search、video_generate、
 * image_generate を登録する
 *
 * x_search と video_generate は Grok プロバイダーを使う
 * image_generate は Codex を優先し、使えなければ Grok に切り替える
 *
 * @param runtime - プラグインのランタイム
 */
export function registerSubscriptionTools(runtime: Runtime): void {
	const { ctx } = runtime;
	ctx.inject(["tools"], (toolsCtx) => {
		const { codexTokens, grokTokens } = runtime;
		const registeredNames = new Map<string, string>();
		if (grokTokens !== undefined) {
			registerGrokTools(toolsCtx.tools, grokTokens, registeredNames);
		}
		if (codexTokens !== undefined || grokTokens !== undefined) {
			registerImageTool(runtime, toolsCtx.tools, registeredNames);
		}
		toolsCtx.on("agent/created", ({ agent }) => {
			const deny = disabledTools(
				runtime,
				registeredNames,
				agent.session.header.createdAt,
			);
			if (deny.length) {
				agent.ctx.tools.restrict({ deny });
			}
			return undefined;
		});
	});
}
