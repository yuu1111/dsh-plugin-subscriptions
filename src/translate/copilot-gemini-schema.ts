/**
 * Copilot 経由の Gemini `/chat/completions` 向けにツールスキーマを整える処理
 *
 * GitHub Copilot が Gemini モデルを仲介する際に使う Vertex/Gemini Schema の変換処理は、
 * Copilot の別のバックエンド（Claude、GPT）が受け付ける標準の JSON Schema の構文でも
 * 拒否し、詳細を示さない HTTP 400 の `invalid_request_body` を返す
 *
 * このモジュールでは、
 * Copilot 経由の Gemini に送る段階でツール定義を正規化する
 *
 * 呼び出し元のスキーマは
 * 変更せず、Gemini 以外のモデルにも手を加えない
 */

import { isRecord } from "../core/is-record.js";
import type { Schema } from "./gemini-schema-common.js";
import { normalizeNode } from "./gemini-schema-normalize.js";
import { preprocessSchema } from "./gemini-schema-preprocess.js";

/**
 * Copilot のモデル識別子が Gemini モデルを指定しているか判定する
 *
 * 接頭辞なしの
 * `gemini-*` またはベンダー接頭辞付きの `google/gemini-*` が対象で、大文字と小文字は区別しない
 *
 * @param model - ワイヤ形式のモデル識別子
 * @returns Gemini モデルであれば true
 */
export function isCopilotGeminiModel(model: string): boolean {
	const trimmed = model.trim();
	const slash = trimmed.lastIndexOf("/");
	const bare = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
	return bare.toLowerCase().startsWith("gemini");
}

/**
 * GitHub Copilot 経由の Gemini `/chat/completions` エンドポイント向けに、ツール1件の
 * JSON Schema の `parameters` オブジェクトを整える
 *
 * 入力は変更しない
 *
 * @param parameters - ツールのパラメータースキーマ
 * @returns ルートがオブジェクト型の、Gemini と互換性のある JSON Schema
 */
export function sanitizeCopilotGeminiSchema(
	parameters: Record<string, unknown>,
): Record<string, unknown> {
	const preprocessed = preprocessSchema(parameters, parameters) ?? {};
	return normalizeNode(preprocessed, true);
}

/**
 * GitHub Copilot 経由の Gemini 向けに Chat Completions の `tools` 配列を整える
 * 関数名で重複を除き（最初の宣言を残す）、空でない説明を確保し、すべての
 * `function.parameters` スキーマを正規化する
 *
 * 入力オブジェクトは変更しない
 *
 * @param tools - `toChatTools` が作ったワイヤ形式の Chat Completions ツール
 * @returns Copilot 経由の Gemini `/chat/completions` に送信できるツール配列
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
