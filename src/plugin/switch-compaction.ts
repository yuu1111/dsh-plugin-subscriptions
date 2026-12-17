import { AsyncLocalStorage } from "node:async_hooks";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-agent";
import { LlmError } from "@deepseek-ai/dsh-llm";

type Route = { provider: string; model: string };
type Switch = {
	decision: string;
	signal: AbortSignal;
	sessionId: string;
	agentCtx: Context;
	target: Route;
};
function same(a: Route, b: Route) {
	return a.provider === b.provider && a.model === b.model;
}
function usesDefault(ctx: Context, previous: Route) {
	const engine = ctx.get("compaction" as keyof Context & string) as
		| {
				config?: {
					summarizationProvider: string;
					modelPolicies: (Route & { summarizationProvider?: string })[];
				};
		  }
		| undefined;
	const config = engine?.config;
	const policy = config?.modelPolicies?.find((item) => same(item, previous));
	return (
		(policy?.summarizationProvider ?? config?.summarizationProvider) === ""
	);
}
export function registerSwitchCompaction(
	ctx: Context,
	providers: readonly string[],
) {
	const active = new AsyncLocalStorage<Switch>();
	ctx.on(
		"agent/pre-step",
		async ({ agent, signal, modelSelection: target }, next) => {
			const previous = agent.session.requestHeader()?.config;
			if (
				!previous ||
				!target.model ||
				!providers.includes(target.provider) ||
				same(previous, target)
			) {
				return next();
			}
			const state: Switch = {
				agentCtx: agent.ctx,
				target,
				signal,
				sessionId: agent.session.id,
				decision: "no-stream",
			};
			try {
				return await active.run(state, next);
			} catch (error) {
				if (
					!signal.aborted &&
					error instanceof LlmError &&
					error.failure.code === "MODEL_SWITCH_COMPACTION_FAILED"
				) {
					const tag = `[switch-compact: ${state.decision}]`;
					ctx.logger?.warn(tag);
					throw LlmError.fromFailure(
						{ ...error.failure, message: `${tag} ${error.failure.message}` },
						{ cause: error },
					);
				}
				throw error;
			}
		},
		{ prepend: true },
	);
	ctx.on(
		"llm/stream",
		(options, next) => {
			const state = active.getStore();
			if (
				!state ||
				options.purpose !== "compaction" ||
				options.sessionId !== state.sessionId ||
				state.signal.aborted
			) {
				return next();
			}
			if (options.signal !== state.signal) {
				state.decision = "different-signal";
			} else if (!usesDefault(state.agentCtx, options)) {
				state.decision = "summary-policy";
			} else {
				state.decision = `routed-to-${state.target.provider}`;
				options.provider = state.target.provider;
				options.model = state.target.model;
			}
			return next();
		},
		{ prepend: true },
	);
}
