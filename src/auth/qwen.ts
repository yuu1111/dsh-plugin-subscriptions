import { createHash } from "node:crypto";
import { arch, platform } from "node:os";
import type { QwenSession } from "./session-types.js";

export const QWEN_TOKEN_PLAN_BASE =
	"https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1";
export const QWEN_STANDARD_BASE =
	"https://maas.qianwenaiapi.com/compatible-mode/v1";
export const QWEN_PREEMPT_MS = 5 * 60_000;
export const QWEN_USER_AGENT = `QwenCode/0.27.3 (${platform()}; ${arch()})`;

const TOKEN_PLAN_LABEL = "Token Plan";
const STANDARD_LABEL = "按量计费";

export interface QwenApiKey {
	key: string;
	baseURL: string;
	plan: string;
}

export function parseQwenApiKey(value: unknown): QwenApiKey {
	if (typeof value !== "string" || /[\p{Cc}\p{Cf}]/u.test(value)) {
		throw new Error("Invalid Qwen API key");
	}
	const key = value.trim();
	if (key.length < 1 || key.length > 4096 || !/^[\x21-\x7e]+$/.test(key)) {
		throw new Error("Invalid Qwen API key");
	}
	if (key.startsWith("sk-sp-")) {
		return { key, baseURL: QWEN_TOKEN_PLAN_BASE, plan: TOKEN_PLAN_LABEL };
	}
	if (key.startsWith("sk-ws-") || key.startsWith("sk-")) {
		return { key, baseURL: QWEN_STANDARD_BASE, plan: STANDARD_LABEL };
	}
	throw new Error(
		"Qwen 千问AI平台 needs an sk-sp- (Token Plan) or sk-ws-/sk- (pay-as-you-go) API key",
	);
}

export function qwenSessionFromKey(value: unknown): QwenSession {
	const { key, baseURL, plan } = parseQwenApiKey(value);
	const suffix = createHash("sha256").update(key).digest("hex").slice(0, 8);
	return {
		accessToken: key,
		refreshToken: key,
		expiresAt: Date.now() + 100 * 365 * 24 * 60 * 60_000,
		account: `${plan} · ${suffix}`,
		plan,
		baseURL,
	};
}

export function refreshQwen(session: QwenSession): Promise<QwenSession> {
	return Promise.resolve(session);
}

export function isQwenPermanentRefreshError(): boolean {
	return false;
}
