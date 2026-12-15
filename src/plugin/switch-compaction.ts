import { AsyncLocalStorage } from "node:async_hooks";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-agent";

type Route = { provider: string; model: string };
type Switch = {
	signal: AbortSignal;
	sessionId: string;
	previous: Route;
	target?: Route;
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
		"agent/request",
		({ agent, signal }, next) => {
			const previous = agent.session.requestHeader()?.config;
			if (!previous) {
				return next();
			}
			return active.run(
				{ previous, signal, sessionId: agent.session.id },
				next,
			);
		},
		{ prepend: true },
	);
	ctx.on("agent/request", async (_, next) => {
		const target = await next();
		const state = active.getStore();
		if (
			state &&
			!same(target, state.previous) &&
			providers.includes(target.provider) &&
			target.model
		) {
			state.target = target;
		}
		return target;
	});
	ctx.on(
		"llm/stream",
		(options, next) => {
			const state = active.getStore();
			if (
				state?.target &&
				options.purpose === "compaction" &&
				options.sessionId === state.sessionId &&
				options.signal === state.signal &&
				!state.signal.aborted &&
				same(options, state.previous) &&
				usesDefault(ctx, state.previous)
			) {
				options.provider = state.target.provider;
				options.model = state.target.model;
			}
			return next();
		},
		{ prepend: true },
	);
}
