/**
 * Anthropic リクエスト内の1件のメッセージ
 */
export interface AnthropicMessage {
	role: "user" | "assistant";
	content: Record<string, unknown>[];
}

/**
 * レスポンスに含まれる推論の関連付け情報
 */
export interface ThinkingBinding {
	prefix: string;
	prev: string | null;

	reset?: true;
}

/**
 * この変換処理が出力するリプレイ用エンベロープのうち、レスポンス全体に対応する部分
 */
export interface AnthropicReplayResponse extends Partial<ThinkingBinding> {
	kind: "anthropic";
	version: 2;
	content?: string;
}

/**
 * 出力されたブロックに対応する、ブロック単位のリプレイ用メタデータ
 */
export type AnthropicBlockReplay =
	| Record<string, never>
	| { signature: string }
	| { redactedData: string };
