import { parseAccountModelId } from "../core/account-model-id.js";
import type { UsageChunk } from "../core/request-end.js";
import type { HostTokenUsage } from "./host-events.js";
import type { TokenCounts } from "./window-tracker.js";

/**
 * Copy only the token buckets reported by DSH. No message or request data is retained.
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
 * Keep the actual model id, not the account-prefixed picker alias.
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
