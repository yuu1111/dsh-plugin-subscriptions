import { randomUUID } from "node:crypto";
import {
	type ResetConfirmation,
	type ResetConsumeOutcome,
	type ResetOffer,
	resetCreditUnexpired,
	resetEligibility,
	selectResetCredit,
} from "../../core/codex-reset.js";
import type { ProviderUsage, ResetCredit } from "../../core/usage-types.js";
import type { WindowKind } from "../../usage/constants.js";

function offer(
	usage: ProviderUsage,
	credit: ResetCredit | undefined,
	now: number,
): ResetOffer {
	if (usage.resetCreditsError !== undefined) {
		throw new Error("Reset credits could not be verified.");
	}
	const result = resetEligibility(usage, credit, now);
	if (result === "unknownPlan") {
		throw new Error(
			"Reset blocked: account plan is missing or unsupported for manual reset coverage.",
		);
	}
	if (typeof result === "string") {
		throw new Error(
			"Reset blocked: fresh weekly or monthly usage must be at least 80%, or a covered 5-hour window must be exhausted with the selected credit expiring within 3 days.",
		);
	}
	return result;
}

export class ResetRedemption {
	private tickets = new Map<
		string,
		{
			account: string;
			creditId: string;
			expiresAt: number;
			planGroup: ResetOffer["planGroup"];
		}
	>();
	private busy = new Set<string>();
	private uncertain = new Set<string>();

	constructor(
		private readonly read: (
			account: string,
			signal: AbortSignal,
		) => Promise<ProviderUsage>,
		private readonly consume: (
			account: string,
			creditId: string,
			requestId: string,
			signal: AbortSignal,
		) => Promise<ResetConsumeOutcome>,
		private readonly invalidate: (account: string) => void,
		private readonly onRedeemed: (
			account: string,
			at: number,
			kinds: readonly WindowKind[],
		) => void,
	) {}

	private assertIdle(account: string): void {
		if (this.busy.has(account) || this.uncertain.has(account)) {
			throw new Error(
				"Reset blocked: an operation is pending or its outcome is uncertain. Check Codex before retrying.",
			);
		}
	}

	async prepare(
		account: string,
		signal: AbortSignal,
	): Promise<ResetConfirmation> {
		this.assertIdle(account);
		const usage = await this.read(account, signal);
		const now = Date.now();
		this.assertIdle(account);
		const credit = selectResetCredit(usage.resetCredits, now);
		const checked = offer(usage, credit, now);
		if (!credit) {
			throw new Error("No available reset credit.");
		}
		for (const [key, value] of this.tickets) {
			if (value.account === account || value.expiresAt <= now) {
				this.tickets.delete(key);
			}
		}
		const ticket = randomUUID();
		const expiresAt = now + 60_000;
		this.tickets.set(ticket, {
			account,
			creditId: credit.id,
			expiresAt,
			planGroup: checked.planGroup,
		});
		return {
			ticket,
			expiresAt,
			...checked,
			...(credit.expiresAt === undefined
				? {}
				: { creditExpiresAt: credit.expiresAt }),
		};
	}

	private recordRedemption(account: string, checked: ResetOffer): void {
		const kinds: WindowKind[] = [];
		if (checked.weeklyUsedPercent) {
			kinds.push("weekly");
		}
		if (checked.sessionUsedPercent) {
			kinds.push("5h");
		}
		if (checked.monthlyUsedPercent) {
			kinds.push("monthly");
		}
		try {
			this.onRedeemed(account, Date.now(), kinds);
		} catch {
			/* 通知の失敗を、確定済みのリセットの失敗とはみなさない */
		}
	}

	async redeem(
		account: string,
		ticket: string,
		signal: AbortSignal,
	): Promise<ResetConsumeOutcome> {
		const pending = this.tickets.get(ticket);
		this.tickets.delete(ticket);
		if (
			!pending ||
			pending.account !== account ||
			pending.expiresAt <= Date.now()
		) {
			throw new Error("Confirmation expired. Start again.");
		}
		this.assertIdle(account);
		this.busy.add(account);
		try {
			const usage = await this.read(account, signal);
			const now = Date.now();
			if (pending.expiresAt <= now) {
				throw new Error("Confirmation expired. Start again.");
			}
			if (usage.resetCreditsError !== undefined) {
				throw new Error("Reset credits could not be verified.");
			}
			const credit = usage.resetCredits?.find(
				(c) => c.id === pending.creditId && resetCreditUnexpired(c, now),
			);
			if (!credit) {
				throw new Error(
					"The selected reset is no longer available. Start again to reconfirm.",
				);
			}
			const checked = offer(usage, credit, now);
			if (checked.planGroup !== pending.planGroup) {
				throw new Error("Reset coverage changed. Start again to reconfirm.");
			}
			signal.throwIfAborted();
			this.uncertain.add(account);
			let outcome: ResetConsumeOutcome;
			try {
				outcome = await this.consume(
					account,
					pending.creditId,
					randomUUID(),
					signal,
				);
				if (outcome !== "reset" && outcome !== "nothing_to_reset") {
					throw new Error("Unexpected reset outcome.");
				}
			} catch (error) {
				throw new Error(
					"Reset outcome could not be confirmed. Do not retry or restart to bypass this block; verify credits and limits in Codex first.",
					{ cause: error },
				);
			}
			this.uncertain.delete(account);
			if (outcome === "reset") {
				this.recordRedemption(account, checked);
			}
			return outcome;
		} finally {
			this.busy.delete(account);
			this.invalidate(account);
		}
	}
}
