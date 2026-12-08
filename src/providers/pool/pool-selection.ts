/**
 * PoolAdapter の選択層: メンバーの失敗記録・選択・順序付け・枯渇エラー
 */

import type { GenerateOptions } from "@deepseek-ai/dsh-llm";
import { LlmError, QUOTA_EXCEEDED_CODE } from "@deepseek-ai/dsh-llm";
import { llmErrorFromFailure } from "../../core/errors.js";
import type { ConcretePoolMember } from "./family.js";
import { accountKey, classifyPoolFailure, memberKey } from "./health.js";
import type { MemberFailure } from "./member-report.js";
import {
	describeFailure,
	exhaustedReport,
	formatDuration,
	memberLabel,
} from "./member-report.js";
import { PoolState, stickyKey } from "./pool-state.js";
import type { MemberQuota } from "./usage.js";

/**
 * 失敗の記録とメンバー選択を持つアダプターの層
 */
export abstract class PoolSelection extends PoolState {
	// Rethrow what must reach the caller; otherwise cool the failed member
	// down and warn that the next one is tried.
	// @param options - the request being served.
	// @param member - the member whose attempt failed.
	// @param error - the failure before any output.
	protected recordFailure(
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
	protected async select(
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
	protected quotaExhausted(poolId: string): LlmError {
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
	protected orderByUrgency(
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

	// The error for an exhausted pool. It says WHY (issue #139): the last
	// member failure of this request when members were tried, or the cooling
	// record that kept every member out of the candidate set — and its `code`
	// is that failure's own code, never a synthetic `RATE_LIMIT` (a transport
	// blip on a single-member pool used to be reported as a rate limit). The
	// earliest recovery hint is scoped to THIS pool's members (the health
	// registry is shared across pools). `retryNow` drops the hint: a member
	// that returned an empty completion keeps no cooldown and can be retried
	// at once, so another member's cooldown must not set the wait.
	protected exhausted(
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
