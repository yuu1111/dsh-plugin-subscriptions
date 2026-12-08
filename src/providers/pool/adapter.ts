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
import { EMPTY_RESPONSE_CODE, LlmError } from "@deepseek-ai/dsh-llm";
import { withAbortSignal } from "../../core/async.js";
import type { ProviderId } from "../../core/provider-id.js";
import type { ConcretePoolMember } from "./family.js";
import { poolKey } from "./family.js";
import type { MemberFailure } from "./member-report.js";
import { memberLabel } from "./member-report.js";
import type { StartedMember } from "./member-stream.js";
import { relayMember, startMember } from "./member-stream.js";
import { poolModelInfo } from "./model-info.js";
import { PoolSelection } from "./pool-selection.js";

/**
 * 複数アカウントのメンバーを束ねて失敗時に切り替えるアダプター
 */
export class PoolAdapter extends PoolSelection {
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
}
