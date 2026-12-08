/**
 * Copilot Gemini `/chat/completions` tool-schema sanitizer.
 *
 * GitHub Copilot proxies Gemini models through a Vertex/Gemini Schema
 * translation layer that rejects standard JSON Schema constructs other
 * Copilot backends (Claude, GPT) accept, returning a generic HTTP 400
 * `invalid_request_body`. This module normalizes tool definitions at the
 * Copilot Gemini chat boundary without mutating caller schemas or touching
 * non-Gemini models.
 */

import { isRecord } from "../core/is-record.js";
import type { Schema } from "./gemini-schema-common.js";
import { normalizeNode } from "./gemini-schema-normalize.js";
import { preprocessSchema } from "./gemini-schema-preprocess.js";

/**
 * Whether a Copilot model identifier targets a Gemini model (bare `gemini-*`
 * or vendor-prefixed `google/gemini-*`, case-insensitive).
 *
 * @param model - wire model identifier.
 * @returns true when the model is a Gemini model.
 */
export function isCopilotGeminiModel(model: string): boolean {
	const trimmed = model.trim();
	const slash = trimmed.lastIndexOf("/");
	const bare = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
	return bare.toLowerCase().startsWith("gemini");
}

/**
 * Sanitize one tool's JSON Schema `parameters` object for GitHub Copilot's
 * Gemini `/chat/completions` endpoint without mutating the input.
 *
 * @param parameters - tool parameter schema.
 * @returns a Gemini-compatible object-rooted JSON Schema.
 */
export function sanitizeCopilotGeminiSchema(
	parameters: Record<string, unknown>,
): Record<string, unknown> {
	const preprocessed = preprocessSchema(parameters, parameters) ?? {};
	return normalizeNode(preprocessed, true);
}

/**
 * Sanitize a Chat Completions `tools` array for GitHub Copilot's Gemini models:
 * deduplicates tools by function name (keeping the first declaration), ensures
 * a non-empty description, and normalizes every `function.parameters` schema.
 * Input objects are never mutated.
 *
 * @param tools - wire Chat Completions tools produced by `toChatTools`.
 * @returns sanitized tools array ready for Copilot Gemini `/chat/completions`.
 */
export function sanitizeCopilotGeminiChatTools(
	tools: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
	const seenNames = new Set<string>();
	const out: Record<string, unknown>[] = [];
	for (const tool of tools) {
		const fn = isRecord(tool.function) ? tool.function : undefined;
		if (fn === undefined) {
			out.push(tool);
			continue;
		}
		if (isDuplicateToolName(fn, seenNames)) {
			continue;
		}
		out.push(sanitizeToolFunction(tool, fn));
	}
	return out;
}

/**
 * 関数名が既出か判定し、未出なら記録する 名前のない関数は重複とみなさない
 *
 * @param fn - ツールの function 定義
 * @param seenNames - 既出の関数名
 * @returns 既出の名前なら true
 */
function isDuplicateToolName(fn: Schema, seenNames: Set<string>): boolean {
	const name = typeof fn.name === "string" ? fn.name : "";
	if (name.length === 0) {
		return false;
	}
	if (seenNames.has(name)) {
		return true;
	}
	seenNames.add(name);
	return false;
}

/**
 * ツール 1 件の description と parameters を Gemini 向けに整える
 *
 * @param tool - 元のツール定義
 * @param fn - ツールの function 定義
 * @returns 整えたツール定義
 */
function sanitizeToolFunction(
	tool: Record<string, unknown>,
	fn: Schema,
): Record<string, unknown> {
	const description =
		typeof fn.description === "string" && fn.description.trim().length > 0
			? fn.description
			: "No description provided";
	const parameters = isRecord(fn.parameters)
		? sanitizeCopilotGeminiSchema(fn.parameters)
		: { type: "object", properties: {} };
	return {
		...tool,
		function: {
			...fn,
			description,
			parameters,
		},
	};
}
