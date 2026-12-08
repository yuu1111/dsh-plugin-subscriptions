import type { ToolSchema } from "@deepseek-ai/dsh-llm";

/**
 * Order two names by code unit.
 *
 * @param left - first name.
 * @param right - second name.
 * @returns a negative, zero or positive number for sorting.
 */
function compareNames(left: string, right: string): number {
	if (left < right) {
		return -1;
	}
	return left > right ? 1 : 0;
}

/**
 * Map harness tool schemas to Anthropic tools, in name order.
 *
 * `tools` renders at position 0 of the cached prefix, so any reordering
 * invalidates every cache entry behind it — `system` and the whole
 * conversation included. Registration order belongs to the caller and plugin
 * load order can differ between processes, so the wire order is fixed here
 * instead. Anthropic selects a tool by name; the array order carries nothing.
 *
 * @param tools - tool schemas from the request.
 * @returns Anthropic `tools` array entries, ordered by tool name.
 */
export function toAnthropicTools(
	tools: readonly ToolSchema[],
): Record<string, unknown>[] {
	return [...tools]
		.sort((left, right) => compareNames(left.name, right.name))
		.map((tool) => ({
			name: tool.name,
			description: tool.description,
			input_schema: tool.parameters,
		}));
}

/**
 * Name of the server-side tool search tool this adapter adds (regex variant).
 */
export const TOOL_SEARCH_TOOL_NAME = "tool_search_tool_regex";

/**
 * Version tag of the regex tool search tool, as documented for the Messages API.
 */
export const TOOL_SEARCH_TOOL_TYPE = "tool_search_tool_regex_20251119";

/**
 * Whether a tool name matches one `claudeDeferTools` pattern. A pattern is a
 * literal name, or a literal prefix followed by a single trailing `*`
 * (`mcp__*`); a bare `*` matches everything. Nothing else is a wildcard, so
 * a pattern can never be a regular expression a model or a config typo could
 * turn into something unexpected.
 *
 * @param name - tool name.
 * @param pattern - one configured pattern.
 * @returns true when the pattern covers the name.
 */
export function matchesDeferPattern(name: string, pattern: string): boolean {
	if (pattern.length === 0) {
		return false;
	}
	if (pattern.endsWith("*")) {
		return name.startsWith(pattern.slice(0, -1));
	}
	return name === pattern;
}

/**
 * Options for {@link toAnthropicToolsDeferred}.
 */
export interface DeferredToolsOptions {
	// Name patterns whose tools are sent with `defer_loading: true`.
	deferPatterns: readonly string[];
}

/**
 * Like {@link toAnthropicTools}, with deferred loading and the tool search
 * tool added. A tool is deferred when DSH marked it (`deferLoading`) or when
 * its name matches one of `deferPatterns`.
 *
 * The API rejects a request in which every tool is deferred, but the search
 * tool is itself a loaded tool, so deferring every other tool is valid
 * (verified against the endpoint). It is added only when something is
 * actually deferred; otherwise the output equals {@link toAnthropicTools}.
 * The API also rejects `cache_control` on a deferred tool: this function never
 * adds one, and the request body places its cache mark on `system`. The wire
 * order stays name-sorted for the existing cache-prefix reason, with the
 * search tool first so that the deferred set never moves a loaded tool.
 *
 * @param tools - tool schemas from the request.
 * @param options - defer rule.
 * @returns Anthropic `tools` array entries.
 */
export function toAnthropicToolsDeferred(
	tools: readonly ToolSchema[],
	options: DeferredToolsOptions,
): Record<string, unknown>[] {
	const isDeferred = (tool: ToolSchema): boolean =>
		tool.deferLoading === true ||
		options.deferPatterns.some((pattern) =>
			matchesDeferPattern(tool.name, pattern),
		);
	const deferred = tools.filter(isDeferred);
	if (deferred.length === 0) {
		return toAnthropicTools(tools);
	}
	const deferredNames = new Set(deferred.map((tool) => tool.name));
	return [
		{ type: TOOL_SEARCH_TOOL_TYPE, name: TOOL_SEARCH_TOOL_NAME },
		...toAnthropicTools(tools).map((entry) =>
			deferredNames.has(entry.name as string)
				? { ...entry, defer_loading: true }
				: entry,
		),
	];
}
