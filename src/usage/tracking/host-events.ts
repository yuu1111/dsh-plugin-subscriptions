/**
 * DSH の `TokenUsage`（dsh-llm）
 *
 * 重複しない集計区分を使い、推論トークンは出力トークンに含まれる
 */
export interface HostTokenUsage {
	inputTokens: number;
	outputTokens: number;
	totalTokens?: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	reasoningTokens?: number;
}

/**
 * DSH の `SessionHeader` からここで読み取る項目
 */
export interface HostSessionHeader {
	id: string;
	createdAt?: number;
	parentSession?: string;
}

/**
 * DSH の `SessionEvent`
 *
 * `type` を判別子とするユニオンを、内容を特定しないペイロードで表す
 */
export interface HostSessionEvent {
	type: string;
	seq: number;
	// Unix epoch milliseconds at append.
	time: number;
	data: unknown;
}

/**
 * DSH の `SessionRecord`（dsh-session-query）からここで読み取る項目
 */
export interface HostSessionRecord {
	header: HostSessionHeader;
}

/**
 * DSH の `SessionLogSnapshot`（dsh-session-query）
 *
 * 再生による検証を通った完全なログ 1 件
 */
export interface HostSessionLog {
	session: HostSessionHeader;
	// The fork-inherited prefix length: the first this many events belong to the parent.
	inheritedEventCount: number;
	events: readonly HostSessionEvent[];
}

/**
 * 一度だけ行うスキャンで使う `ctx.sessionQuery`（`SessionQueryEngine`）の 2 つの読み取り操作
 */
export interface HostSessionQuery {
	listSessions(signal?: AbortSignal): Promise<readonly HostSessionRecord[]>;
	readSession(sessionId: string): Promise<HostSessionLog>;
}

/**
 * 集計で読み取るセッションイベントの種別
 *
 * それ以外の種別は無視する
 */
export const HOST_EVENT = {
	assistantMessage: "assistant/message",
	assistantAttempt: "assistant/attempt",
	compactionSummary: "compaction/summary",
	requestContext: "request/context",
	// dsh-llm-retry: closes the (turn, step) usage slot, so the retried attempt adds (dsh-token-meter).
	retryStarted: "llm/retry-started",
} as const;

/**
 * 展開済みのチャンク 1 件を包む生のストリームレコード（`AssistantStreamRecord`）と、使用量チャンクの種別
 */
export const HOST_STREAM = {
	rawRecord: "chunk",
	usageChunk: "usage",
} as const;
