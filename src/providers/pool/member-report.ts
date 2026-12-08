/**
 * プールのメンバー表示、失敗の説明、枯渇エラーの報告の組み立て
 */

import { LlmError } from "@deepseek-ai/dsh-llm";
import type { ConcretePoolMember, PoolMemberRef } from "./family.js";
import type { PoolHealthRegistry } from "./health.js";

/**
 * メンバー 1 つの表示形(アカウント固定ならアカウントを含む)
 *
 * @param member - 表示するメンバー
 * @returns 表示用の文字列
 */
export function memberLabel(member: PoolMemberRef): string {
	return member.account === undefined
		? `${member.provider}/${member.model}`
		: `${member.provider}/${member.account}/${member.model}`;
}

/**
 * 1 リクエストで最後に失敗したメンバーとその失敗
 */
export interface MemberFailure {
	member: ConcretePoolMember;
	error: unknown;
}

/**
 * LlmError なら `CODE: message`、それ以外はメッセージのみ
 *
 * @param error - 失敗の原因
 * @returns 説明の文字列
 */
export function describeFailure(error: unknown): string {
	if (error instanceof LlmError) {
		return `${error.code}: ${error.message}`;
	}
	return error instanceof Error ? error.message : String(error);
}

/**
 * 時間を短い表記にする(`42s`、`4m12s`、`35h00m`)
 *
 * @param ms - ミリ秒
 * @returns 表記の文字列
 */
export function formatDuration(ms: number): string {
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
export function exhaustedReport(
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
