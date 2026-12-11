/**
 * Anthropic リクエスト内の1件のメッセージ
 */
export interface AnthropicMessage {
	role: "user" | "assistant";
	content: Record<string, unknown>[];
}

/**
 * レスポンスに含まれる推論の関連付け情報
 *
 * レスポンスとともに記録する
 *
 * Anthropic は、返す `thinking` / `redacted_thinking` ブロックをそれぞれ
 * プレフィックス（トップレベルの `system`、`tools` の集合、`messages` 内でその
 * ブロックより前にある内容
 *
 * ただし推論ブロックとキャッシュマーカーは除く）と直前の
 * 推論ブロックに関連付ける
 *
 * プレフィックスが変わった後にブロックを再送すると、
 * サーバーの検証に失敗し、アカウントによっては通知なしに破棄されるか、リクエストが
 * 拒否される（HTTP 400）
 *
 * この関連付けを記録しておけば、後続のリクエストを送る前に
 * どのブロックがまだ有効かを判定できる
 *
 * 参照：
 * https://platform.claude.com/docs/en/build-with-claude/preserved-thinking#prefix-check
 */
export interface ThinkingBinding {
	// {@link prefixDigest} of the request the response was produced for.
	prefix: string;
	// {@link replayDigest} of the last thinking block that request sent; null when it sent none.
	prev: string | null;

	// Set on the response to a request sent after the API refused replayed
	// thinking: no thinking from before that response is sent again.
	reset?: true;
}

/**
 * この変換処理が出力するリプレイ用エンベロープのうち、レスポンス全体に対応する部分
 * タグによって、別のアダプターや別形式のエンベロープで記録された履歴を Anthropic の
 * 推論メタデータとして読み込まない
 *
 * 関連付けを記録していないレスポンスは再送しない
 */
export interface AnthropicReplayResponse extends Partial<ThinkingBinding> {
	kind: "anthropic";
	version: 2;
	// {@link responseContentDigest} of the response's own non-thinking content, as streamed.
	content?: string;
}

/**
 * 出力されたブロックに対応する、ブロック単位のリプレイ用メタデータ
 *
 * `thinking`
 * ブロックは署名を、`redacted_thinking` ブロックは不透明なペイロードを保持する
 * それ以外のブロックにはメタデータは不要
 */
export type AnthropicBlockReplay =
	| Record<string, never>
	| { signature: string }
	| { redactedData: string };
