import type {
	ContentBlock,
	Message as HostMessage,
	ToolCallId,
} from "@deepseek-ai/dsh-llm";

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
 * dsh の両系列が使う RPC 結果と同じ構造を持つ型（rc.2 の apiproxy の `RpcResult` または alpha の connection の `ConnectionRpcResult`）
 *
 * @typeParam T - 成功時の値の型
 */
export type RpcResult<T> =
	| { ok: true; value: T }
	| { ok: false; error: { code: string; message: string; details: object } };
