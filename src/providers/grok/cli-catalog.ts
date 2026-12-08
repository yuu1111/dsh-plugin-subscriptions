import { attributionHeaders, ReasoningEffortId } from "@deepseek-ai/dsh-llm";
import type { GrokSession } from "../../auth/session-types.js";
import type { FetchFn } from "../../core/async.js";
import { proxiedFetch } from "../../core/http.js";
import { isRecord } from "../../core/is-record.js";
import { oauthEndpointError } from "../../core/oauth-error.js";
import type { DiscoveredModel } from "../base/models.js";
import { GROK_CLI_MODELS_URL } from "./constants.js";
import { stringField } from "./wire.js";

/** The CLI catalog `/v1/models` entry subset this plugin reads. */
interface GrokCliWireModel {
	id?: string;
	name?: string;
	description?: string;
	context_window?: number;
	context_windows?: number[];
	supports_reasoning_effort?: boolean;
	reasoning_effort?: string;
	reasoning_efforts?: {
		value?: string;
		label?: string;
		description?: string;
	}[];
}

/** Keep only the CLI catalog fields that arrived with their expected type; a non-object entry yields undefined. */
function parseCliWireModel(value: unknown): GrokCliWireModel | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	const efforts = Array.isArray(value.reasoning_efforts)
		? value.reasoning_efforts.filter(isRecord).map((level) => ({
				...stringField(level, "value"),
				...stringField(level, "label"),
				...stringField(level, "description"),
			}))
		: undefined;
	return {
		...stringField(value, "id"),
		...stringField(value, "name"),
		...stringField(value, "description"),
		...(typeof value.context_window === "number"
			? { context_window: value.context_window }
			: {}),
		...(Array.isArray(value.context_windows)
			? {
					context_windows: value.context_windows.filter(
						(option): option is number => typeof option === "number",
					),
				}
			: {}),
		...(typeof value.supports_reasoning_effort === "boolean"
			? { supports_reasoning_effort: value.supports_reasoning_effort }
			: {}),
		...stringField(value, "reasoning_effort"),
		...(efforts === undefined ? {} : { reasoning_efforts: efforts }),
	};
}

/**
 * CLI カタログが検出モデルへ渡すメタデータ
 */
export type GrokCliModelMeta = Partial<
	Pick<
		DiscoveredModel,
		| "name"
		| "description"
		| "contextWindow"
		| "contextWindowOptions"
		| "reasoning"
	>
>;

/**
 * Strength rank of the well-known effort ids, weakest first. The harness
 * treats `LlmModelReasoningInfo.efforts` as weakest-to-strongest (the order
 * the claude/codex catalogs already use), so effort pickers that place
 * levels by array position need it; the CLI catalog lists levels
 * strongest-first. A Map (not an object literal) so an unknown id can never
 * hit an `Object.prototype` key such as `constructor`.
 */
const EFFORT_STRENGTH: ReadonlyMap<string, number> = new Map([
	["off", 0],
	["minimal", 1],
	["low", 2],
	["medium", 3],
	["high", 4],
	["xhigh", 5],
	["max", 6],
]);

/** Rank of one effort id; unknown ids sort after every known tier. */
function effortStrength(id: string): number {
	return EFFORT_STRENGTH.get(id) ?? Number.MAX_SAFE_INTEGER;
}

/** Map one CLI catalog entry's reasoning fields, or undefined when unsupported. */
function grokCliReasoning(
	entry: GrokCliWireModel,
): NonNullable<DiscoveredModel["reasoning"]> | undefined {
	if (entry.supports_reasoning_effort !== true) {
		return undefined;
	}
	const efforts = (entry.reasoning_efforts ?? [])
		.filter(
			(level) => typeof level.value === "string" && level.value.length > 0,
		)
		.map((level) => ({
			id: ReasoningEffortId(level.value as string),
			name:
				typeof level.label === "string" && level.label.length > 0
					? level.label
					: (level.value as string),
			...(typeof level.description === "string" && level.description.length > 0
				? { description: level.description }
				: {}),
		}))
		// Weakest first; Array#sort is stable, so unknown ids keep catalog order.
		.sort((left, right) => effortStrength(left.id) - effortStrength(right.id));
	if (efforts.length === 0) {
		return undefined;
	}
	// The per-entry `default` flags are unreliable (the live catalog marks
	// several levels default at once), so the top-level `reasoning_effort`
	// field is the trusted default.
	const defaultEffort =
		typeof entry.reasoning_effort === "string" &&
		efforts.some(
			(effort) =>
				effort.id === ReasoningEffortId(entry.reasoning_effort as string),
		)
			? ReasoningEffortId(entry.reasoning_effort)
			: undefined;
	return { efforts, ...(defaultEffort === undefined ? {} : { defaultEffort }) };
}

/** Selectable context-window tiers from one CLI catalog entry, ascending; [] when it offers no choice. */
function grokCliContextWindows(entry: GrokCliWireModel): number[] {
	if (!Array.isArray(entry.context_windows)) {
		return [];
	}
	const valid = entry.context_windows.filter(
		(option) => Number.isSafeInteger(option) && option > 0,
	);
	if (valid.length === 0) {
		return [];
	}
	if (
		typeof entry.context_window === "number" &&
		Number.isSafeInteger(entry.context_window) &&
		entry.context_window > 0
	) {
		valid.push(entry.context_window);
	}
	const options = [...new Set(valid)].sort((left, right) => left - right);
	// One tier is not a choice: the scalar context_window already covers it.
	return options.length > 1 ? options : [];
}

/**
 * CLI カタログの 1 件から検出モデルへ渡すメタデータを作る
 *
 * @param entry - CLI カタログの 1 件
 * @returns 検出モデルへ渡すメタデータ
 */
function grokCliModelMeta(entry: GrokCliWireModel): GrokCliModelMeta {
	const reasoning = grokCliReasoning(entry);
	const windowOptions = grokCliContextWindows(entry);
	return {
		...(typeof entry.name === "string" && entry.name.length > 0
			? { name: entry.name }
			: {}),
		...(typeof entry.description === "string" && entry.description.length > 0
			? { description: entry.description }
			: {}),
		...(typeof entry.context_window === "number" && entry.context_window > 0
			? { contextWindow: entry.context_window }
			: {}),
		...(windowOptions.length === 0
			? {}
			: { contextWindowOptions: windowOptions }),
		...(reasoning === undefined ? {} : { reasoning }),
	};
}

/**
 * Fetch the CLI catalog and index its per-model metadata by model id.
 *
 * @param session - the stored session (used as-is; never refreshed here).
 * @param fetchFn - fetch implementation (injectable for tests).
 * @param signal - caller cancellation (pool-assembly timeout).
 * @returns model id → contributed metadata.
 */
export async function fetchGrokCliCatalog(
	session: GrokSession,
	fetchFn: FetchFn = proxiedFetch,
	signal?: AbortSignal,
): Promise<Map<string, GrokCliModelMeta>> {
	const response = await fetchFn(GROK_CLI_MODELS_URL, {
		headers: {
			authorization: `Bearer ${session.accessToken}`,
			// The proxy only honors bearer tokens presented as the Grok CLI.
			"x-xai-token-auth": "xai-grok-cli",
			accept: "application/json",
			...attributionHeaders(),
		},
		...(signal === undefined ? {} : { signal }),
	});
	if (!response.ok) {
		throw await oauthEndpointError(response, "grok CLI catalog");
	}
	const payload: unknown = await response.json();
	if (!isRecord(payload) || !Array.isArray(payload.data)) {
		throw new Error("grok CLI catalog returned no data array");
	}
	const catalog = new Map<string, GrokCliModelMeta>();
	for (const raw of payload.data) {
		const entry = parseCliWireModel(raw);
		if (
			entry === undefined ||
			typeof entry.id !== "string" ||
			entry.id.length === 0
		) {
			continue;
		}
		catalog.set(entry.id, grokCliModelMeta(entry));
	}
	return catalog;
}
