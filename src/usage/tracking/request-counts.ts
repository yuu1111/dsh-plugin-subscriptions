import { parseAccountModelId } from "../../core/account-model-id.js";
import type { UsageChunk } from "../../core/request-end.js";
import type { TokenCounts } from "../windows/window-types.js";
import type { HostTokenUsage } from "./host-events.js";

/**
 * DSH が報告したトークンの集計区分だけをコピーする
 *
 * メッセージやリクエストのデータは保持しない
 *
 * @param usage - ホストのトークン使用量
 * @returns 許可されたバケットだけの集計
 */
export function usageCounts(usage: HostTokenUsage): TokenCounts {
	return {
		inputTokens: usage.inputTokens,
		outputTokens: usage.outputTokens,
		cacheReadTokens: usage.cacheReadTokens ?? 0,
		cacheWriteTokens: usage.cacheWriteTokens ?? 0,
		reasoningTokens: usage.reasoningTokens ?? 0,
	};
}

/**
 * 使用量チャンクからトークン集計を取り出す
 *
 * @param chunk - 使用量チャンク
 * @returns トークン集計
 */
export function requestCounts(chunk: UsageChunk): TokenCounts {
	return usageCounts(chunk.usage);
}

/**
 * アカウント名を先頭に付けたピッカー用の別名ではなく、実際のモデル ID を使う
 *
 * @param model - ピッカー上のモデル ID
 * @returns 実際に応答したモデル ID
 */
export function servedModel(model: string): string {
	try {
		return parseAccountModelId(model)?.model ?? model;
	} catch {
		return model;
	}
}
