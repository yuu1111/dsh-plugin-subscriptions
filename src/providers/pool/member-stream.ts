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
 * ストリームが最初の内容チャンクを返したメンバー
 */
export interface StartedMember {
	iterator: AsyncIterator<StreamChunk>;
	first: StreamChunk;
	leadingUsage: StreamChunk[];
}

/**
 * メンバーのストリームを開始し、最初の内容チャンクまで読み取る
 *
 * 使用量はメタデータであり、
 * モデルが返した内容ではない
 *
 * 空の生成結果では最後のエラーより先に使用量が届くことが多いため、
 * 内容に先行する使用量チャンクはバッファーに保持する
 *
 * @param adapter - メンバーのプロバイダーアダプター
 * @param options - 処理するリクエスト
 * @param member - 試行対象のメンバー
 * @param deps - プールのオブザーバー
 * @returns 開いたストリームと最初の内容チャンク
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
 * 開いたメンバーのストリームを呼び出し側へ中継する
 *
 * 最初の内容チャンクを送った後は、
 * それまでの試行を切り離せないため、以後のチャンクもエラーもそのまま呼び出し側へ伝える
 * 呼び出し側が `break` や `.return()` で途中終了した場合は、`finally` でメンバーのストリームを閉じる
 * 手動で反復すると `yield*` のように終了が伝わらず、読みかけのストリームが接続を保持し続けるためである
 *
 * @param started - 開いたメンバーのストリーム
 * @returns メンバーのチャンク
 *   先行する使用量チャンクを最初に返す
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
