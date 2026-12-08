import { isRecord } from "../core/is-record.js";
import {
	absorbIntersection,
	appendDescription,
	NUMERIC_TYPES,
	pickNumbers,
	SCALAR_TYPES,
	type Schema,
	uniqueStrings,
} from "./gemini-schema-common.js";
import {
	mergeUnionBranches,
	type UnionAnnotations,
} from "./gemini-schema-merge.js";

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

/**
 * Recursively normalize one preprocessed schema node for Copilot Gemini.
 *
 * @param input - 前処理済みのスキーマノード
 * @param isRoot - ルートノードか
 * @returns Gemini が受け付ける正規化済みのスキーマ
 */
export function normalizeNode(input: Schema, isRoot: boolean): Schema {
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
