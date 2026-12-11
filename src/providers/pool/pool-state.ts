/**
 * PoolAdapter の状態層: セッション固定・警告の重複排除・プールのスナップショット
 */

import type { GenerateOptions } from "@deepseek-ai/dsh-llm";
import { LlmAdapter } from "@deepseek-ai/dsh-llm";
import type { PoolAdapterOptions } from "./adapter-options.js";
import type {
	ConcretePoolMember,
	PoolDefinition,
	PoolMemberRef,
} from "./family.js";
import { poolKey } from "./family.js";
import { memberKey } from "./health.js";

/**
 * セッション固定の記録件数の上限
 *
 * 超過したら古い項目から削除する
 */
const STICKY_SESSION_LIMIT = 1000;

/**
 * プールのスナップショットを有効とみなす期間
 *
 * 認証が変わった場合は直ちに無効化する
 */
const POOLS_CACHE_TTL_MS = 5_000;

/**
 * セッションとプールからスティッキー用のキーを作る
 *
 * @param poolId - プールのモデル ID
 * @param sessionId - セッション ID
 * @returns スティッキー用のキー
 */
export function stickyKey(
	poolId: string,
	sessionId: NonNullable<GenerateOptions["sessionId"]>,
): string {
	return `${String(sessionId)}|${poolId}`;
}

/**
 * セッション固定とプールのスナップショットを持つアダプターの基底
 */
export abstract class PoolState extends LlmAdapter {
	protected readonly sticky = new Map<string, string>();
	protected readonly warned = new Set<string>();

	protected poolsCache:
		| { at: number; pools: Map<string, PoolDefinition> }
		| undefined;
	protected poolsInflight: Promise<Map<string, PoolDefinition>> | undefined;
	protected generation = 0;

	constructor(protected readonly options: PoolAdapterOptions) {
		super();
	}

	invalidate(): void {
		this.generation += 1;
		this.poolsCache = undefined;
		this.poolsInflight = undefined;
	}

	protected warnOnce(message: string): void {
		if (this.warned.has(message)) {
			return;
		}
		this.warned.add(message);
		this.options.onWarn(message);
	}

	protected usable(
		pools: Map<string, PoolDefinition>,
	): Map<string, PoolDefinition> {
		const result = new Map<string, PoolDefinition>(pools);
		for (const [id, definition] of pools) {
			const kept = definition.members.filter(
				(member) => this.options.adapters[member.provider] !== undefined,
			);
			if (kept.length === 0) {
				result.delete(id);
			} else if (kept.length < definition.members.length) {
				result.set(id, { ...definition, members: kept });
			}
		}
		return result;
	}

	protected async familyPools(): Promise<Map<string, PoolDefinition>> {
		return this.usable(
			new Map<string, PoolDefinition>(await this.options.families()),
		);
	}

	protected async pools(): Promise<Map<string, PoolDefinition>> {
		const cached = this.poolsCache;
		if (cached !== undefined && Date.now() - cached.at < POOLS_CACHE_TTL_MS) {
			return cached.pools;
		}
		const gen = this.generation;
		this.poolsInflight ??= this.assemblePools()
			.then((pools) => {
				if (this.generation === gen) {
					this.poolsCache = { at: Date.now(), pools };
				}
				return pools;
			})
			.finally(() => {
				this.poolsInflight = undefined;
			});
		return this.poolsInflight;
	}

	protected async assemblePools(): Promise<Map<string, PoolDefinition>> {
		const pools = await this.familyPools();
		for (const [id, members] of Object.entries(this.options.tiers)) {
			const [first] = members;
			if (first === undefined) {
				continue;
			}
			const owner = first.provider;
			const key = poolKey(owner, id);
			if (pools.has(key)) {
				this.warnOnce(
					`tier pool "${id}" overrides the account pool of the same id under ${owner}`,
				);
			}
			pools.set(key, { members, extra: true });
		}
		return this.usable(pools);
	}

	protected async concrete(
		members: readonly PoolMemberRef[],
	): Promise<ConcretePoolMember[]> {
		const seen = new Set<string>();
		const resolved: ConcretePoolMember[] = [];
		for (const member of members) {
			const requested =
				member.account ?? (await this.options.defaultAccount(member.provider));
			if (requested === undefined) {
				continue;
			}
			const account = await (this.options.resolveAccount?.(
				member.provider,
				requested,
			) ?? Promise.resolve(requested));
			const key = memberKey(member.provider, account, member.model);
			if (seen.has(key)) {
				continue;
			}
			seen.add(key);
			resolved.push({
				provider: member.provider,
				account,
				model: member.model,
			});
		}
		return resolved;
	}

	protected remember(
		poolId: string,
		sessionId: GenerateOptions["sessionId"],
		member: ConcretePoolMember,
	): void {
		if (sessionId === undefined) {
			return;
		}
		const key = stickyKey(poolId, sessionId);
		this.sticky.delete(key);
		if (this.sticky.size >= STICKY_SESSION_LIMIT) {
			const oldest = this.sticky.keys().next();
			if (oldest.done !== true) {
				this.sticky.delete(oldest.value);
			}
		}
		this.sticky.set(
			key,
			memberKey(member.provider, member.account, member.model),
		);
	}
}
