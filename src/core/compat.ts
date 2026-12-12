import type {
	ContentBlock,
	Message as HostMessage,
} from "@deepseek-ai/dsh-llm";
import * as llm from "@deepseek-ai/dsh-llm";

/**
 * 旧バージョンのホストやインポートした履歴で使うツール結果ブロック
 */
export interface LegacyToolResultBlock {
	type: "tool-result";
	toolCallId: ToolCallId;
	content: readonly CompatibleContentBlock[];
	isError?: boolean;
}

/**
 * 現行ホストのツール結果形式と旧来のネストした形式の両方を受け付ける
 */
export type CompatibleContentBlock = ContentBlock | LegacyToolResultBlock;

/**
 * アダプターの入力は、永続的な識別情報を持たない単発リクエストも受け付ける
 */
export interface CompatibleMessage {
	id?: HostMessage["id"];
	role: HostMessage["role"] | "tool";
	content: readonly CompatibleContentBlock[];
	source?: HostMessage["source"];
	toolCallId?: string;
	tool_call_id?: string;
	isError?: boolean;
}

/**
 * インストールされている dsh-llm の系列が使う、型ブランド付きのツール呼び出し ID
 */
export type ToolCallId = Extract<ContentBlock, { type: "tool-call" }>["id"];

/**
 * 文字列にツール呼び出し ID の型ブランドを付ける
 *
 * alpha では `ToolCallId`、rc.2 では `CallId`
 */
export const ToolCallId: (id: string) => ToolCallId = (() => {
	if ("ToolCallId" in llm && typeof llm.ToolCallId === "function") {
		return llm.ToolCallId;
	}
	if ("CallId" in llm && typeof llm.CallId === "function") {
		const legacy = llm.CallId;
		return (id: string): ToolCallId => legacy(id);
	}
	return () => {
		throw new Error(
			"@deepseek-ai/dsh-llm exports neither ToolCallId nor CallId",
		);
	};
})();

/**
 * dsh の両系列が使う RPC 結果と同じ構造を持つ型（rc.2 の apiproxy の `RpcResult` または alpha の connection の `ConnectionRpcResult`）
 *
 * @typeParam T - 成功時の値の型
 */
export type RpcResult<T> =
	| { ok: true; value: T }
	| { ok: false; error: { code: string; message: string; details: object } };
