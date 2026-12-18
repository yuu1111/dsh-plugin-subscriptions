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
import {
	CODEX_COMPACTION_UNCERTAIN,
	CODEX_WEBSOCKET_UNCERTAIN,
} from "../codex/errors.js";
import type { ConcretePoolMember } from "./family.js";
import { poolKey } from "./family.js";
import { accountKey } from "./health.js";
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

	async owns(provider: ProviderId, model: string): Promise<boolean> {
		return (await this.pools()).has(poolKey(provider, model));
	}

	async resolveModel(
		provider: string,
		model: string,
		signal?: AbortSignal,
	): Promise<LlmResolvedModelInfo> {
		return (await this.prepareCall(provider, model, signal)).model;
	}

	async prepareCall(
		provider: string,
		model: string,
		signal: AbortSignal | undefined,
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
		const rejectedAccounts = new Set<string>();
		let earliestRetryUntil = Number.POSITIVE_INFINITY;
		for (const member of candidates) {
			options.signal?.throwIfAborted();
			const adapter = this.options.adapters[member.provider];
			const account = accountKey(member.provider, member.account);
			if (
				adapter === undefined ||
				rejectedAccounts.has(account) ||
				!this.options.health.isMemberAvailable(
					member.provider,
					member.account,
					member.model,
				)
			) {
				continue;
			}
			tried += 1;
			let started: StartedMember;
			try {
				const recovered =
					(await this.options.recoverHistory?.(options, member)) ?? options;
				started = await startMember(adapter, recovered, member, this.options);
			} catch (error: unknown) {
				if (
					error instanceof LlmError &&
					(error.code === CODEX_WEBSOCKET_UNCERTAIN ||
						error.code === CODEX_COMPACTION_UNCERTAIN)
				) {
					throw error;
				}
				const { accountRejected, retryUntil } = this.recordFailure(
					options,
					member,
					error,
				);
				if (accountRejected) {
					rejectedAccounts.add(account);
				}
				earliestRetryUntil = Math.min(
					earliestRetryUntil,
					retryUntil ?? Number.POSITIVE_INFINITY,
				);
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
		const retryNow = emptied.some(
			(member) =>
				!rejectedAccounts.has(accountKey(member.provider, member.account)) &&
				this.options.health.isMemberAvailable(
					member.provider,
					member.account,
					member.model,
				),
		);
		throw this.exhausted(
			options.model,
			members,
			lastFailure,
			tried,
			retryNow,
			earliestRetryUntil,
		);
	}
}
