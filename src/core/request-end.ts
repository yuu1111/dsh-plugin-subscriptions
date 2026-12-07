/**
 * The record of one finished request, handed from the adapters to usage tracking.
 */

import type { StreamChunk } from '@deepseek-ai/dsh-llm'

/** A usage chunk as the adapters yield it. */
export type UsageChunk = Extract<StreamChunk, { type: 'usage' }>

/** One finished request on one account, for usage tracking. */
export interface RequestEnd {
  /** The route that served it (`options.provider`). */
  provider: string
  account: string
  /** The served model, without the independent-entry account prefix. */
  model: string
  /** The last usage chunk the stream yielded. */
  chunk: UsageChunk
  /** Epoch ms when the stream ended. */
  finishedAt: number
}

/** Receives finished requests; it must not block, and its errors are ignored. */
export type RequestEndObserver = (end: RequestEnd) => void
