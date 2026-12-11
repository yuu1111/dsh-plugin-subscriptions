import { isRecord } from "../../core/is-record.js";

/**
 * Copilot Gemini スキーマ整形で共有するスキーマ型 キー名から値への対応を表す
 */
export type Schema = Record<string, unknown>;

/**
 * Gemini が受け付けるスカラー型の名前
 */
export const SCALAR_TYPES = new Set([
	"object",
	"array",
	"string",
	"integer",
	"number",
	"boolean",
]);

/**
 * 数値として扱う型の名前
 */
export const NUMERIC_TYPES = new Set(["integer", "number"]);

/**
 * 説明文へ補足の一文を、重複させずに追記する
 *
 * @param existing - 既存の description
 * @param note - 追記する一文
 * @returns 追記後の description
 */
export function appendDescription(existing: unknown, note: string): string {
	const base = typeof existing === "string" ? existing.trim() : "";
	if (base.length === 0) {
		return note;
	}
	if (base.includes(note)) {
		return base;
	}
	return `${base} ${note}`;
}

/**
 * 文字列の配列を、挿入順を保ったまま重複なしにする
 *
 * @param values - 検査する値の配列
 * @returns 重複を除いた文字列の配列
 */
export function uniqueStrings(values: readonly unknown[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const value of values) {
		if (typeof value === "string" && !seen.has(value)) {
			seen.add(value);
			out.push(value);
		}
	}
	return out;
}

/**
 * allOf の交差で、2 つのスキーマの properties を統合する
 *
 * @param target - 統合先のスキーマ
 * @param properties - 取り込む properties
 */
function absorbProperties(target: Schema, properties: Schema): void {
	const mergedProps: Schema = isRecord(target.properties)
		? { ...target.properties }
		: {};
	for (const [name, prop] of Object.entries(properties)) {
		if (!Object.hasOwn(mergedProps, name)) {
			mergedProps[name] = prop;
		} else if (isRecord(mergedProps[name]) && isRecord(prop)) {
			const combined: Schema = { ...mergedProps[name] };
			absorbIntersection(combined, prop);
			mergedProps[name] = combined;
		}
	}
	target.properties = mergedProps;
}

/**
 * allOf の交差として extra を target へ統合する
 *
 * @param target - 統合先のスキーマ
 * @param extra - 取り込むスキーマ
 */
export function absorbIntersection(target: Schema, extra: Schema): void {
	const { properties, required, ...rest } = extra;
	for (const [key, value] of Object.entries(rest)) {
		if (target[key] === undefined) {
			target[key] = value;
		}
	}
	if (isRecord(properties)) {
		absorbProperties(target, properties);
	}
	if (Array.isArray(required)) {
		const prev = Array.isArray(target.required) ? target.required : [];
		const next = uniqueStrings([...prev, ...required]);
		if (next.length > 0) {
			target.required = next;
		}
	}
}

/**
 * ノードから数値のキーだけを取り出す
 *
 * @param node - 取り出し元のスキーマ
 * @param keys - 取り出すキー
 * @returns 数値だったキーだけを持つオブジェクト
 */
export function pickNumbers(node: Schema, keys: readonly string[]): Schema {
	const picked: Schema = {};
	for (const key of keys) {
		const value = node[key];
		if (typeof value === "number") {
			picked[key] = value;
		}
	}
	return picked;
}
