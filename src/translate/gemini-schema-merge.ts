import { defined } from "../core/defined.js";
import { isRecord } from "../core/is-record.js";
import {
	NUMERIC_TYPES,
	SCALAR_TYPES,
	type Schema,
	uniqueStrings,
} from "./gemini-schema-common.js";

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
export interface UnionAnnotations {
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
 *
 * @param branches - 正規化済みの null でないブランチ
 * @param nullable - nullable を付けるか
 * @param isRoot - ルートの和集合か
 * @param annotations - 和集合の注釈
 * @returns まとめたスキーマ
 */
export function mergeUnionBranches(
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
