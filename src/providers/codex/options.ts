import type { AttachmentStore } from "@deepseek-ai/dsh-attachment";
import type { GenerateOptions } from "@deepseek-ai/dsh-llm";
import type { CodexSession } from "../../auth/session-types.js";
import type { RateLimitWait } from "../../core/rate-limit.js";
import type { AccountTokenManager } from "../base/accounts.js";
import type { CatalogPersistence } from "../base/catalog-cache.js";
import type { ModelEntry } from "../base/models.js";
import type { PoolAdapter } from "../pool/adapter.js";
import type { GetSession } from "./native-checkpoint.js";

/**
 * {@link CodexAdapter} のコンストラクターが受け取る依存オブジェクト
 */
export interface CodexAdapterOptions {
	clientVersion?: string;
	nativeCompaction?: () => boolean;
	getSession?: GetSession;
	recoverHistory?: (
		options: GenerateOptions<string>,
		target: {
			binding: string;
			contextWindow?: number;
			defaultMaxTokens?: number;
		},
		summarize: (
			options: GenerateOptions<string>,
		) => AsyncIterable<import("@deepseek-ai/dsh-llm").StreamChunk>,
	) => Promise<GenerateOptions<string>>;
	webSocketContextReuse?: boolean;
	resolveClientVersion: () => Promise<string>;
	models: readonly ModelEntry[];
	streamIdleTimeoutMs: number;
	tokens: AccountTokenManager<CodexSession>;
	pool: () => PoolAdapter | undefined;
	discovery: boolean;
	onWarn: (message: string) => void;
	resolveAttachments: () => AttachmentStore | undefined;
	catalogStore: CatalogPersistence;
	onCatalogChanged: () => void;
	accountCatalogStore: (account: string) => CatalogPersistence;

	rateLimit: RateLimitWait;

	defaultEffortOf: (model: string) => string | undefined;
	contextWindowOf: (model: string) => number | undefined;
	defaultContextWindow: () => number | undefined;
	defaultMaxTokens: () => number | undefined;

	speedFor: (
		sessionId: string | undefined,
		model: string,
	) => Promise<boolean> | boolean;
}
