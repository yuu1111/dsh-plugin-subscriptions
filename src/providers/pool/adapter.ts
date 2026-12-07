/**
 * The pool adapter: same-subscription account routing, plus optional
 * configured tier extras. The picker is the union of every account's
 * catalog. A model listed by several accounts failovers; a model listed by
 * one account is pinned to it. Tiers are extra picker rows. Member
 * selection is sticky per session (so prompt caches survive) and optionally
 * quota-aware; failures fail over to the next member as long as no stream
 * content chunk has been emitted (leading usage remains buffered).
 */

import type {
	GenerateOptions,
	LlmModelInfo,
	LlmResolvedModelInfo,
	PreparedAdapterCall,
	StreamChunk,
} from "@deepseek-ai/dsh-llm";
import {
	EMPTY_RESPONSE_CODE,
	LlmAdapter,
	LlmError,
	QUOTA_EXCEEDED_CODE,
} from "@deepseek-ai/dsh-llm";
import { withAbortSignal } from "../../core/async.js";
import { llmErrorFromFailure } from "../../core/errors.js";
import type { ProviderId } from "../../core/provider-id.js";
import type { RequestEndObserver } from "../../core/request-end.js";
import type { AccountAwareAdapter } from "../base/accounts.js";
import { streamAccountWithReplay } from "../base/replay.js";
import type {
	ConcretePoolMember,
	PoolDefinition,
	PoolMemberRef,
} from "./family.js";
import { poolKey } from "./family.js";
import {
	accountKey,
	classifyPoolFailure,
	memberKey,
	type PoolHealthRegistry,
} from "./health.js";
import type { MemberQuota, PoolUsageTracker } from "./usage.js";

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

/** Bound on sticky-session memory; oldest entries evict past it. */
const STICKY_SESSION_LIMIT = 1000;

/** Display form of one member (account shown when pinned). */
function memberLabel(member: PoolMemberRef): string {
	return member.account === undefined
		? `${member.provider}/${member.model}`
		: `${member.provider}/${member.account}/${member.model}`;
}

/** How long a pools snapshot is trusted (auth changes invalidate immediately). */
const POOLS_CACHE_TTL_MS = 5_000;

/**
 * 複数アカウントのメンバーを束ねて失敗時に切り替えるアダプター
 */
export class PoolAdapter extends LlmAdapter {
	// sessionId|poolId → member key of the last member that served a chunk.
	private readonly sticky = new Map<string, string>();
	// Messages already warned about — configuration diagnostics repeat every request otherwise.
	private readonly warned = new Set<string>();

	// Short-lived pools snapshot. `owns()` runs on every resolveModel — the
	// model picker issues one per entry — and pool assembly touches every
	// provider's catalog and account store, so recompute at most this often.
	// Auth changes bump {@link generation} so a stale snapshot cannot land.
	private poolsCache:
		| { at: number; pools: Map<string, PoolDefinition> }
		| undefined;
	private poolsInflight: Promise<Map<string, PoolDefinition>> | undefined;
	private generation = 0;

	constructor(private readonly options: PoolAdapterOptions) {
		super();
	}

	// Drop the pools snapshot so the next read reflects the current accounts.
	invalidate(): void {
		this.generation += 1;
		this.poolsCache = undefined;
		this.poolsInflight = undefined;
	}

	// Warn once per distinct message (pools() runs on every request).
	private warnOnce(message: string): void {
		if (this.warned.has(message)) {
			return;
		}
		this.warned.add(message);
		this.options.onWarn(message);
	}

	// Drop members whose adapter is not registered (copy — caller state is shared).
	private usable(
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

	// Account pools (auto-aggregated plus config overrides) with usable members.
	private async familyPools(): Promise<Map<string, PoolDefinition>> {
		return this.usable(
			new Map<string, PoolDefinition>(await this.options.families()),
		);
	}

	// All pools (account pools merged with extra tiers) with usable members.
	private async pools(): Promise<Map<string, PoolDefinition>> {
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

	// Recompute the pools snapshot (account pools merged with extra tiers).
	private async assemblePools(): Promise<Map<string, PoolDefinition>> {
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

	// Extra picker rows one provider lists (configured tiers). Account pools
	// reuse the catalog entry of the same wire id, so they are not listed
	// again — the picker stays one row per model in ChatGPT / Claude / ….
	async modelsForProvider(provider: ProviderId): Promise<LlmModelInfo[]> {
		const pools = await this.pools();
		const models: LlmModelInfo[] = [];
		for (const [key, definition] of pools) {
			if (definition.extra !== true) {
				continue;
			}
			if (!key.startsWith(`${provider}/`)) {
				continue;
			}
			const id = key.slice(provider.length + 1);
			models.push({
				provider,
				id,
				name: definition.name ?? id,
				...(definition.description === undefined
					? {}
					: { description: definition.description }),
			});
		}
		return models;
	}

	// Whether `model` on `provider`'s route is served here (several accounts
	// fail over, one account is pinned, or a configured tier).
	async owns(provider: ProviderId, model: string): Promise<boolean> {
		return (await this.pools()).has(poolKey(provider, model));
	}

	// Resolve every member's account (config members may omit it to mean "the
	// default account") and drop members with no resolvable login. Duplicates
	// collapse — an explicitly pinned account and the default may coincide.
	private async concrete(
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

	// Resolve a pool model to the conservative INTERSECTION of its members'
	// capabilities: the smallest context window and output cap, the reasoning
	// efforts every member supports, and the modalities all of them accept —
	// so a request valid for the pool stays valid after a failover. Capability
	// metadata is account-specific, so every distinct member is resolved.
	override async resolveModel(
		provider: string,
		model: string,
		signal?: AbortSignal,
	): Promise<LlmResolvedModelInfo> {
		return (await this.prepareCall(provider, model, signal)).model;
	}

	override async prepareCall(
		provider: string,
		model: string,
		signal?: AbortSignal,
	): Promise<PreparedAdapterCall> {
		const definition = (await withAbortSignal(() => this.pools(), signal)).get(
			poolKey(provider, model),
		);
		if (definition === undefined) {
			throw new LlmError(`unknown pool model "${model}"`, "NO_ADAPTER");
		}
		const members = await withAbortSignal(
			() => this.concrete(definition.members),
			signal,
		);
		const { resolved, eligible, lastFailure } = await this.resolveMembers(
			model,
			members,
			signal,
		);
		if (resolved.length === 0) {
			throw new LlmError(
				`pool "${model}" has no usable member`,
				"NO_ADAPTER",
				lastFailure === undefined ? {} : { cause: lastFailure },
			);
		}
		return {
			model: poolModelInfo(provider, model, definition, resolved),
			stream: (options) => this.streamMembers(options, eligible),
		};
	}

	// Resolve every member's own model, tolerating per-member failures (a
	// misconfigured tier member, a logged-out provider throwing AUTH): the pool
	// serves as long as ONE member resolves, mirroring stream()'s failover.
	// @param model - the pool model id (for diagnostics).
	// @param members - the concrete members to resolve.
	// @param signal - aborts the resolution.
	// @returns the resolved infos, their members, and the last failure seen.
	private async resolveMembers(
		model: string,
		members: ConcretePoolMember[],
		signal?: AbortSignal,
	): Promise<{
		resolved: LlmResolvedModelInfo[];
		eligible: ConcretePoolMember[];
		lastFailure: unknown;
	}> {
		const resolved: LlmResolvedModelInfo[] = [];
		const eligible: ConcretePoolMember[] = [];
		let lastFailure: unknown;
		for (const member of members) {
			const adapter = this.options.adapters[member.provider];
			if (adapter === undefined) {
				continue;
			}
			try {
				resolved.push(
					await withAbortSignal(
						() =>
							adapter.resolveOwnModel(
								member.provider,
								member.model,
								member.account,
							),
						signal,
					),
				);
				eligible.push(member);
			} catch (error: unknown) {
				signal?.throwIfAborted();
				lastFailure = error;
				this.warnOnce(
					`pool "${model}": member ${memberLabel(member)} failed to resolve` +
						` (${error instanceof Error ? error.message : String(error)}); excluding it`,
				);
			}
		}
		return { resolved, eligible, lastFailure };
	}

	async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
		const definition = (
			await withAbortSignal(() => this.pools(), options.signal)
		).get(poolKey(options.provider, options.model));
		if (definition === undefined) {
			throw new LlmError(`unknown pool model "${options.model}"`, "NO_ADAPTER");
		}
		const members = await withAbortSignal(
			() => this.concrete(definition.members),
			options.signal,
		);
		yield* this.streamMembers(options, members);
	}

	private async *streamMembers(
		options: GenerateOptions,
		members: ConcretePoolMember[],
	): AsyncIterable<StreamChunk> {
		const candidates = await withAbortSignal(
			() => this.select(options.model, members, options.sessionId),
			options.signal,
		);
		if (candidates.length === 0) {
			throw this.exhausted(options.model, members);
		}
		let lastFailure: MemberFailure | undefined;
		let tried = 0;
		const emptied: ConcretePoolMember[] = [];
		for (const member of candidates) {
			options.signal?.throwIfAborted();
			const adapter = this.options.adapters[member.provider];
			if (adapter === undefined) {
				continue;
			}
			tried += 1;
			let started: StartedMember;
			try {
				started = await startMember(adapter, options, member, this.options);
			} catch (error: unknown) {
				this.recordFailure(options, member, error);
				lastFailure = { member, error };
				if (error instanceof LlmError && error.code === EMPTY_RESPONSE_CODE) {
					emptied.push(member);
				}
				continue;
			}
			this.remember(options.model, options.sessionId, member);
			yield* relayMember(started);
			return;
		}
		const retryNow = emptied.some((member) =>
			this.options.health.isMemberAvailable(
				member.provider,
				member.account,
				member.model,
			),
		);
		throw this.exhausted(options.model, members, lastFailure, tried, retryNow);
	}

	// Rethrow what must reach the caller; otherwise cool the failed member
	// down and warn that the next one is tried.
	// @param options - the request being served.
	// @param member - the member whose attempt failed.
	// @param error - the failure before any output.
	private recordFailure(
		options: GenerateOptions,
		member: ConcretePoolMember,
		error: unknown,
	): void {
		options.signal?.throwIfAborted();
		const classification = classifyPoolFailure(error, member.provider);
		if (classification.action === "throw") {
			throw error;
		}
		if ("cooldownMs" in classification) {
			this.options.health.markUnavailable(
				classification.scope === "account"
					? accountKey(member.provider, member.account)
					: memberKey(member.provider, member.account, member.model),
				classification.cooldownMs,
				classification.reason,
			);
			// Re-poll after quota failure, preserving known exhaustion on other
			// model lanes if that lookup fails. Usage-endpoint cooldowns remain.
			// Transient/auth failures say nothing about quota — keep the cache.
			if (
				classification.reason === QUOTA_EXCEEDED_CODE ||
				classification.reason === "RATE_LIMIT"
			) {
				this.options.usage.expire(member.provider, member.account);
			}
		}
		this.options.onWarn(
			`pool "${options.model}": ${memberLabel(member)} failed before any output` +
				` (${describeFailure(error)}); trying the next member`,
		);
	}

	// Health and known quota exhaustion filter BOTH strategies. An applicable
	// window at >=100% is skipped unless Codex reports remaining credits; those
	// accounts stay eligible but rank after every account that still has
	// included quota. `quota_aware` ranks healthy members by urgency, then
	// tries near-full (95–<100%) members by urgency too. Members without
	// telemetry score zero. Stickiness cannot retain an exhausted member, or
	// a credit-funded member while included quota remains; within the preferred
	// class it uses `switchMargin`.
	private async select(
		poolId: string,
		members: ConcretePoolMember[],
		sessionId: GenerateOptions["sessionId"],
	): Promise<ConcretePoolMember[]> {
		const usable = members.filter(
			(member) =>
				this.options.adapters[member.provider] !== undefined &&
				this.options.health.isMemberAvailable(
					member.provider,
					member.account,
					member.model,
				),
		);
		if (usable.length === 0) {
			return [];
		}
		const quotas = new Map<ConcretePoolMember, MemberQuota>(
			await Promise.all(
				usable.map(
					async (member) =>
						[
							member,
							await this.options.usage.quotaFor(
								member,
								this.options.strategy === "quota_normalized",
							),
						] as const,
				),
			),
		);
		const eligible = usable.filter((member) => !quotas.get(member)?.exhausted);
		if (eligible.length === 0) {
			throw this.quotaExhausted(poolId);
		}
		const included = eligible.filter(
			(member) => quotas.get(member)?.creditFunded !== true,
		);
		const creditFunded = eligible.filter(
			(member) => quotas.get(member)?.creditFunded === true,
		);
		const stickyMember =
			sessionId === undefined
				? undefined
				: eligible.find(
						(member) =>
							memberKey(member.provider, member.account, member.model) ===
							this.sticky.get(stickyKey(poolId, sessionId)),
					);
		const stickySpendsCredits =
			stickyMember !== undefined &&
			quotas.get(stickyMember)?.creditFunded === true &&
			included.length > 0;
		if (this.options.strategy === "priority") {
			const ordered = [...included, ...creditFunded];
			return stickyMember === undefined || stickySpendsCredits
				? ordered
				: [
						stickyMember,
						...ordered.filter((member) => member !== stickyMember),
					];
		}
		return this.orderByUrgency(
			included,
			creditFunded,
			quotas,
			stickySpendsCredits ? undefined : stickyMember,
			stickyMember,
		);
	}

	// The error for a pool whose every usable account is out of quota.
	// @param poolId - the pool model id.
	// @returns the quota error, already reported through onWarn.
	private quotaExhausted(poolId: string): LlmError {
		const message =
			`pool "${poolId}": all currently usable accounts have exhausted subscription quota (>=100% in an applicable window) and have no remaining Codex credits.` +
			" Request stopped. Wait for a quota reset, add credits, or refresh this account’s usage in Settings > Subscriptions after using a reset card." +
			" 订阅额度已耗尽且没有剩余 Codex credits，已停止请求。补充 credits 或使用重置卡后，请在设置 → 订阅中刷新对应账号的用量。";
		this.options.onWarn(message);
		return new LlmError(message, QUOTA_EXCEEDED_CODE);
	}

	// Order the members of the quota-aware strategies: urgency within the
	// included class, then near-full and credit-funded ones.
	// @param included - members still on included quota.
	// @param creditFunded - members spending credits.
	// @param quotas - the quota of each member.
	// @param stickyHeld - the sticky member when it may keep leading, else undefined.
	// @param stickyMember - the sticky member whatever its funding.
	// @returns the members in attempt order.
	private orderByUrgency(
		included: ConcretePoolMember[],
		creditFunded: ConcretePoolMember[],
		quotas: ReadonlyMap<ConcretePoolMember, MemberQuota>,
		stickyHeld: ConcretePoolMember | undefined,
		stickyMember: ConcretePoolMember | undefined,
	): ConcretePoolMember[] {
		const scored = included.filter(
			(member) => quotas.get(member)?.available === true,
		);
		const nearFull = included.filter(
			(member) => quotas.get(member)?.available === false,
		);
		const byUrgency = (a: ConcretePoolMember, b: ConcretePoolMember): number =>
			(quotas.get(b)?.urgency ?? 0) - (quotas.get(a)?.urgency ?? 0);
		scored.sort(byUrgency);
		nearFull.sort(byUrgency);
		const quotaFull = [...nearFull, ...creditFunded];
		if (stickyMember !== undefined && scored.includes(stickyMember)) {
			const best = scored[0];
			if (best === undefined) {
				return [...scored, ...quotaFull];
			}
			const stickyUrgency = quotas.get(stickyMember)?.urgency ?? 0;
			const bestUrgency = quotas.get(best)?.urgency ?? 0;
			if (
				best === stickyMember ||
				bestUrgency <= stickyUrgency * this.options.switchMargin
			) {
				// Sticky holds (no challenger beats it by the margin): lead with it.
				scored.splice(scored.indexOf(stickyMember), 1);
				scored.unshift(stickyMember);
			}
		} else if (
			scored.length === 0 &&
			stickyHeld !== undefined &&
			quotaFull.includes(stickyHeld)
		) {
			// Sticky holds when it stays on included quota, or when all included quota is gone.
			quotaFull.splice(quotaFull.indexOf(stickyHeld), 1);
			quotaFull.unshift(stickyHeld);
		}
		return [...scored, ...quotaFull];
	}

	// Pin the serving member to the session (with bounded memory).
	private remember(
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

	// The error for an exhausted pool. It says WHY (issue #139): the last
	// member failure of this request when members were tried, or the cooling
	// record that kept every member out of the candidate set — and its `code`
	// is that failure's own code, never a synthetic `RATE_LIMIT` (a transport
	// blip on a single-member pool used to be reported as a rate limit). The
	// earliest recovery hint is scoped to THIS pool's members (the health
	// registry is shared across pools). `retryNow` drops the hint: a member
	// that returned an empty completion keeps no cooldown and can be retried
	// at once, so another member's cooldown must not set the wait.
	private exhausted(
		model: string,
		pool: ConcretePoolMember[],
		last?: MemberFailure,
		tried = 0,
		retryNow = false,
	): LlmError {
		const keys = new Set<string>();
		for (const member of pool) {
			keys.add(memberKey(member.provider, member.account, member.model));
			keys.add(accountKey(member.provider, member.account));
		}
		const now = Date.now();
		const cooling = retryNow
			? undefined
			: this.options.health.earliestRecoveryRecord(keys, now);
		const retryAfterMs =
			cooling === undefined
				? undefined
				: Math.max(cooling.unavailableUntil - now, 1);
		const recovers =
			retryAfterMs === undefined
				? ""
				: ` recovers in ${formatDuration(retryAfterMs)}`;
		const { code, message } = exhaustedReport(
			model,
			pool.length,
			tried,
			last,
			cooling,
			recovers,
		);
		const failure =
			last?.error instanceof LlmError ? last.error.failure : undefined;
		this.options.onWarn(message);
		return llmErrorFromFailure(
			{
				message,
				code,
				...(retryAfterMs === undefined
					? {}
					: { providerRetryAfterMs: retryAfterMs }),
				...(failure?.status === undefined ? {} : { status: failure.status }),
				...(failure?.requestId === undefined
					? {}
					: { requestId: failure.requestId }),
			},
			last === undefined ? undefined : { cause: last.error },
		);
	}
}

/**
 * A member whose stream has produced its first content chunk
 */
interface StartedMember {
	iterator: AsyncIterator<StreamChunk>;
	first: StreamChunk;
	leadingUsage: StreamChunk[];
}

/**
 * Open a member stream up to its first content chunk. Usage is metadata, not
 * delivered model content, and empty completions commonly send usage before
 * their terminal failure, so leading usage chunks are buffered.
 *
 * @param adapter - the member's provider adapter
 * @param options - the request being served
 * @param member - the member to attempt
 * @param deps - the pool's observers
 * @returns the opened stream with its first content chunk
 */
async function startMember(
	adapter: AccountAwareAdapter,
	options: GenerateOptions,
	member: ConcretePoolMember,
	deps: Pick<PoolAdapterOptions, "onRequestEnd">,
): Promise<StartedMember> {
	const iterator = streamAccountWithReplay(
		adapter,
		{ ...options, provider: member.provider },
		member.account,
		member.model,
		deps.onRequestEnd,
	)[Symbol.asyncIterator]();
	const leadingUsage: StreamChunk[] = [];
	try {
		let first = await iterator.next();
		while (!first.done && first.value.type === "usage") {
			leadingUsage.push(first.value);
			first = await iterator.next();
		}
		if (first.done === true) {
			throw new LlmError(
				`${memberLabel(member)} returned an empty stream`,
				EMPTY_RESPONSE_CODE,
			);
		}
		if (first.value.type === "finish" && first.value.reason.kind === "error") {
			throw llmErrorFromFailure(first.value.reason.failure);
		}
		return { iterator, first: first.value, leadingUsage };
	} catch (error: unknown) {
		try {
			await iterator.return?.();
		} catch {
			/* preserve the attempt failure */
		}
		throw error;
	}
}

/**
 * Relay an opened member stream to the caller. Past the first content chunk
 * there is no clean attempt boundary: whatever the member does next (including
 * failing) reaches the caller as-is. The finally closes the member stream when
 * the CALLER walks away early (break / .return()) — manual iteration does not
 * propagate closure the way `yield*` would, and a half-consumed member stream
 * must not linger holding its connection.
 *
 * @param started - the opened member stream
 * @returns the member's chunks, leading usage first
 */
async function* relayMember(
	started: StartedMember,
): AsyncGenerator<StreamChunk> {
	const { iterator, first, leadingUsage } = started;
	try {
		yield* leadingUsage;
		yield first;
		for (
			let next = await iterator.next();
			next.done !== true;
			next = await iterator.next()
		) {
			yield next.value;
		}
	} finally {
		try {
			await iterator.return?.();
		} catch {
			// Closing a half-consumed member stream must not mask the outcome.
		}
	}
}

/**
 * Build the pool's model info from the intersection of its members' capabilities.
 *
 * @param provider - the pool's provider route
 * @param model - the pool model id
 * @param definition - the pool definition
 * @param resolved - the resolved info of every usable member
 * @returns the conservative pool model info
 */
function poolModelInfo(
	provider: string,
	model: string,
	definition: PoolDefinition,
	resolved: readonly LlmResolvedModelInfo[],
): LlmResolvedModelInfo {
	const contextWindows = resolved
		.map((info) => info.context?.contextWindow)
		.filter(isNumber);
	const maxTokens = resolved
		.map((info) => info.defaultMaxTokens)
		.filter(isNumber);
	const reasoning = intersectReasoning(resolved);
	const modalities = intersectModalities(resolved);
	return {
		provider,
		id: model,
		name: definition.name ?? model,
		...(definition.description === undefined
			? {}
			: { description: definition.description }),
		...(contextWindows.length > 0
			? { context: { contextWindow: Math.min(...contextWindows) } }
			: {}),
		...(maxTokens.length > 0
			? { defaultMaxTokens: Math.min(...maxTokens) }
			: {}),
		...(reasoning === undefined ? {} : { reasoning }),
		...(modalities === undefined ? {} : { inputModalities: modalities }),
	};
}

/**
 * Pick the code and message of an exhausted-pool error from why it ran dry.
 *
 * @param model - the pool model id
 * @param poolSize - the number of members in the pool
 * @param tried - the number of members attempted
 * @param last - the last member failure of this request
 * @param cooling - the cooling record that kept members out
 * @param recovers - the recovery hint suffix
 * @returns the error code and message
 */
function exhaustedReport(
	model: string,
	poolSize: number,
	tried: number,
	last: MemberFailure | undefined,
	cooling: ReturnType<PoolHealthRegistry["earliestRecoveryRecord"]>,
	recovers: string,
): { code: string; message: string } {
	if (last !== undefined) {
		const { member, error } = last;
		return {
			code: error instanceof LlmError ? error.code : "TRANSPORT",
			message:
				`pool "${model}" exhausted: ${tried} of ${poolSize} member(s) failed;` +
				` last ${memberLabel(member)} (${describeFailure(error)})` +
				(cooling === undefined ? "" : `; earliest member${recovers}`),
		};
	}
	if (cooling !== undefined) {
		return {
			code: cooling.reason,
			message:
				`pool "${model}" exhausted: every member is cooling down;` +
				` ${cooling.key} (${cooling.reason})${recovers}`,
		};
	}
	return {
		code: "NO_ADAPTER",
		message: `pool "${model}" exhausted: no usable member`,
	};
}

/** The member that failed last in one request, with its failure. */
interface MemberFailure {
	member: ConcretePoolMember;
	error: unknown;
}

/** `CODE: message` for an LlmError, the message alone otherwise. */
function describeFailure(error: unknown): string {
	if (error instanceof LlmError) {
		return `${error.code}: ${error.message}`;
	}
	return error instanceof Error ? error.message : String(error);
}

/** Compact human duration (`42s`, `4m12s`, `35h00m`). */
function formatDuration(ms: number): string {
	const total = Math.max(1, Math.round(ms / 1000));
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const seconds = total % 60;
	if (hours > 0) {
		return `${hours}h${String(minutes).padStart(2, "0")}m`;
	}
	if (minutes > 0) {
		return `${minutes}m${String(seconds).padStart(2, "0")}s`;
	}
	return `${seconds}s`;
}

function stickyKey(
	poolId: string,
	sessionId: NonNullable<GenerateOptions["sessionId"]>,
): string {
	return `${String(sessionId)}|${poolId}`;
}

function isNumber(value: number | undefined): value is number {
	return value !== undefined;
}

/** Reasoning efforts every member supports (id intersection, first member's order). */
function intersectReasoning(
	resolved: readonly LlmResolvedModelInfo[],
): LlmResolvedModelInfo["reasoning"] | undefined {
	const [first, ...rest] = resolved;
	if (first?.reasoning === undefined) {
		return undefined;
	}
	const efforts = first.reasoning.efforts.filter((effort) =>
		rest.every(
			(info) =>
				info.reasoning?.efforts.some((other) => other.id === effort.id) ===
				true,
		),
	);
	if (efforts.length === 0) {
		return undefined;
	}
	const defaultEffort =
		first.reasoning.defaultEffort !== undefined &&
		efforts.some((effort) => effort.id === first.reasoning?.defaultEffort)
			? first.reasoning.defaultEffort
			: undefined;
	return { efforts, ...(defaultEffort === undefined ? {} : { defaultEffort }) };
}

/** Modalities all members accept; undefined when any member leaves it unknown. */
function intersectModalities(
	resolved: readonly LlmResolvedModelInfo[],
): LlmResolvedModelInfo["inputModalities"] | undefined {
	const [first, ...rest] = resolved;
	if (first?.inputModalities === undefined) {
		return undefined;
	}
	const modalities = first.inputModalities.filter((modality) =>
		rest.every((info) => info.inputModalities?.includes(modality) === true),
	);
	// An empty intersection would declare negative capability ("accepts
	// nothing"); report unknown instead — the serving member enforces its own
	// limits at request time.
	return modalities.length === 0 ? undefined : modalities;
}
