/**
 * 集計で参照する DSH の `TokenUsage`（推論トークンは出力の内数）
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
 * 集計で参照する DSH のセッションヘッダー
 */
export interface HostSessionHeader {
	id: string;
	createdAt?: number;
	parentSession?: string;
}

/**
 * DSH のセッションイベント（`data` の形式は `type` ごとに異なる）
 */
export interface HostSessionEvent {
	type: string;
	seq: number;
	time: number;
	data: unknown;
}

/**
 * セッション一覧から取得するヘッダー
 */
export interface HostSessionRecord {
	header: HostSessionHeader;
}

/**
 * ホストが再生・検証したセッションログ（親から継承したイベントを含む）
 */
export interface HostSessionLog {
	session: HostSessionHeader;
	inheritedEventCount: number;
	events: readonly HostSessionEvent[];
}

/**
 * 追跡開始前の使用量を集計するために使う `ctx.sessionQuery` の読み取り操作
 */
export interface HostSessionQuery {
	listSessions(signal?: AbortSignal): Promise<readonly HostSessionRecord[]>;
	readSession(sessionId: string): Promise<HostSessionLog>;
}

/**
 * 使用量集計で参照するセッションイベントの種別
 */
export const HOST_EVENT = {
	assistantMessage: "assistant/message",
	assistantAttempt: "assistant/attempt",
	compactionSummary: "compaction/summary",
	requestContext: "request/context",
	retryStarted: "llm/retry-started",
} as const;

/**
 * `AssistantStreamRecord` から使用量チャンクを取り出すための種別
 */
export const HOST_STREAM = {
	rawRecord: "chunk",
	usageChunk: "usage",
} as const;
