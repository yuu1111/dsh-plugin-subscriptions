import type { LlmError } from "@deepseek-ai/dsh-llm";

export const CLAUDE_FAST_MODE_BETA = "fast-mode-2026-02-01";

// The model catalog does not advertise this capability.
const FAST_MODELS = new Set([
	"claude-opus-5-5",
	"claude-fable-5-2",
	"claude-mythos-5-2",
	"claude-opus-5",
]);

export function claudeSupportsFastMode(model: string): boolean {
	return FAST_MODELS.has(model.replace(/-\d{8}$/, ""));
}

export function fastModeCooldown(error: LlmError): number | undefined {
	const { status, providerRetryAfterMs } = error.failure;
	if (status === 429 || status === 529) {
		return Math.min(300_000, Math.max(15_000, providerRetryAfterMs ?? 60_000));
	}
	return (status === 400 || status === 402 || status === 403) &&
		/fast[ _-]?mode|\bspeed\b|usage credits|extra usage|credits_required/i.test(
			error.message,
		)
		? 300_000
		: undefined;
}
