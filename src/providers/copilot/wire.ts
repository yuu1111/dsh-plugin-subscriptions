import type { GenerateOptions } from "@deepseek-ai/dsh-llm";
import type { DiscoveredModel } from "../base/models.js";

/**
 * Which upstream protocol one Copilot model speaks.
 */
export type CopilotWire = "chat-completions" | "responses";

/**
 * The wire protocol for one model: the discovered catalog entry's recorded
 * choice, defaulting to chat completions for unknown models (static-catalog
 * and no-discovery configurations, and models listing both endpoints).
 *
 * @param entry - the discovered catalog entry, when known.
 * @returns the protocol the request for this model must speak.
 */
export function copilotWireFor(
	entry: DiscoveredModel | undefined,
): CopilotWire {
	return entry?.copilotWire === "responses" ? "responses" : "chat-completions";
}

/**
 * The upstream protocol for ONE REQUEST: the model's default wire, except
 * that a dual-protocol model defaulting to chat completions must reroute to
 * Responses when the request combines function tools with a reasoning effort
 * — Copilot rejects exactly that combination on /chat/completions with
 * HTTP 400 invalid_request_body ("Function tools with reasoning_effort are
 * not supported … use /v1/responses or set reasoning_effort to 'none'",
 * observed on gpt-5.4) while /responses serves it. Effort 'none' stays on
 * the chat wire (the API allows the combination there), and models not
 * listing /responses never reroute.
 *
 * @param entry - the discovered catalog entry, when known.
 * @param options - the harness generate options (tools + effort only).
 * @returns the protocol the request for this model must speak.
 */
export function copilotRequestWire(
	entry: DiscoveredModel | undefined,
	options: Pick<GenerateOptions, "tools" | "reasoningEffort">,
): CopilotWire {
	const wire = copilotWireFor(entry);
	if (wire !== "chat-completions") {
		return wire;
	}
	if (entry?.copilotResponses !== true) {
		return wire;
	}
	if (options.tools === undefined || options.tools.length === 0) {
		return wire;
	}
	if (
		options.reasoningEffort === undefined ||
		options.reasoningEffort === "none"
	) {
		return wire;
	}
	return "responses";
}
