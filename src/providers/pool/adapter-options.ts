/**
 * PoolAdapter のメンバー選択戦略と依存・設定の型
 */

import type { ProviderId } from "../../core/provider-id.js";
import type { RequestEndObserver } from "../../core/request-end.js";
import type { AccountAwareAdapter } from "../base/accounts.js";
import type { PoolDefinition, PoolMemberRef } from "./family.js";
import type { PoolHealthRegistry } from "./health.js";
import type { PoolUsageTracker } from "./usage.js";

/**
 * Member-selection strategy: plain priority failover or quota-aware scheduling.
 */
export type PoolStrategy = "priority" | "quota_aware" | "quota_normalized";

/**
 * PoolAdapter の依存と設定
 */
export interface PoolAdapterOptions {
	// The live subscription adapters, by provider route.
	adapters: Partial<Record<ProviderId, AccountAwareAdapter>>;
	health: PoolHealthRegistry;
	usage: PoolUsageTracker;
	strategy: PoolStrategy;
	// A challenger must out-urgency the sticky member by this factor to take over.
	switchMargin: number;
	// The default account of one provider (for config members omitting `account`).
	defaultAccount: (provider: ProviderId) => Promise<string | undefined>;
	// Resolve legacy account aliases before pool deduplication and cache identity.
	resolveAccount?: (provider: ProviderId, account: string) => Promise<string>;
	// Account pools (auto-aggregated plus config overrides), resolved lazily.
	families: () => Promise<Map<string, PoolDefinition>>;
	// User-configured extra picker entries (heterogeneous fallbacks), by pool id.
	tiers: Record<string, PoolMemberRef[]>;
	onWarn: (message: string) => void;
	// Usage tracking: told about every member attempt that reported usage, failed ones included.
	onRequestEnd?: RequestEndObserver;
}
