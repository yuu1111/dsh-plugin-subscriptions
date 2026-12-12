import type {
	ContentBlock,
	Message as HostMessage,
	ToolCallId,
} from "@deepseek-ai/dsh-llm";

/**
 * インポートした履歴で使う旧形式のツール結果
 *
 * @typeParam Block - ツール結果以外の内容ブロック
 */
export interface LegacyToolResultBlock<Block = ContentBlock> {
	type: "tool-result";
	toolCallId: ToolCallId;
	content: readonly CompatibleContentBlock<Block>[];
	isError?: boolean;
}

/**
 * 現行のブロックまたは入れ子の旧ツール結果
 *
 * @typeParam Block - ツール結果以外の内容ブロック
 */
export type CompatibleContentBlock<Block = ContentBlock> =
	| Block
	| LegacyToolResultBlock<Block>;

/**
 * 現行形式と旧ツールロールを受け付けるアダプター入力
 *
 * @typeParam Block - ツール結果以外の内容ブロック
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
