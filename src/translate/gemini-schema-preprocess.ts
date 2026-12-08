import { isRecord } from "../core/is-record.js";
import type { Schema } from "./gemini-schema-common.js";

const MAX_REF_DEPTH = 32;

/** Resolve a local JSON Pointer (`#/...`) against `root`, or return undefined. */
function lookupLocalRef(root: Schema, ref: string): Schema | undefined {
	if (!ref.startsWith("#/")) {
		return undefined;
	}
	let current: unknown = root;
	for (const segment of ref.slice(2).split("/")) {
		const key = segment.replaceAll("~1", "/").replaceAll("~0", "~");
		if (!isRecord(current) || !Object.hasOwn(current, key)) {
			return undefined;
		}
		current = current[key];
	}
	return isRecord(current) ? current : undefined;
}

const SUBSCHEMA_MAP_KEYS = new Set([
	"properties",
	"patternProperties",
	"$defs",
	"definitions",
	"dependentSchemas",
]);
const SUBSCHEMA_LIST_KEYS = new Set(["anyOf", "oneOf", "allOf", "prefixItems"]);
const SUBSCHEMA_SINGLE_KEYS = new Set([
	"items",
	"contains",
	"not",
	"if",
	"then",
	"else",
	"propertyNames",
	"contentSchema",
]);

const DROPPED_KEYWORDS = new Set([
	"$schema",
	"$id",
	"$anchor",
	"$dynamicRef",
	"$dynamicAnchor",
	"$defs",
	"definitions",
	"$comment",
]);

/**
 * 取り除く対象の JSON Schema キーワードか判定する
 *
 * @param key - スキーマのキー
 * @returns 取り除く対象なら true
 */
function isDroppedKeyword(key: string): boolean {
	return DROPPED_KEYWORDS.has(key) || key.startsWith("x-");
}

/**
 * サブスキーマの配列を前処理し、無効なものを除く
 *
 * @param list - サブスキーマの配列
 * @param root - $ref の解決元になるルートスキーマ
 * @param refs - 展開中の $ref
 * @param depth - 現在の深さ
 * @returns 前処理済みのサブスキーマ
 */
function preprocessSubschemas(
	list: readonly unknown[],
	root: Schema,
	refs: ReadonlySet<string>,
	depth: number,
): Schema[] {
	return list
		.map((entry) => preprocessSchema(entry, root, refs, depth))
		.filter((entry): entry is Schema => entry !== undefined);
}

/**
 * `$ref` を解決して前処理する 循環や解決不能な参照は兄弟キーだけを残す
 *
 * @param value - `$ref` を持つスキーマ
 * @param ref - `$ref` の値
 * @param root - $ref の解決元になるルートスキーマ
 * @param refs - 展開中の $ref
 * @param depth - 現在の深さ
 * @returns 前処理済みのスキーマ
 */
function preprocessRef(
	value: Schema,
	ref: string,
	root: Schema,
	refs: ReadonlySet<string>,
	depth: number,
): Schema | undefined {
	const { $ref: _ignored, ...siblings } = value;
	if (!refs.has(ref)) {
		const target = lookupLocalRef(root, ref);
		if (target !== undefined) {
			const nextRefs = new Set(refs);
			nextRefs.add(ref);
			return preprocessSchema(
				{ ...target, ...siblings },
				root,
				nextRefs,
				depth + 1,
			);
		}
	}
	return preprocessSchema(siblings, root, refs, depth + 1);
}

/**
 * `properties` の各プロパティを前処理する
 *
 * @param properties - プロパティ名からスキーマへの対応
 * @param root - $ref の解決元になるルートスキーマ
 * @param refs - 展開中の $ref
 * @param depth - 子に渡す深さ
 * @returns 前処理済みのプロパティ
 */
function preprocessProperties(
	properties: Schema,
	root: Schema,
	refs: ReadonlySet<string>,
	depth: number,
): Schema {
	const props: Schema = {};
	for (const [propName, propSchema] of Object.entries(properties)) {
		const resolved = preprocessSchema(propSchema, root, refs, depth);
		if (resolved !== undefined) {
			props[propName] = resolved;
		}
	}
	return props;
}

/**
 * スキーマの 1 キーを前処理して出力へ書き込む
 *
 * @param out - 書き込み先
 * @param key - キー
 * @param item - キーの値
 * @param root - $ref の解決元になるルートスキーマ
 * @param refs - 展開中の $ref
 * @param depth - 現在の深さ
 */
function preprocessEntry(
	out: Schema,
	key: string,
	item: unknown,
	root: Schema,
	refs: ReadonlySet<string>,
	depth: number,
): void {
	if (isDroppedKeyword(key)) {
		return;
	}
	const childDepth = depth + 1;
	if (key === "properties" && isRecord(item)) {
		out.properties = preprocessProperties(item, root, refs, childDepth);
		return;
	}
	if (SUBSCHEMA_MAP_KEYS.has(key)) {
		return;
	}
	if (key === "items") {
		const items = Array.isArray(item)
			? preprocessSubschemas(item, root, refs, childDepth)
			: preprocessSchema(item, root, refs, childDepth);
		if (items !== undefined) {
			out.items = items;
		}
		return;
	}
	if (SUBSCHEMA_LIST_KEYS.has(key) && Array.isArray(item)) {
		out[key] = preprocessSubschemas(item, root, refs, childDepth);
		return;
	}
	if (SUBSCHEMA_SINGLE_KEYS.has(key)) {
		return;
	}
	out[key] = item;
}

/**
 * Resolve local `$ref` pointers (gracefully dropping cyclic or unresolvable
 * refs), coerce boolean subschemas, and strip JSON Schema meta/$defs/x-*
 * keywords without altering property names under `properties`.
 *
 * @param value - 前処理するスキーマ
 * @param root - $ref の解決元になるルートスキーマ
 * @param refs - 展開中の $ref
 * @param depth - 現在の深さ
 * @returns 前処理済みのスキーマ、無効なスキーマなら undefined
 */
export function preprocessSchema(
	value: unknown,
	root: Schema,
	refs: ReadonlySet<string> = new Set(),
	depth = 0,
): Schema | undefined {
	if (value === true) {
		return {};
	}
	if (value === false) {
		return undefined;
	}
	if (!isRecord(value)) {
		return undefined;
	}
	if (depth > MAX_REF_DEPTH) {
		return {};
	}
	if (typeof value.$ref === "string") {
		return preprocessRef(value, value.$ref, root, refs, depth);
	}
	const out: Schema = {};
	for (const [key, item] of Object.entries(value)) {
		preprocessEntry(out, key, item, root, refs, depth);
	}
	return out;
}
