/**
 * 完了したリクエスト 1 件の記録
 *
 * アダプターから使用量の追跡処理へ渡す
 */

import type { StreamChunk } from "@deepseek-ai/dsh-llm";

/**
 * アダプターが出力する使用量のチャンク
 */
export type UsageChunk = Extract<StreamChunk, { type: "usage" }>;

/**
 * 使用量を追跡する、1 アカウントで完了したリクエスト 1 件
 */
export interface RequestEnd {
	provider: string;
	account: string;
	model: string;
	chunk: UsageChunk;
	finishedAt: number;
}

/**
 * 完了したリクエストを受け取る
 *
 * 処理をブロックしてはならず、ここで発生したエラーは無視される
 */
export type RequestEndObserver = (end: RequestEnd) => void;
