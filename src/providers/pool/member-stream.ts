/**
 * プールのメンバーストリームを最初の内容チャンクまで開き、呼び出し側へ中継する
 */

import type { GenerateOptions, StreamChunk } from "@deepseek-ai/dsh-llm";
import { EMPTY_RESPONSE_CODE, LlmError } from "@deepseek-ai/dsh-llm";
import { llmErrorFromFailure } from "../../core/errors.js";
import type { AccountAwareAdapter } from "../base/accounts.js";
import { streamAccountWithReplay } from "../base/replay.js";
import type { PoolAdapterOptions } from "./adapter-options.js";
import type { ConcretePoolMember } from "./family.js";
import { memberLabel } from "./member-report.js";

/**
 * A member whose stream has produced its first content chunk
 */
export interface StartedMember {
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
export async function startMember(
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
export async function* relayMember(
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
