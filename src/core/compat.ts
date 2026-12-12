import type {
	ContentBlock,
	Message as HostMessage,
	ToolCallId,
} from "@deepseek-ai/dsh-llm";

/**
 * 旧バージョンのホストやインポートした履歴で使うツール結果ブロック
 */
export interface LegacyToolResultBlock<Block = ContentBlock> {
	type: "tool-result";
	toolCallId: ToolCallId;
	content: readonly CompatibleContentBlock<Block>[];
	isError?: boolean;
}

/**
 * 現行ホストのツール結果形式と旧来のネストした形式の両方を受け付ける
 */
export type CompatibleContentBlock<Block = ContentBlock> =
	| Block
	| LegacyToolResultBlock<Block>;

/**
 * アダプターの入力は、永続的な識別情報を持たない単発リクエストも受け付ける
 */
export interface CompatibleMessage<Block = ContentBlock> {
	id?: HostMessage["id"];
	role: HostMessage["role"] | "tool";
	content: readonly CompatibleContentBlock<Block>[];
	source?: HostMessage["source"];
	toolCallId?: string;
	tool_call_id?: string;
	isError?: boolean;
}
