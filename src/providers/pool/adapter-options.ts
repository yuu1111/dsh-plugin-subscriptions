import type { GenerateOptions } from "@deepseek-ai/dsh-llm";
import type { ProviderId } from "../../core/provider-id.js";
import type { RequestEndObserver } from "../../core/request-end.js";
import type { AccountAwareAdapter } from "../base/accounts.js";
import type {
	ConcretePoolMember,
	PoolDefinition,
	PoolMemberRef,
} from "./family.js";
import type { PoolHealthRegistry } from "./health.js";
import type { PoolUsageTracker } from "./usage.js";

/**
 * メンバーの選択戦略
 */
export type PoolStrategy = "priority" | "quota_aware" | "quota_normalized";

/**
 * PoolAdapter の依存と設定
 */
export interface PoolAdapterOptions {
	recoverHistory?: (
		options: GenerateOptions,
		member: ConcretePoolMember,
	) => Promise<GenerateOptions>;
	adapters: Partial<Record<ProviderId, AccountAwareAdapter>>;
	health: PoolHealthRegistry;
	usage: PoolUsageTracker;
	strategy: PoolStrategy;
	switchMargin: number;
	defaultAccount: (provider: ProviderId) => Promise<string | undefined>;
	resolveAccount: (provider: ProviderId, account: string) => Promise<string>;
	families: () => Promise<Map<string, PoolDefinition>>;
	tiers: Record<string, PoolMemberRef[]>;
	locale?: string;
	onWarn: (message: string) => void;
	onRequestEnd: RequestEndObserver;
}
