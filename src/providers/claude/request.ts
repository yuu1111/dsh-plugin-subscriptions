import type { GenerateOptions } from "@deepseek-ai/dsh-llm";
import type { PromptCacheTtl } from "../../translate/anthropic-cache.js";
import { requestBaseDigest } from "../../translate/anthropic-digest.js";
import {
	assembleAnthropicMessages,
	markMessageCache,
} from "../../translate/anthropic-messages.js";
import { toAnthropicSystem } from "../../translate/anthropic-system.js";
import {
	toAnthropicTools,
	toAnthropicToolsDeferred,
} from "../../translate/anthropic-tools.js";
import type { ThinkingBinding } from "../../translate/anthropic-types.js";
import type {
	ImageRequestLimit,
	TranslatableMessage,
} from "../../translate/resolved.js";

/**
 * 多数の画像を含むリクエストでは、1 辺でも 2000px を超える画像があると Anthropic が拒否する
 * 以降のターンでも履歴を送るため、上限を超えるスクリーンショットが 1 枚あるだけで
 * そのセッションを使い続けられなくなる（#110）
 *
 * 画像はこの上限内で送り、
 * エンコードした画像を 3.75MB に抑えることで、画像ごとの base64 上限である 5MB を超えないようにする
 * 1MB を超える画像は寸法を変えずに再エンコードする
 *
 * そうしないと、2〜4MB の可逆圧縮の
 * スクリーンショットは、下記の画像用の容量枠に 5〜6 枚しか収まらず、古い画像から
 * テキスト化することになる
 */
export const CLAUDE_IMAGE_LIMIT: ImageRequestLimit = {
	maxEdge: 2000,
	maxBytes: 3_750_000,
	softBytes: 1_000_000,
};

/**
 * Claude のリクエストに埋め込める画像データの上限（base64 エンコード後のバイト数）
 * ターンごとに履歴を送るため、スクリーンショットが増えて API の本文上限 32MB を超えると、
 * 以降のターンも履歴の圧縮も HTTP 413 `request_too_large` で失敗する
 * 上限を超えた場合は、ホストが古い画像からテキストに置き換えて再試行する
 * 残りの 12MB はプロンプト、ツール、テキスト用に確保する
 */
export const CLAUDE_REQUEST_IMAGE_BUDGET = 20 * 1024 * 1024;

/**
 * 再送した thinking ブロックのプレフィックスが一致しない場合の処理を指定し、
 * 破棄された全ブロックを `input_transformations` で報告させるベータ機能
 * Claude Code もこの指定を送る
 * https://platform.claude.com/docs/en/build-with-claude/preserved-thinking#preserved-thinking-controls
 */
export const CLAUDE_THINKING_BINDING_BETA =
	"thinking-binding-controls-2026-08-01";

/**
 * 再送した thinking ブロックのプレフィックスをモデルが検査するかを判定する
 *
 * 対象は Claude 5.1 以降
 * ID ではバージョンを `-<major>-<minor>`（`claude-opus-5-5`、`claude-fable-5-1`）で表す
 * メジャー番号だけの ID（`claude-opus-5`）や日付を添えた ID は x.0 と扱う
 *
 * @param model - モデル ID
 * @returns プレフィックスを検査するなら true
 */
export function checksThinkingPrefix(model: string): boolean {
	const match = /^claude-[a-z]+-(\d+)(?:-(\d{1,2}))?(?:-|$)/.exec(model);
	if (match === null) {
		return false;
	}
	const major = Number(match[1]);
	const minor = match[2] === undefined ? 0 : Number(match[2]);
	return major > 5 || (major === 5 && minor >= 1);
}

/**
 * 再送ブロックのプレフィックスが一致しないときに、リクエストを拒否せずブロックを破棄するよう、
 * `block_binding` を設定したリクエストの `thinking` パラメーター
 *
 * 記録済みのプレフィックスが今も一致するブロックだけを再送するため、この指定はプラグインで
 * 検出できない不一致に備えるもの
 *
 * 指定しないと、2026-08-31 以降に作成されたアカウントでは
 * 不一致時に HTTP 400 になる
 *
 * 検査するモデル（{@link checksThinkingPrefix}）にのみ、
 * {@link CLAUDE_THINKING_BINDING_BETA} と一緒に送る
 *
 * このベータ指定がなければ API は
 * フィールドを拒否する
 *
 * また、適応型 thinking の場合だけ送る
 *
 * Sonnet と Haiku 5.5 では
 * この指定に適応型 thinking が必要である
 *
 * @param model - 対象のモデル
 * @param thinking - モデルが受け付ける thinking パラメーター（対応している場合）
 * @returns 送信するパラメーター
 */
export function withThinkingBinding(
	model: string,
	thinking: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
	if (thinking?.type !== "adaptive" || !checksThinkingPrefix(model)) {
		return thinking;
	}
	return {
		...thinking,
		block_binding: { prefix_mismatch_behavior: "drop_block" },
	};
}

/**
 * リクエストのツール定義を Anthropic 形式へ変換する 遅延読み込み指定があれば遅延形式を使う
 *
 * @param requestTools - リクエストのツール定義
 * @param deferToolPatterns - 遅延読み込みにするツール名パターン
 * @returns Anthropic の tools 配列、ツールがなければ undefined
 */
function buildAnthropicTools(
	requestTools: GenerateOptions<string>["tools"],
	deferToolPatterns: readonly string[],
): Record<string, unknown>[] | undefined {
	if (requestTools === undefined || requestTools.length === 0) {
		return undefined;
	}
	if (
		deferToolPatterns.length === 0 &&
		!requestTools.some((tool) => tool.deferLoading === true)
	) {
		return toAnthropicTools(requestTools);
	}
	return toAnthropicToolsDeferred(requestTools, {
		deferPatterns: deferToolPatterns,
	});
}

/**
 * Anthropic に送るリクエスト本文を組み立てる
 *
 * 通信形式、とくにキャッシュのブレークポイントを API に接続せずにテストできるよう、
 * アダプターから切り出している
 *
 * 実際に送信するブロックに印を付けられるよう、
 * 本文に格納する前にメッセージ配列へ設定する
 *
 * 最後の `system` ブロックに 1 つ
 * （先に配置される `tools` と `system` をまとめてカバー）、履歴に最大 3 つで、
 * Anthropic の上限である計 4 つに収める
 *
 * @param options - 生成リクエスト
 * @param messages - 画像を解決済みの会話メッセージ
 * @param maxTokens - 決定済みの出力上限
 * @param thinking - モデルが受け付ける場合の thinking パラメーター
 * @param effort - モデルが公開している場合の推論強度
 * @param cacheTtl - 各キャッシュのブレークポイントの有効期間
 *   既定値は 5 分
 * @param deferToolPatterns - 遅延読み込みにするツール名のパターン（{@link toAnthropicToolsDeferred} を参照）
 *   空なら本文は変更しない
 * `purpose` が指定されたリクエスト（履歴圧縮、セッションタイトルの生成）は、従来どおりに
 * 補助リクエストを処理するため、常に 5 分を使う
 *   5 分の指定でも、1 時間の指定で書き込んだ
 * キャッシュを読み出せる
 * @returns POST する JSON 本文
 */
export function claudeRequestBody(
	options: GenerateOptions<string>,
	messages: readonly TranslatableMessage[],
	maxTokens: number,
	thinking?: Record<string, unknown>,
	effort?: string,
	cacheTtl?: PromptCacheTtl,
	deferToolPatterns: readonly string[] = [],
): Record<string, unknown> {
	return claudeRequest(
		options,
		messages,
		maxTokens,
		thinking,
		effort,
		cacheTtl,
		true,
		deferToolPatterns,
	).body;
}

/**
 * {@link claudeRequestBody} の結果と、その応答に記録する必要がある束縛情報を返す
 *
 * @param options - 生成オプション
 * @param messages - 変換済みメッセージ
 * @param maxTokens - 最大トークン数
 * @param thinking - thinking 設定
 * @param effort - 推論強度
 * @param cacheTtl - プロンプトキャッシュの TTL
 * @param replayThinking - false なら thinking を再送しない（API が再送ブロックを拒否した場合のフォールバック）
 * @param deferToolPatterns - 遅延読み込みにするツール名のパターン（{@link toAnthropicToolsDeferred} を参照）
 *   空なら本文は変更しない
 * @returns リクエスト本文・thinking の束縛・再送した thinking 数
 */
export function claudeRequest(
	options: GenerateOptions<string>,
	messages: readonly TranslatableMessage[],
	maxTokens: number,
	thinking?: Record<string, unknown>,
	effort?: string,
	cacheTtl?: PromptCacheTtl,
	replayThinking = true,
	deferToolPatterns: readonly string[] = [],
): {
	body: Record<string, unknown>;
	binding: ThinkingBinding;
	replayedThinking: number;
} {
	const ttl = options.purpose === undefined ? cacheTtl : undefined;
	const system = toAnthropicSystem(options.system, messages, ttl);
	const tools = buildAnthropicTools(options.tools, deferToolPatterns);
	// Signed thinking goes back only to the route and model that produced it,
	// and only while its prefix is unchanged; the account pool has already
	// narrowed replay to the same account.
	const assembled = assembleAnthropicMessages(messages, {
		provider: options.provider,
		model: options.model,
		base: requestBaseDigest(system, tools),
		...(replayThinking ? {} : { disabled: true }),
	});
	markMessageCache(assembled.messages, ttl);
	const bound = withThinkingBinding(options.model, thinking);
	return {
		body: {
			model: options.model,
			max_tokens: maxTokens,
			system,
			messages: assembled.messages,
			...(tools === undefined ? {} : { tools }),
			...(bound === undefined ? {} : { thinking: bound }),
			...(effort === undefined ? {} : { output_config: { effort } }),
			stream: true,
			...(options.sessionId !== undefined
				? { metadata: { user_id: String(options.sessionId) } }
				: {}),
		},
		binding: assembled.binding,
		replayedThinking: assembled.replayedThinking,
	};
}
