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
 * `tools` はキャッシュ対象のプレフィックスの先頭にあるため、順序が変わると
 * `system` と会話全体を含む、それ以降のキャッシュエントリがすべて無効になる
 * 登録順序は呼び出し側が決め、プラグインの読み込み順序はプロセスによって異なりうる
 * そこで、ここで送信順序を固定する
 *
 * Anthropic は名前でツールを選ぶので、
 * 配列内の順序に意味はない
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
export const TOOL_SEARCH_TOOL_NAME = "tool_search_tool_regex";

/**
 * Messages API で定められた正規表現版ツール検索ツールのバージョンタグ
 */
export const TOOL_SEARCH_TOOL_TYPE = "tool_search_tool_regex_20251119";

/**
 * ツール名が1つの `claudeDeferTools` パターンに一致するか判定する
 *
 * パターンは
 * 名前そのものか、固定の接頭辞に1つだけ `*` を付けたもの（`mcp__*`）
 * 単独の `*` はすべてに一致する
 *
 * 他にワイルドカードはないため、モデルや設定の
 * 入力ミスによって意図しない挙動をする正規表現にはならない
 *
 * @param name - ツール名
 * @param pattern - 設定されたパターンの1つ
 * @returns ツール名がパターンに一致する場合は true
 */
export function matchesDeferPattern(name: string, pattern: string): boolean {
	if (pattern.length === 0) {
		return false;
	}
	if (pattern.endsWith("*")) {
		return name.startsWith(pattern.slice(0, -1));
	}
	return name === pattern;
}

/**
 * {@link toAnthropicToolsDeferred} のオプション
 */
export interface DeferredToolsOptions {
	// Name patterns whose tools are sent with `defer_loading: true`.
	deferPatterns: readonly string[];
}

/**
 * {@link toAnthropicTools} と同じ変換に、遅延読み込みとツール検索ツールを加える
 * DSH が `deferLoading` を設定したツールか、名前が `deferPatterns` のいずれかに
 * 一致するツールは遅延読み込みの対象になる
 *
 * API は全ツールの読み込みを遅延させるリクエストを拒否する
 *
 * ただし、検索ツール自体は
 * 読み込み済みなので、それ以外をすべて遅延させてもよい（エンドポイントで確認済み）
 * 実際に遅延読み込みの対象がある場合にだけ検索ツールを追加する
 *
 * 対象がなければ
 * {@link toAnthropicTools} と同じ出力になる
 * API は遅延読み込み対象のツールに付いた `cache_control` も拒否する
 *
 * この関数では
 * それを追加せず、リクエスト本文では `system` にキャッシュマーカーを付ける
 * キャッシュプレフィックスの都合で送信順は名前順のままとし、遅延対象の変更で読み込み済み
 * ツールの位置がずれないよう、検索ツールは先頭に置く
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
