/**
 * Ids of independent single-account model entries: the account is encoded into the id.
 */

import { LlmError } from "@deepseek-ai/dsh-llm";

/** Reserved namespace, recognized even when malformed or no longer enabled. */
export const ACCOUNT_MODEL_PREFIX = "~account:";
export function accountModelId(account: string, model: string): string {
	return `${ACCOUNT_MODEL_PREFIX}${encodeURIComponent(account)}:${encodeURIComponent(model)}`;
}
export function parseAccountModelId(
	id: string,
): { account: string; model: string } | undefined {
	if (!id.startsWith(ACCOUNT_MODEL_PREFIX)) {
		return undefined;
	}
	const parts = id.slice(ACCOUNT_MODEL_PREFIX.length).split(":");
	try {
		const [encodedAccount, encodedModel, ...rest] = parts;
		if (
			encodedAccount === undefined ||
			encodedModel === undefined ||
			rest.length > 0
		) {
			throw new Error();
		}
		const account = decodeURIComponent(encodedAccount);
		const model = decodeURIComponent(encodedModel);
		if (!account || !model || accountModelId(account, model) !== id) {
			throw new Error();
		}
		return { account, model };
	} catch {
		throw new LlmError("Invalid independent account model id", "NO_ADAPTER");
	}
}
