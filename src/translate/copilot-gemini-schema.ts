import { defined } from "../core/defined.js";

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

type Schema = Record<string, unknown>;

const MAX_REF_DEPTH = 32;
const SCALAR_TYPES = new Set([
	"object",
	"array",
	"string",
	"integer",
	"number",
	"boolean",
]);
const NUMERIC_TYPES = new Set(["integer", "number"]);

function isRecord(value: unknown): value is Schema {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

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

/** Whether a raw schema node represents solely JSON Schema `null`. */
function isNullSchema(value: unknown): boolean {
	if (!isRecord(value)) {
		return false;
	}
	if (value.type === "null") {
		return true;
	}
	if (
		Array.isArray(value.type) &&
		value.type.length === 1 &&
		value.type[0] === "null"
	) {
		return true;
	}
	if (
		value.const === null &&
		value.type === undefined &&
		value.anyOf === undefined &&
		value.oneOf === undefined
	) {
		return true;
	}
	return false;
}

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
 */
function preprocessSchema(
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

/** Append an extra hint sentence to a description without duplicating it. */
function appendDescription(existing: unknown, note: string): string {
	const base = typeof existing === "string" ? existing.trim() : "";
	if (base.length === 0) {
		return note;
	}
	if (base.includes(note)) {
		return base;
	}
	return `${base} ${note}`;
}

/** Deduplicate string lists in insertion order. */
function uniqueStrings(values: readonly unknown[]): string[] {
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

/** Merge `extra` into `target` for `allOf` intersections. */
function absorbIntersection(target: Schema, extra: Schema): void {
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
function pickNumbers(node: Schema, keys: readonly string[]): Schema {
	const picked: Schema = {};
	for (const key of keys) {
		const value = node[key];
		if (typeof value === "number") {
			picked[key] = value;
		}
	}
	return picked;
}

/**
 * 型配列の展開で、型ごとに引き継ぐキーを選ぶ
 *
 * @param node - 展開元のスキーマ
 * @param rawType - 展開する単一の型
 * @returns その型に引き継ぐキー
 */
function typeBranchFields(node: Schema, rawType: string): Schema {
	switch (rawType) {
		case "object":
			return {
				...(isRecord(node.properties) ? { properties: node.properties } : {}),
				...(Array.isArray(node.required) ? { required: node.required } : {}),
			};
		case "array":
			return {
				...(node.items === undefined ? {} : { items: node.items }),
				...pickNumbers(node, ["minItems", "maxItems"]),
			};
		case "string": {
			const strings = Array.isArray(node.enum) ? uniqueStrings(node.enum) : [];
			return {
				...(strings.length > 0 ? { enum: strings } : {}),
				...pickNumbers(node, ["minLength", "maxLength"]),
				...(typeof node.pattern === "string" ? { pattern: node.pattern } : {}),
			};
		}
		case "integer":
		case "number":
			return pickNumbers(node, ["minimum", "maximum"]);
		default:
			return {};
	}
}

/** Expand a JSON Schema `type: [...]` array into single-type branches. */
function expandTypeArray(node: Schema, types: readonly string[]): Schema[] {
	const branches: Schema[] = [];
	const seen = new Set<string>();
	for (const rawType of types) {
		if (!SCALAR_TYPES.has(rawType) || seen.has(rawType)) {
			continue;
		}
		seen.add(rawType);
		const branch: Schema = {
			type: rawType,
			...typeBranchFields(node, rawType),
		};
		branches.push(normalizeNode(branch, false));
	}
	return branches;
}

/**
 * 同じ型のブランチをまとめるときに引き継ぐ注釈
 */
interface GroupMeta {
	title: unknown;
	description: unknown;
	nullable: boolean;
}

/**
 * ブランチ群から title、description、nullable を集める
 *
 * @param branches - 同じ型のブランチ
 * @returns 引き継ぐ注釈
 */
function groupMetaOf(branches: readonly Schema[]): GroupMeta {
	return {
		description: branches
			.map((b) => b.description)
			.find((d) => typeof d === "string" && d.length > 0),
		title: branches
			.map((b) => b.title)
			.find((t) => typeof t === "string" && t.length > 0),
		nullable: branches.some((b) => b.nullable === true),
	};
}

/**
 * 注釈から title と description のキーを作る
 *
 * @param meta - 引き継ぐ注釈
 * @returns title と description を持つオブジェクト
 */
function metaFields(meta: GroupMeta): Schema {
	return {
		...(meta.title === undefined ? {} : { title: meta.title }),
		...(meta.description === undefined
			? {}
			: { description: meta.description }),
	};
}

/**
 * nullable のときだけ `nullable: true` を持つオブジェクトを返す
 *
 * @param meta - 引き継ぐ注釈
 * @returns nullable のキー
 */
function nullableFields(meta: GroupMeta): Schema {
	return meta.nullable ? { nullable: true } : {};
}

/**
 * ブランチ 1 つ分の properties を統合先へ加える
 *
 * @param properties - 統合先の properties
 * @param branch - 取り込むブランチ
 */
function mergeBranchProperties(properties: Schema, branch: Schema): void {
	if (!isRecord(branch.properties)) {
		return;
	}
	for (const [name, prop] of Object.entries(branch.properties)) {
		if (!isRecord(prop)) {
			continue;
		}
		const existing = properties[name];
		if (!Object.hasOwn(properties, name)) {
			properties[name] = prop;
		} else if (
			isRecord(existing) &&
			JSON.stringify(existing) !== JSON.stringify(prop)
		) {
			properties[name] = mergeUnionBranches([existing, prop], false, false);
		}
	}
}

/**
 * object ブランチを 1 つの object スキーマへまとめる
 *
 * @param branches - object のブランチ
 * @param meta - 引き継ぐ注釈
 * @returns まとめた object スキーマ
 */
function mergeObjectGroup(
	branches: readonly Schema[],
	meta: GroupMeta,
): Schema {
	const properties: Schema = {};
	for (const branch of branches) {
		mergeBranchProperties(properties, branch);
	}
	const requiredSets = branches.map(
		(branch) =>
			new Set(
				Array.isArray(branch.required) ? uniqueStrings(branch.required) : [],
			),
	);
	const sharedRequired = [...(requiredSets[0] ?? [])].filter(
		(name) =>
			Object.hasOwn(properties, name) &&
			requiredSets.every((set) => set.has(name)),
	);
	return {
		type: "object",
		...metaFields(meta),
		properties,
		...(sharedRequired.length > 0 ? { required: sharedRequired } : {}),
		...nullableFields(meta),
	};
}

/**
 * array ブランチを 1 つの array スキーマへまとめる
 *
 * @param branches - array のブランチ
 * @param meta - 引き継ぐ注釈
 * @returns まとめた array スキーマ
 */
function mergeArrayGroup(branches: readonly Schema[], meta: GroupMeta): Schema {
	const itemSchemas = branches.map((branch) =>
		isRecord(branch.items) ? branch.items : { type: "string" },
	);
	const items = mergeUnionBranches(itemSchemas, false, false);
	return {
		type: "array",
		...metaFields(meta),
		items,
		...nullableFields(meta),
	};
}

/**
 * string ブランチを 1 つの string スキーマへまとめる
 *
 * @param branches - string のブランチ
 * @param meta - 引き継ぐ注釈
 * @returns まとめた string スキーマ
 */
function mergeStringGroup(
	branches: readonly Schema[],
	meta: GroupMeta,
): Schema {
	// Only keep enum if EVERY branch constrains via string enum; an unconstrained
	// string branch subsumes any enum branch (Copilot Gemini 400s on overlapping
	// scalar anyOf like [{type:"string",enum:[...]}, {type:"string"}]).
	const allHaveEnums = branches.every(
		(b) => Array.isArray(b.enum) && b.enum.length > 0,
	);
	const enumValues = allHaveEnums
		? uniqueStrings(
				branches.flatMap((b) => (Array.isArray(b.enum) ? b.enum : [])),
			)
		: [];
	return {
		type: "string",
		...metaFields(meta),
		...(enumValues.length > 0 ? { enum: enumValues } : {}),
		...nullableFields(meta),
	};
}

/**
 * integer と number のブランチを 1 つの数値スキーマへまとめる
 *
 * @param branches - 数値のブランチ
 * @param meta - 引き継ぐ注釈
 * @returns まとめた数値スキーマ
 */
function mergeNumericGroup(
	branches: readonly Schema[],
	meta: GroupMeta,
): Schema {
	const allInteger = branches.every((b) => b.type === "integer");
	const minimums = branches
		.map((b) => b.minimum)
		.filter((v): v is number => typeof v === "number");
	const maximums = branches
		.map((b) => b.maximum)
		.filter((v): v is number => typeof v === "number");
	return {
		type: allInteger ? "integer" : "number",
		...metaFields(meta),
		...(minimums.length === branches.length
			? { minimum: Math.min(...minimums) }
			: {}),
		...(maximums.length === branches.length
			? { maximum: Math.max(...maximums) }
			: {}),
		...nullableFields(meta),
	};
}

/** Merge two normalized schemas of the same scalar type into one widened schema. */
function mergeSameTypeGroup(
	typeKey: string,
	branches: readonly Schema[],
): Schema {
	if (branches.length === 1) {
		return { ...defined(branches[0], "branches[0] is missing") };
	}
	const meta = groupMetaOf(branches);
	switch (typeKey) {
		case "object":
			return mergeObjectGroup(branches, meta);
		case "array":
			return mergeArrayGroup(branches, meta);
		case "string":
			return mergeStringGroup(branches, meta);
		case "numeric":
			return mergeNumericGroup(branches, meta);
		default:
			return {
				type: typeKey,
				...metaFields(meta),
				...nullableFields(meta),
			};
	}
}

/**
 * 和集合に付ける title と description
 */
interface UnionAnnotations {
	description?: string;
	title?: string;
}

/**
 * 和集合の注釈から title と description のキーを作る
 *
 * @param annotations - 和集合の注釈
 * @returns title と description を持つオブジェクト
 */
function annotationFields(annotations?: UnionAnnotations): Schema {
	return {
		...(annotations?.title === undefined ? {} : { title: annotations.title }),
		...(annotations?.description === undefined
			? {}
			: { description: annotations.description }),
	};
}

/**
 * 和集合のブランチを平坦にし、入れ子の anyOf を 1 段に展開する
 *
 * @param branches - 正規化済みのブランチ
 * @returns 平坦にしたブランチ
 */
function flattenUnionBranches(branches: readonly Schema[]): Schema[] {
	const flat: Schema[] = [];
	for (const branch of branches) {
		if (Array.isArray(branch.anyOf)) {
			for (const inner of branch.anyOf) {
				if (isRecord(inner)) {
					flat.push(inner);
				}
			}
		} else {
			flat.push(branch);
		}
	}
	return flat;
}

/**
 * ルートの和集合を 1 つの object スキーマへまとめる
 *
 * @param flat - 平坦にしたブランチ
 * @param annotations - 和集合の注釈
 * @returns まとめた object スキーマ
 */
function mergeRootUnion(
	flat: readonly Schema[],
	annotations?: UnionAnnotations,
): Schema {
	const objectBranches = flat.filter((b) => b.type === "object");
	const merged =
		objectBranches.length > 0
			? mergeSameTypeGroup("object", objectBranches)
			: { type: "object", properties: {} };
	delete merged.nullable;
	if (annotations?.title !== undefined && merged.title === undefined) {
		merged.title = annotations.title;
	}
	if (
		annotations?.description !== undefined &&
		merged.description === undefined
	) {
		merged.description = annotations.description;
	}
	return merged;
}

/**
 * 型が決まらない和集合を string へ落とす
 *
 * @param annotations - 和集合の注釈
 * @param nullable - nullable を付けるか
 * @returns string スキーマ
 */
function stringFallback(
	annotations: UnionAnnotations | undefined,
	nullable: boolean,
): Schema {
	return {
		type: "string",
		...annotationFields(annotations),
		...(nullable ? { nullable: true } : {}),
	};
}

/**
 * ブランチを正規の型ごとにグループ分けする integer と number は同じグループに入れる
 *
 * @param flat - 平坦にしたブランチ
 * @returns 型ごとのグループ、型のないブランチがあれば undefined
 */
function groupBranchesByType(
	flat: readonly Schema[],
): Map<string, Schema[]> | undefined {
	const groups = new Map<string, Schema[]>();
	for (const branch of flat) {
		const rawType = typeof branch.type === "string" ? branch.type : undefined;
		if (rawType === undefined || !SCALAR_TYPES.has(rawType)) {
			// Untyped branch: degrade gracefully to string rather than sending an
			// untyped union branch that Copilot Gemini rejects with 400.
			return undefined;
		}
		const groupKey = NUMERIC_TYPES.has(rawType) ? "numeric" : rawType;
		const existing = groups.get(groupKey);
		if (existing === undefined) {
			groups.set(groupKey, [branch]);
		} else {
			existing.push(branch);
		}
	}
	return groups;
}

/**
 * 1 つにまとまった和集合へ nullable と注釈を付ける
 *
 * @param merged - まとめたスキーマ
 * @param nullable - nullable を付けるか
 * @param annotations - 和集合の注釈
 * @returns 注釈を付けたスキーマ
 */
function annotateSingleGroup(
	merged: Schema,
	nullable: boolean,
	annotations?: UnionAnnotations,
): Schema {
	const single = { ...merged };
	if (nullable) {
		single.nullable = true;
	}
	if (annotations?.title !== undefined) {
		single.title = annotations.title;
	}
	if (annotations?.description !== undefined) {
		single.description = annotations.description;
	}
	return single;
}

/**
 * Merge normalized non-null union branches into the narrowest Gemini-accepted
 * representation:
 * - Root unions always collapse into one `object` schema.
 * - Single branch unwraps directly (preserving `nullable: true`).
 * - Same-type / numeric branches fold into one widened schema (eliminating
 *   disjoint object `anyOf` and overlapping scalar `anyOf` 400s).
 * - Multi-type unions keep at most one branch per canonical type under `anyOf`
 *   with no sibling `type` or `nullable`.
 */
function mergeUnionBranches(
	branches: readonly Schema[],
	nullable: boolean,
	isRoot: boolean,
	annotations?: UnionAnnotations,
): Schema {
	const flat = flattenUnionBranches(branches);
	if (isRoot) {
		return mergeRootUnion(flat, annotations);
	}
	if (flat.length === 0) {
		return stringFallback(annotations, nullable);
	}
	const groups = groupBranchesByType(flat);
	if (groups === undefined) {
		return stringFallback(annotations, nullable);
	}
	const mergedGroups = [...groups.entries()].map(([key, group]) =>
		mergeSameTypeGroup(key, group),
	);
	if (mergedGroups.length === 1) {
		return annotateSingleGroup(
			defined(mergedGroups[0], "mergedGroups[0] is missing"),
			nullable,
			annotations,
		);
	}
	// Distinct multi-type union: emit pure `anyOf` (no sibling `type`,
	// `nullable`, `properties`, or `items`, which Copilot Gemini rejects).
	return {
		...annotationFields(annotations),
		anyOf: mergedGroups,
	};
}

/**
 * 正規化の途中経過
 */
interface NormalizeState {
	working: Schema;
	description: string | undefined;
	nullable: boolean;
	stringEnum: string[] | undefined;
}

/**
 * 空でない文字列だけを返す
 *
 * @param value - 検査する値
 * @returns 空でない文字列、それ以外は undefined
 */
function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * 和集合の注釈を title と description から作る
 *
 * @param title - title
 * @param description - description
 * @returns 和集合の注釈
 */
function unionAnnotations(
	title: string | undefined,
	description: string | undefined,
): UnionAnnotations {
	return {
		...(title === undefined ? {} : { title }),
		...(description === undefined ? {} : { description }),
	};
}

/**
 * `allOf` の交差を作業用スキーマへ折り込む
 *
 * @param working - 作業用スキーマ
 */
function foldAllOf(working: Schema): void {
	if (!Array.isArray(working.allOf)) {
		return;
	}
	const members = working.allOf.filter(isRecord);
	delete working.allOf;
	for (const member of members) {
		absorbIntersection(working, normalizeNode(member, false));
	}
}

/**
 * タプル指定の配列スキーマを取り出す
 *
 * @param working - 作業用スキーマ
 * @returns タプルの要素スキーマ、タプルでなければ undefined
 */
function tupleSchemas(working: Schema): Schema[] | undefined {
	if (Array.isArray(working.prefixItems)) {
		return working.prefixItems.filter(isRecord);
	}
	if (Array.isArray(working.items)) {
		return working.items.filter(isRecord);
	}
	return undefined;
}

/**
 * タプル配列(`prefixItems` または配列値の `items`)を単一の items へ正規化する
 *
 * @param working - 作業用スキーマ
 */
function normalizeTuple(working: Schema): void {
	const tupleItems = tupleSchemas(working);
	if (tupleItems === undefined && working.prefixItems === undefined) {
		return;
	}
	delete working.prefixItems;
	if (!isRecord(working.items)) {
		const normalizedTuple = (tupleItems ?? []).map((entry) =>
			normalizeNode(entry, false),
		);
		working.items =
			normalizedTuple.length > 0
				? mergeUnionBranches(normalizedTuple, false, false)
				: { type: "string" };
	}
	if (working.type === undefined) {
		working.type = "array";
	}
}

/**
 * 型が未指定のときだけ型を設定する
 *
 * @param working - 作業用スキーマ
 * @param type - 設定する型
 */
function defaultType(working: Schema, type: string): void {
	if (working.type === undefined) {
		working.type = type;
	}
}

/**
 * `const` を型、enum、description のいずれかへ置き換える
 *
 * @param state - 正規化の途中経過
 */
function applyConst(state: NormalizeState): void {
	const { working } = state;
	if (!Object.hasOwn(working, "const")) {
		return;
	}
	const constValue = working.const;
	delete working.const;
	if (constValue === null) {
		state.nullable = true;
	} else if (typeof constValue === "string") {
		defaultType(working, "string");
		working.enum = [constValue];
	} else if (typeof constValue === "number") {
		defaultType(working, Number.isInteger(constValue) ? "integer" : "number");
		state.description = appendDescription(
			state.description,
			`Must be ${String(constValue)}.`,
		);
	} else if (typeof constValue === "boolean") {
		defaultType(working, "boolean");
		state.description = appendDescription(
			state.description,
			`Must be ${String(constValue)}.`,
		);
	}
}

/**
 * `oneOf` と `anyOf` のブランチを集める
 *
 * @param working - 作業用スキーマ
 * @returns 和集合のブランチ
 */
function rawUnionBranches(working: Schema): unknown[] {
	return [
		...(Array.isArray(working.anyOf) ? working.anyOf : []),
		...(Array.isArray(working.oneOf) ? working.oneOf : []),
	];
}

/**
 * 和集合を正規化し、null ブランチを nullable へ畳む
 *
 * @param state - 正規化の途中経過
 * @param rawUnion - 和集合のブランチ
 * @param title - title
 * @param isRoot - ルートノードか
 * @returns 正規化した和集合のスキーマ
 */
function normalizeUnion(
	state: NormalizeState,
	rawUnion: readonly unknown[],
	title: string | undefined,
	isRoot: boolean,
): Schema {
	const nonNullBranches: Schema[] = [];
	for (const branch of rawUnion) {
		if (isNullSchema(branch)) {
			state.nullable = true;
		} else if (isRecord(branch)) {
			nonNullBranches.push(normalizeNode(branch, false));
		}
	}
	return mergeUnionBranches(
		nonNullBranches,
		state.nullable,
		isRoot,
		unionAnnotations(title, state.description),
	);
}

/**
 * `type: [...]` の配列を単一の型へ畳む 複数の型が残るときは和集合として返す
 *
 * @param state - 正規化の途中経過
 * @param types - 型の配列
 * @param title - title
 * @param isRoot - ルートノードか
 * @returns 和集合として返すスキーマ、単一の型へ畳めた場合は undefined
 */
function normalizeTypeArray(
	state: NormalizeState,
	types: readonly unknown[],
	title: string | undefined,
	isRoot: boolean,
): Schema | undefined {
	const { working } = state;
	const rawTypes = uniqueStrings(types);
	if (rawTypes.includes("null")) {
		state.nullable = true;
	}
	const nonNullTypes = rawTypes.filter(
		(t) => t !== "null" && SCALAR_TYPES.has(t),
	);
	if (nonNullTypes.length === 0) {
		working.type = "string";
	} else if (nonNullTypes.length === 1) {
		working.type = nonNullTypes[0];
	} else if (nonNullTypes.every((t) => NUMERIC_TYPES.has(t))) {
		working.type = "number";
	} else {
		return mergeUnionBranches(
			expandTypeArray(working, nonNullTypes),
			state.nullable,
			isRoot,
			unionAnnotations(title, state.description),
		);
	}
	return undefined;
}

/**
 * 配列に直接付いた enum を、string の items の enum へ移す
 *
 * @param working - 作業用スキーマ
 * @param nonNull - null を除いた enum の値
 */
function moveEnumToItems(working: Schema, nonNull: readonly unknown[]): void {
	if (nonNull.length === 0 || !nonNull.every((v) => typeof v === "string")) {
		return;
	}
	const itemsObj: Schema = isRecord(working.items)
		? { ...working.items }
		: { type: "string" };
	if (itemsObj.type === undefined || itemsObj.type === "string") {
		itemsObj.type = "string";
		itemsObj.enum = uniqueStrings(nonNull);
		working.items = itemsObj;
	}
}

/**
 * enum の値から型を推定する
 *
 * @param values - null を除いた enum の値
 * @returns 推定した型
 */
function inferEnumType(values: readonly unknown[]): string {
	if (values.every((v) => typeof v === "number" && Number.isInteger(v))) {
		return "integer";
	}
	if (values.every((v) => typeof v === "number")) {
		return "number";
	}
	if (values.every((v) => typeof v === "boolean")) {
		return "boolean";
	}
	return "string";
}

/**
 * Gemini が受け付ける string の enum だけを残し、それ以外は description へ退避する
 *
 * @param state - 正規化の途中経過
 */
function applyEnum(state: NormalizeState): void {
	const { working } = state;
	if (!Array.isArray(working.enum)) {
		return;
	}
	const rawEnum = working.enum;
	if (rawEnum.includes(null)) {
		state.nullable = true;
	}
	const nonNull = rawEnum.filter((value) => value !== null);
	if (working.type === "array") {
		moveEnumToItems(working, nonNull);
		return;
	}
	if (nonNull.length === 0) {
		return;
	}
	if (
		nonNull.every((v) => typeof v === "string") &&
		(working.type === undefined || working.type === "string")
	) {
		working.type = "string";
		state.stringEnum = uniqueStrings(nonNull);
		return;
	}
	// Non-string enum (e.g. integer/number/boolean enum): infer scalar type
	// if omitted, drop enum from wire schema, and preserve choices in description.
	if (working.type === undefined) {
		working.type = inferEnumType(nonNull);
	}
	state.description = appendDescription(
		state.description,
		`Allowed values: ${nonNull.map((v) => String(v)).join(", ")}.`,
	);
}

/**
 * ノードの最終的なスカラー型を決める
 *
 * @param working - 作業用スキーマ
 * @param isRoot - ルートノードか
 * @returns 最終的な型
 */
function resolveScalarType(working: Schema, isRoot: boolean): string {
	if (isRoot) {
		return "object";
	}
	if (typeof working.type === "string" && SCALAR_TYPES.has(working.type)) {
		return working.type;
	}
	if (isRecord(working.properties)) {
		return "object";
	}
	if (isRecord(working.items)) {
		return "array";
	}
	if (
		typeof working.minimum === "number" ||
		typeof working.maximum === "number"
	) {
		return "number";
	}
	return "string";
}

/**
 * object ノードの properties と required を出力へ書き込む
 *
 * @param out - 書き込み先
 * @param working - 作業用スキーマ
 */
function emitObjectFields(out: Schema, working: Schema): void {
	const properties: Schema = {};
	if (isRecord(working.properties)) {
		for (const [propName, propSchema] of Object.entries(working.properties)) {
			if (isRecord(propSchema)) {
				properties[propName] = normalizeNode(propSchema, false);
			}
		}
	}
	out.properties = properties;
	if (Array.isArray(working.required)) {
		const validRequired = uniqueStrings(working.required).filter((name) =>
			Object.hasOwn(properties, name),
		);
		if (validRequired.length > 0) {
			out.required = validRequired;
		}
	}
}

/**
 * 型に応じたキーを出力へ書き込む
 *
 * @param out - 書き込み先
 * @param state - 正規化の途中経過
 * @param resolvedType - 最終的な型
 */
function emitTypeFields(
	out: Schema,
	state: NormalizeState,
	resolvedType: string,
): void {
	const { working } = state;
	if (resolvedType === "object") {
		emitObjectFields(out, working);
	} else if (resolvedType === "array") {
		out.items = isRecord(working.items)
			? normalizeNode(working.items, false)
			: { type: "string" };
		Object.assign(out, pickNumbers(working, ["minItems", "maxItems"]));
	} else if (resolvedType === "string") {
		if (state.stringEnum !== undefined && state.stringEnum.length > 0) {
			out.enum = state.stringEnum;
		}
		Object.assign(out, pickNumbers(working, ["minLength", "maxLength"]));
		if (typeof working.pattern === "string") {
			out.pattern = working.pattern;
		}
	} else if (resolvedType === "integer" || resolvedType === "number") {
		Object.assign(out, pickNumbers(working, ["minimum", "maximum"]));
	}
}

/** Recursively normalize one preprocessed schema node for Copilot Gemini. */
function normalizeNode(input: Schema, isRoot: boolean): Schema {
	const working: Schema = { ...input };
	foldAllOf(working);
	const title = nonEmptyString(working.title);
	const state: NormalizeState = {
		working,
		description: nonEmptyString(working.description),
		nullable: working.nullable === true,
		stringEnum: undefined,
	};
	normalizeTuple(working);
	applyConst(state);

	// Unions are handled before scalar `type` arrays so nullable unions like
	// `str_replace_editor`'s `oneOf: [T, {type: "null"}]` collapse cleanly to
	// `{ ...T, nullable: true }`.
	const rawUnion = rawUnionBranches(working);
	if (rawUnion.length > 0) {
		return normalizeUnion(state, rawUnion, title, isRoot);
	}
	if (Array.isArray(working.type)) {
		const union = normalizeTypeArray(state, working.type, title, isRoot);
		if (union !== undefined) {
			return union;
		}
	}
	if (working.type === "null") {
		state.nullable = true;
		working.type = "string";
	}
	applyEnum(state);

	const resolvedType = resolveScalarType(working, isRoot);
	const out: Schema = { type: resolvedType };
	if (title !== undefined) {
		out.title = title;
	}
	if (state.description !== undefined) {
		out.description = state.description;
	}
	emitTypeFields(out, state, resolvedType);
	if (state.nullable && !isRoot) {
		out.nullable = true;
	}
	return out;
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
