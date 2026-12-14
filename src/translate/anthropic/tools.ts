import type { ToolSchema } from "@deepseek-ai/dsh-llm";

/**
 * 2つの名前をコード単位で比較する
 *
 * @param left - 1つ目の名前
 * @param right - 2つ目の名前
 * @returns 並べ替え用の負数、ゼロ、または正数
 */
function compareNames(left: string, right: string): number {
	if (left < right) {
		return -1;
	}
	return left > right ? 1 : 0;
}

/**
 * ハーネスのツールスキーマを Anthropic のツールに変換し、名前順に並べる
 *
 * @param tools - リクエストのツールスキーマ
 * @returns ツール名順に並んだ Anthropic の `tools` 配列の要素
 */
export function toAnthropicTools(
	tools: readonly ToolSchema[],
): Record<string, unknown>[] {
	return [...tools]
		.sort((left, right) => compareNames(left.name, right.name))
		.map((tool) => ({
			name: tool.name,
			description: tool.description,
			input_schema: tool.parameters,
		}));
}

/**
 * このアダプターが追加するサーバー側のツール検索ツール名（正規表現版）
 */
const TOOL_SEARCH_TOOL_NAME = "tool_search_tool_regex";

/**
 * Messages API で定められた正規表現版ツール検索ツールのバージョンタグ
 */
const TOOL_SEARCH_TOOL_TYPE = "tool_search_tool_regex_20251119";

/**
 * ツール名が1つの `claudeDeferTools` パターンに一致するか判定する
 *
 * @param name - ツール名
 * @param pattern - 設定されたパターンの1つ
 * @returns ツール名がパターンに一致する場合は true
 */
function matchesDeferPattern(name: string, pattern: string): boolean {
	if (pattern.endsWith("*")) {
		return name.startsWith(pattern.slice(0, -1));
	}
	return name === pattern;
}

/**
 * {@link toAnthropicToolsDeferred} のオプション
 */
export interface DeferredToolsOptions {
	deferPatterns: readonly string[];
}

/**
 * {@link toAnthropicTools} と同じ変換に、遅延読み込みとツール検索ツールを加える
 *
 * @param tools - リクエストのツールスキーマ
 * @param options - 遅延読み込みのルール
 * @returns Anthropic の `tools` 配列の要素
 */
export function toAnthropicToolsDeferred(
	tools: readonly ToolSchema[],
	options: DeferredToolsOptions,
): Record<string, unknown>[] {
	const isDeferred = (tool: ToolSchema): boolean =>
		tool.deferLoading === true ||
		options.deferPatterns.some((pattern) =>
			matchesDeferPattern(tool.name, pattern),
		);
	const deferred = tools.filter(isDeferred);
	if (deferred.length === 0) {
		return toAnthropicTools(tools);
	}
	const deferredNames = new Set(deferred.map((tool) => tool.name));
	return [
		{ type: TOOL_SEARCH_TOOL_TYPE, name: TOOL_SEARCH_TOOL_NAME },
		...toAnthropicTools(tools).map((entry) =>
			deferredNames.has(entry.name as string)
				? { ...entry, defer_loading: true }
				: entry,
		),
	];
}
