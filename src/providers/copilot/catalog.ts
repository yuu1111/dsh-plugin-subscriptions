import { ReasoningEffortId } from "@deepseek-ai/dsh-llm";
import type { CopilotSession } from "../../auth/session-types.js";
import type { FetchFn } from "../../core/async.js";
import { proxiedFetch } from "../../core/http.js";
import { isRecord } from "../../core/is-record.js";
import { oauthEndpointError } from "../../core/oauth-error.js";
import type { DiscoveredModel } from "../base/models.js";
import { COPILOT_MODELS_URL } from "./constants.js";
import { copilotHeaders } from "./headers.js";
import { latestVsCodeVersion } from "./vscode-version.js";
import type { CopilotWire } from "./wire.js";

/** The /models catalog entry subset this plugin reads. */
interface CopilotWireModel {
	id?: string | undefined;
	name?: string | undefined;
	model_picker_enabled?: boolean | undefined;
	policy?: { state?: string | undefined };
	supported_endpoints?: unknown[] | undefined;
	capabilities?: {
		supports?: {
			vision?: boolean | undefined;
			// Supported reasoning efforts, present only on models that reason.
			reasoning_effort?: unknown[] | null | undefined;
		};
		limits?: {
			max_context_window_tokens?: number | undefined;
			max_output_tokens?: number | undefined;
		};
	};
}

function stringField(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function numberField(value: unknown): number | undefined {
	return typeof value === "number" ? value : undefined;
}

function parseWireModel(value: unknown): CopilotWireModel | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	const policy = isRecord(value.policy) ? value.policy : undefined;
	const capabilities = isRecord(value.capabilities)
		? value.capabilities
		: undefined;
	const supports = isRecord(capabilities?.supports)
		? capabilities.supports
		: undefined;
	const limits = isRecord(capabilities?.limits)
		? capabilities.limits
		: undefined;
	const reasoningEffort = supports?.reasoning_effort;
	return {
		id: stringField(value.id),
		name: stringField(value.name),
		model_picker_enabled:
			typeof value.model_picker_enabled === "boolean"
				? value.model_picker_enabled
				: undefined,
		policy: { state: stringField(policy?.state) },
		supported_endpoints: Array.isArray(value.supported_endpoints)
			? value.supported_endpoints
			: undefined,
		capabilities: {
			supports: {
				vision:
					typeof supports?.vision === "boolean" ? supports.vision : undefined,
				reasoning_effort: Array.isArray(reasoningEffort)
					? reasoningEffort
					: undefined,
			},
			limits: {
				max_context_window_tokens: numberField(
					limits?.max_context_window_tokens,
				),
				max_output_tokens: numberField(limits?.max_output_tokens),
			},
		},
	};
}

/** Display name for one Copilot wire reasoning-effort value. */
function copilotEffortName(effort: string): string {
	return effort === "xhigh"
		? "Extra High"
		: effort.charAt(0).toUpperCase() + effort.slice(1);
}

/**
 * Map a catalog entry's `supports.reasoning_effort` array into selectable
 * efforts. The endpoint discloses no default effort, so none is claimed
 * (absence preserves the provider's own default). Duplicates and non-string
 * entries are dropped: the harness rejects duplicate effort ids outright.
 */
function copilotReasoning(
	entry: CopilotWireModel,
): { efforts: { id: ReasoningEffortId; name: string }[] } | undefined {
	const wire = entry.capabilities?.supports?.reasoning_effort;
	if (!Array.isArray(wire)) {
		return undefined;
	}
	const seen = new Set<string>();
	const efforts: { id: ReasoningEffortId; name: string }[] = [];
	for (const value of wire) {
		if (typeof value !== "string" || value.length === 0 || seen.has(value)) {
			continue;
		}
		seen.add(value);
		efforts.push({
			id: ReasoningEffortId(value),
			name: copilotEffortName(value),
		});
	}
	return efforts.length > 0 ? { efforts } : undefined;
}

/**
 * The protocol availability of a catalog entry.
 *
 * @param entry - the parsed catalog entry
 * @returns the wire to speak and whether /responses is listed, or undefined
 *   when the entry speaks neither known protocol
 */
function copilotEntryWire(
	entry: CopilotWireModel,
): { wire?: CopilotWire; responsesSupported: boolean } | undefined {
	if (!Array.isArray(entry.supported_endpoints)) {
		return { responsesSupported: false };
	}
	const responsesSupported = entry.supported_endpoints.includes("/responses");
	if (entry.supported_endpoints.includes("/chat/completions")) {
		return { wire: "chat-completions", responsesSupported };
	}
	return responsesSupported
		? { wire: "responses", responsesSupported }
		: undefined;
}

/**
 * Convert one catalog entry to a discovered model.
 *
 * @param entry - the parsed catalog entry
 * @param id - the entry's validated model id
 * @returns the model, or undefined when it is hidden, disabled or speaks no known protocol
 */
function toDiscoveredCopilotModel(
	entry: CopilotWireModel,
	id: string,
): DiscoveredModel | undefined {
	if (
		entry.model_picker_enabled !== true ||
		entry.policy?.state === "disabled"
	) {
		return undefined;
	}
	const endpoints = copilotEntryWire(entry);
	if (endpoints === undefined) {
		return undefined;
	}
	const { wire, responsesSupported } = endpoints;
	const reasoning = copilotReasoning(entry);
	const maxOutputTokens = entry.capabilities?.limits?.max_output_tokens;
	return {
		id,
		name:
			typeof entry.name === "string" && entry.name.length > 0 ? entry.name : id,
		...(typeof entry.capabilities?.limits?.max_context_window_tokens ===
			"number" && entry.capabilities.limits.max_context_window_tokens > 0
			? { contextWindow: entry.capabilities.limits.max_context_window_tokens }
			: {}),
		...(typeof maxOutputTokens === "number" &&
		Number.isSafeInteger(maxOutputTokens) &&
		maxOutputTokens > 0
			? { maxOutputTokens }
			: {}),
		inputModalities:
			entry.capabilities?.supports?.vision === true
				? ["text", "image"]
				: ["text"],
		...(reasoning === undefined ? {} : { reasoning }),
		...(wire === undefined ? {} : { copilotWire: wire }),
		...(responsesSupported ? { copilotResponses: true } : {}),
	};
}

/**
 * Fetch the live Copilot model list. Models hidden from the picker or
 * disabled by policy are excluded, as are models able to speak neither
 * protocol this adapter knows: an entry listing `/chat/completions` speaks
 * the chat wire, one listing only `/responses` (the newer GPT families,
 * e.g. gpt-5.6) speaks the Responses wire, and the choice is recorded on the
 * discovered entry so requests pick the matching endpoint; an entry listing
 * BOTH endpoints additionally records `/responses` availability, which
 * {@link copilotRequestWire} uses to reroute tools+effort requests. Vision
 * support from the catalog becomes the model's input modalities, and a
 * non-empty `supports.reasoning_effort` array becomes the model's selectable
 * reasoning efforts (the endpoint discloses no default, so none is claimed).
 *
 * @param session - the stored session (used as-is; never refreshed here).
 * @param fetchFn - fetch implementation (injectable for tests).
 * @param signal - caller cancellation (pool-assembly timeout).
 * @returns discovered chat models in endpoint order.
 */
export async function fetchCopilotModels(
	session: CopilotSession,
	fetchFn: FetchFn = proxiedFetch,
	signal?: AbortSignal,
): Promise<DiscoveredModel[]> {
	const response = await fetchFn(COPILOT_MODELS_URL, {
		headers: {
			authorization: `Bearer ${session.accessToken}`,
			accept: "application/json",
			...copilotHeaders(false, await latestVsCodeVersion(fetchFn)),
		},
		...(signal === undefined ? {} : { signal }),
	});
	if (!response.ok) {
		throw await oauthEndpointError(response, "copilot models");
	}
	const payload: unknown = await response.json();
	if (!isRecord(payload) || !Array.isArray(payload.data)) {
		throw new Error("copilot models endpoint returned no data array");
	}
	const seen = new Set<string>();
	const discovered: DiscoveredModel[] = [];
	for (const raw of payload.data) {
		const entry = parseWireModel(raw);
		if (
			entry === undefined ||
			typeof entry.id !== "string" ||
			entry.id.length === 0 ||
			seen.has(entry.id)
		) {
			continue;
		}
		const model = toDiscoveredCopilotModel(entry, entry.id);
		if (model === undefined) {
			continue;
		}
		seen.add(entry.id);
		discovered.push(model);
	}
	// An empty catalog from a 200 response is treated as a discovery failure so
	// the adapter falls back to the static catalog instead of vanishing from
	// the picker.
	if (discovered.length === 0) {
		throw new Error("copilot models endpoint returned an empty catalog");
	}
	return discovered;
}
