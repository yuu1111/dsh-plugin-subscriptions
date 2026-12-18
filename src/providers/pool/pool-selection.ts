import type { GenerateOptions } from "@deepseek-ai/dsh-llm";
import { LlmError, QUOTA_EXCEEDED_CODE } from "@deepseek-ai/dsh-llm";
import { subscriptionsLocales } from "../../client/i18n/locales.js";
import {
	allowanceDecision,
	googleAiUltraLlmError,
} from "../google-ai-ultra/errors.js";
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
	protected recordFailure(
		options: GenerateOptions,
		member: ConcretePoolMember,
		error: unknown,
	): { accountRejected: boolean; retryUntil: number | undefined } {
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
				classification.retryAfterMs,
			);
			if (
				classification.reason === QUOTA_EXCEEDED_CODE ||
				classification.reason === "RATE_LIMIT"
			) {
				this.options.usage.expire(member.provider, member.account);
			}
		}
		const delay =
			error instanceof LlmError
				? error.failure.providerRetryAfterMs
				: undefined;
		this.options.onWarn(
			`pool "${options.model}": ${memberLabel(member)} failed before any output` +
				` (${describeFailure(error)}); trying the next member`,
		);
		return {
			accountRejected:
				"scope" in classification && classification.scope === "account",
			retryUntil: delay === undefined ? undefined : Date.now() + delay,
		};
	}

	protected async select(
		poolId: string,
		members: ConcretePoolMember[],
		sessionId: GenerateOptions["sessionId"],
	): Promise<ConcretePoolMember[]> {
		const routable = members.filter(
			(member) => this.options.adapters[member.provider] !== undefined,
		);
		const quotas = new Map<ConcretePoolMember, MemberQuota>();
		await Promise.all(
			routable.map(async (member) => {
				const { provider, account, model } = member;
				const { health, usage } = this.options;
				const park = health.quotaPark(provider, account, model);
				if (
					park === undefined &&
					!health.isMemberAvailable(provider, account, model)
				) {
					return;
				}
				const quota = await usage.quotaFor(
					member,
					this.options.strategy === "quota_normalized",
					park?.record.recordedAt,
				);
				quotas.set(member, quota);
				if (
					park !== undefined &&
					quota.freshEvidence &&
					!quota.exhausted &&
					health.releaseQuotaPark(park)
				) {
					this.options.onWarn(
						`pool "${poolId}": released quota cooldown for ${memberLabel(member)}`,
					);
				}
			}),
		);
		const usable = routable.filter(
			(member) =>
				quotas.has(member) &&
				this.options.health.isMemberAvailable(
					member.provider,
					member.account,
					member.model,
				),
		);
		if (usable.length === 0) {
			if (
				routable.length > 0 &&
				routable.every((member) => {
					const quota = quotas.get(member);
					return quota?.freshEvidence && quota.exhausted;
				})
			) {
				throw this.quotaExhausted(
					poolId,
					routable.every((member) => member.provider === "codex"),
				);
			}
			return [];
		}
		const eligible = usable.filter((member) => !quotas.get(member)?.exhausted);
		if (eligible.length === 0) {
			throw this.quotaExhausted(
				poolId,
				usable.every((member) => member.provider === "codex"),
			);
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

	protected quotaExhausted(poolId: string, codexOnly: boolean): LlmError {
		const language = this.options.locale?.toLowerCase().split("-")[0];
		const messages =
			subscriptionsLocales[
				language === "ja" || language === "zh" ? language : "en"
			];
		const message = (
			codexOnly ? messages.poolCodexQuotaExhausted : messages.poolQuotaExhausted
		).replace("{pool}", () => poolId);
		this.options.onWarn(message);
		return new LlmError(message, QUOTA_EXCEEDED_CODE);
	}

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
				scored.splice(scored.indexOf(stickyMember), 1);
				scored.unshift(stickyMember);
			}
		} else if (
			scored.length === 0 &&
			stickyHeld !== undefined &&
			quotaFull.includes(stickyHeld)
		) {
			quotaFull.splice(quotaFull.indexOf(stickyHeld), 1);
			quotaFull.unshift(stickyHeld);
		}
		return [...scored, ...quotaFull];
	}

	protected exhausted(
		model: string,
		pool: ConcretePoolMember[],
		last?: MemberFailure,
		tried = 0,
		retryNow = false,
		localRetryUntil?: number,
	): LlmError {
		const now = Date.now();
		const allowanceDeadline = retryNow
			? undefined
			: this.allowanceRecovery(pool, now);
		if (
			allowanceDeadline !== undefined &&
			!(pool.length === 1 && last?.error instanceof LlmError)
		) {
			const allowance = allowanceDecision((allowanceDeadline - now) / 1000);
			return googleAiUltraLlmError({
				...allowance,
				message: `pool "${model}" exhausted. ${allowance.message}`,
			});
		}
		const cooling = retryNow
			? undefined
			: this.earliestMemberRecovery(pool, now);
		const deadline = cooling?.retryUntil ?? localRetryUntil;
		const retryAfterMs =
			!retryNow &&
			deadline !== undefined &&
			Number.isFinite(deadline) &&
			deadline > now
				? deadline - now
				: undefined;
		if (pool.length === 1 && last?.error instanceof LlmError) {
			const { error } = last;
			return error.failure.providerRetryAfterMs === undefined &&
				retryAfterMs !== undefined
				? LlmError.fromFailure(
						{ ...error.failure, providerRetryAfterMs: retryAfterMs },
						{ cause: error },
					)
				: error;
		}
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
		return LlmError.fromFailure(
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

	private allowanceRecovery(
		pool: ConcretePoolMember[],
		now: number,
	): number | undefined {
		let earliest = Number.POSITIVE_INFINITY;
		for (const { provider, account } of pool) {
			if (this.options.adapters[provider] === undefined) {
				continue;
			}
			const deadline = this.options.health.accountAllowanceRecovery(
				provider,
				account,
				now,
			);
			if (deadline === undefined) {
				return undefined;
			}
			earliest = Math.min(earliest, deadline);
		}
		return Number.isFinite(earliest) ? earliest : undefined;
	}

	private earliestMemberRecovery(pool: ConcretePoolMember[], now: number) {
		let cooling: ReturnType<typeof this.options.health.memberRecovery>;
		for (const { provider, account, model } of pool) {
			if (this.options.adapters[provider] === undefined) {
				continue;
			}
			const recovery = this.options.health.memberRecovery(
				provider,
				account,
				model,
				now,
			);
			if (
				recovery !== undefined &&
				(cooling === undefined || recovery.retryUntil < cooling.retryUntil)
			) {
				cooling = recovery;
			}
		}
		return cooling;
	}
}
