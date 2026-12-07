/**
 * Single-build compatibility with both published dsh lines (issue #53).
 *
 * dsh 0.1.2-alpha renamed `CallId` to `ToolCallId` in `@deepseek-ai/dsh-llm`.
 * A named import of either symbol is an ESM link-time failure on the other
 * line (the module executes before any code runs, so the whole profile boot
 * dies). A namespace import never link-fails, and both constructors are pure
 * type brands (`id as Branded`), so one runtime lookup serves both lines.
 *
 * `RpcResult` also moved homes: rc.2 ships it from the removed
 * `@deepseek-ai/dsh-host-apiproxy/api`, the alpha as `ConnectionRpcResult`
 * from `@deepseek-ai/dsh-client-connection`. Both are the same structural
 * shape, so this local mirror avoids importing from either package.
 */

import type {
	ContentBlock,
	Message as HostMessage,
} from "@deepseek-ai/dsh-llm";
import * as llm from "@deepseek-ai/dsh-llm";

/**
 * Tool-result blocks used by older hosts and imported histories.
 */
export interface LegacyToolResultBlock {
	type: "tool-result";
	toolCallId: ToolCallId;
	content: readonly CompatibleContentBlock[];
	isError?: boolean;
}

/**
 * Accept both the current host vocabulary and legacy nested tool results.
 */
export type CompatibleContentBlock = ContentBlock | LegacyToolResultBlock;

/**
 * Adapter input also accepts one-shot requests without durable identity.
 */
export interface CompatibleMessage {
	id?: HostMessage["id"];
	role: HostMessage["role"] | "tool";
	content: readonly CompatibleContentBlock[];
	source?: HostMessage["source"];
	toolCallId?: string;
	tool_call_id?: string;
	isError?: boolean;
}

/**
 * The branded tool-call id of whichever dsh-llm line is installed.
 */
export type ToolCallId = Extract<ContentBlock, { type: "tool-call" }>["id"];

/**
 * Brand a string as a tool-call id: alpha's `ToolCallId`, rc.2's `CallId`.
 */
export const ToolCallId: (id: string) => ToolCallId = (() => {
	if ("ToolCallId" in llm && typeof llm.ToolCallId === "function") {
		return llm.ToolCallId;
	}
	if ("CallId" in llm && typeof llm.CallId === "function") {
		const legacy = llm.CallId;
		return (id: string): ToolCallId => legacy(id);
	}
	return () => {
		throw new Error(
			"@deepseek-ai/dsh-llm exports neither ToolCallId nor CallId",
		);
	};
})();

/**
 * Structural mirror of the RPC result both dsh lines use (rc.2's apiproxy
 * `RpcResult`, the alpha's connection `ConnectionRpcResult`).
 *
 * @typeParam T - 成功時の値の型
 */
export type RpcResult<T> =
	| { ok: true; value: T }
	| { ok: false; error: { code: string; message: string; details: object } };
