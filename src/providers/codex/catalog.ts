import { attributionHeaders, ReasoningEffortId } from "@deepseek-ai/dsh-llm";
import type { CodexSession } from "../../auth/session-types.js";
import type { FetchFn } from "../../core/async.js";
import { proxiedFetch } from "../../core/http.js";
import { isRecord } from "../../core/is-record.js";
import { oauthEndpointError } from "../../core/oauth-error.js";
import type { DiscoveredModel } from "../base/models.js";
import { effortDisplayName } from "../base/models.js";
import {
	CODEX_CLIENT_VERSION,
	CODEX_FAST_SERVICE_TIER,
	CODEX_MODELS_URL,
} from "./constants.js";

const CODEX_FAST_SPEED_TIER = "fast";

/**
 * Validate an explicit catalog compatibility version before using it on the wire.
 *
 * @param value - 検証するバージョン文字列
 * @returns 検証済みのバージョン文字列
 */
export function codexClientVersion(value = CODEX_CLIENT_VERSION): string {
	if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/.test(value)) {
		throw new Error("codexClientVersion must be a version such as 0.153.4");
	}
	return value;
}

/** The codex `/models` entry shape this plugin reads (subset of codex-rs `ModelInfo`). */
interface CodexWireModel {
	slug?: string;
	display_name?: string;
	description?: string | null;
	context_window?: number | null;
	max_context_window?: number | null;
	supported_reasoning_levels?: { effort?: string; description?: string }[];
	default_reasoning_level?: string | null;
	service_tiers?: { id?: string; name?: string; description?: string }[];
	additional_speed_tiers?: string[];
	visibility?: string;
	priority?: number;
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
	return typeof value === "number" ? value : undefined;
}

function optionalNullableString(value: unknown): string | null | undefined {
	return typeof value === "string" || value === null ? value : undefined;
}

function optionalNullableNumber(value: unknown): number | null | undefined {
	return typeof value === "number" || value === null ? value : undefined;
}

/**
 * Keep the reasoning levels whose fields arrived with their expected type.
 *
 * @param value - the wire `supported_reasoning_levels` field
 * @returns the cleaned levels, or undefined when the field is not an array
 */
function parseReasoningLevels(
	value: unknown,
): CodexWireModel["supported_reasoning_levels"] {
	if (!Array.isArray(value)) {
		return undefined;
	}
	return value.filter(isRecord).map((level) => {
		const effort = optionalString(level.effort);
		const description = optionalString(level.description);
		return {
			...(effort === undefined ? {} : { effort }),
			...(description === undefined ? {} : { description }),
		};
	});
}

/**
 * Keep the service tiers whose id arrived as a string.
 *
 * @param value - the wire `service_tiers` field
 * @returns the cleaned tiers, or undefined when the field is not an array
 */
function parseServiceTiers(value: unknown): CodexWireModel["service_tiers"] {
	if (!Array.isArray(value)) {
		return undefined;
	}
	return value.filter(isRecord).map((tier) => {
		const id = optionalString(tier.id);
		return id === undefined ? {} : { id };
	});
}

/** Keep only the catalog fields that arrived with their expected type; a non-object entry yields undefined. */
function parseWireModel(value: unknown): CodexWireModel | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	const slug = optionalString(value.slug);
	const displayName = optionalString(value.display_name);
	const visibility = optionalString(value.visibility);
	const priority = optionalNumber(value.priority);
	const levels = parseReasoningLevels(value.supported_reasoning_levels);
	const tiers = parseServiceTiers(value.service_tiers);
	const speedTiers = Array.isArray(value.additional_speed_tiers)
		? value.additional_speed_tiers.filter(
				(tier): tier is string => typeof tier === "string",
			)
		: undefined;
	const description = optionalNullableString(value.description);
	const contextWindow = optionalNullableNumber(value.context_window);
	const maxContextWindow = optionalNullableNumber(value.max_context_window);
	const defaultLevel = optionalNullableString(value.default_reasoning_level);
	return {
		...(slug === undefined ? {} : { slug }),
		...(displayName === undefined ? {} : { display_name: displayName }),
		...(description === undefined ? {} : { description }),
		...(contextWindow === undefined ? {} : { context_window: contextWindow }),
		...(maxContextWindow === undefined
			? {}
			: { max_context_window: maxContextWindow }),
		...(levels === undefined ? {} : { supported_reasoning_levels: levels }),
		...(defaultLevel === undefined
			? {}
			: { default_reasoning_level: defaultLevel }),
		...(tiers === undefined ? {} : { service_tiers: tiers }),
		...(speedTiers === undefined ? {} : { additional_speed_tiers: speedTiers }),
		...(visibility === undefined ? {} : { visibility }),
		...(priority === undefined ? {} : { priority }),
	};
}

/**
 * Whether a catalog entry advertises the fast tier. Mirrors codex-rs
 * `ModelPreset::supports_fast_mode`: a `service_tiers` id matching the fast
 * wire value, or the legacy `additional_speed_tiers` "fast" entry.
 */
function supportsFastTier(entry: CodexWireModel): boolean {
	return (
		(entry.service_tiers ?? []).some(
			(tier) => tier.id === CODEX_FAST_SERVICE_TIER,
		) || (entry.additional_speed_tiers ?? []).includes(CODEX_FAST_SPEED_TIER)
	);
}

/**
 * Reasoning efforts of a catalog entry that are valid on the wire. "ultra" is
 * a Codex-client mode (max reasoning + automatic sub-agent delegation), not a
 * wire value: the Responses API rejects it with HTTP 400.
 *
 * @param entry - the parsed catalog entry
 * @returns the selectable efforts
 */
function discoveredEfforts(entry: CodexWireModel) {
	return (entry.supported_reasoning_levels ?? [])
		.filter(
			(level) =>
				typeof level.effort === "string" &&
				level.effort.length > 0 &&
				level.effort !== "ultra",
		)
		.map((level) => ({
			id: ReasoningEffortId(level.effort as string),
			name: effortDisplayName(level.effort as string),
			...(level.description === undefined
				? {}
				: { description: level.description }),
		}));
}

/**
 * The context-window fields of a discovered model.
 *
 * @param entry - the parsed catalog entry
 * @returns the positive context windows that arrived
 */
function discoveredContext(
	entry: CodexWireModel,
): Pick<DiscoveredModel, "contextWindow" | "maxContextWindow"> {
	return {
		...(typeof entry.context_window === "number" && entry.context_window > 0
			? { contextWindow: entry.context_window }
			: {}),
		...(typeof entry.max_context_window === "number" &&
		Number.isSafeInteger(entry.max_context_window) &&
		entry.max_context_window > 0
			? { maxContextWindow: entry.max_context_window }
			: {}),
	};
}

/**
 * Convert one catalog entry to a discovered model.
 *
 * @param entry - the parsed catalog entry
 * @returns the model, or undefined when the entry has no slug or is hidden
 */
function toDiscoveredModel(entry: CodexWireModel): DiscoveredModel | undefined {
	if (typeof entry.slug !== "string" || entry.slug.length === 0) {
		return undefined;
	}
	// codex-rs ModelVisibility: only "list" is picker-visible; hide/none are
	// dropped, and an absent or unknown value is included (in doubt, include).
	if (entry.visibility === "hide" || entry.visibility === "none") {
		return undefined;
	}
	const efforts = discoveredEfforts(entry);
	const defaultLevel = entry.default_reasoning_level;
	const defaultEffort =
		typeof defaultLevel === "string" &&
		defaultLevel.length > 0 &&
		efforts.some((effort) => effort.id === ReasoningEffortId(defaultLevel))
			? ReasoningEffortId(defaultLevel)
			: undefined;
	return {
		id: entry.slug,
		name:
			typeof entry.display_name === "string" && entry.display_name.length > 0
				? entry.display_name
				: entry.slug,
		...(typeof entry.description === "string" && entry.description.length > 0
			? { description: entry.description }
			: {}),
		...discoveredContext(entry),
		...(typeof entry.priority === "number" ? { priority: entry.priority } : {}),
		...(efforts.length > 0
			? {
					reasoning: {
						efforts,
						...(defaultEffort === undefined ? {} : { defaultEffort }),
					},
				}
			: {}),
		...(supportsFastTier(entry) ? { fastTier: true } : {}),
	};
}

/**
 * Fetch the live codex model catalog with the session's auth headers.
 *
 * @param session - the stored session (used as-is; never refreshed here).
 * @param fetchFn - fetch implementation (injectable for tests).
 * @param signal - caller cancellation (pool-assembly timeout).
 * @param clientVersion - catalog compatibility version, not the plugin version.
 * @returns discovered models: hidden entries dropped, sorted by priority.
 */
export async function fetchCodexModels(
	session: CodexSession,
	fetchFn: FetchFn = proxiedFetch,
	signal?: AbortSignal,
	clientVersion = CODEX_CLIENT_VERSION,
): Promise<DiscoveredModel[]> {
	const version = codexClientVersion(clientVersion);
	const url = `${CODEX_MODELS_URL}?client_version=${encodeURIComponent(version)}`;
	const response = await fetchFn(url, {
		headers: {
			authorization: `Bearer ${session.accessToken}`,
			"chatgpt-account-id": session.accountId,
			originator: "codex_cli_rs",
			accept: "application/json",
			...attributionHeaders(),
		},
		...(signal === undefined ? {} : { signal }),
	});
	if (!response.ok) {
		throw await oauthEndpointError(response, "codex models");
	}
	const payload: unknown = await response.json();
	if (!isRecord(payload) || !Array.isArray(payload.models)) {
		throw new Error("codex models endpoint returned no models array");
	}
	const discovered: DiscoveredModel[] = [];
	for (const raw of payload.models) {
		const entry = parseWireModel(raw);
		const model = entry === undefined ? undefined : toDiscoveredModel(entry);
		if (model !== undefined) {
			discovered.push(model);
		}
	}
	discovered.sort(
		(a, b) =>
			(a.priority ?? Number.MAX_SAFE_INTEGER) -
			(b.priority ?? Number.MAX_SAFE_INTEGER),
	);
	// An empty catalog from a 200 response means the backend gated us out (e.g.
	// client_version too old): surface it as a discovery failure so the adapter
	// falls back to the static catalog instead of vanishing from the picker.
	if (discovered.length === 0) {
		throw new Error(
			`codex models endpoint returned an empty catalog (client_version ${version})`,
		);
	}
	return discovered;
}
