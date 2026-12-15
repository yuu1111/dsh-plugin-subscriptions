import assert from "node:assert/strict";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { registerSwitchCompaction } from "../src/plugin/switch-compaction.js";

const previous = { provider: "claude", model: "sonnet" };
const target = { provider: "codex", model: "~account:example:gpt" };

function setup(summarizationProvider = "") {
	const ctx = new Context();
	ctx.provide("compaction");
	ctx.set("compaction", {
		config: { summarizationProvider, modelPolicies: [] },
	} as never);
	const signal = new AbortController().signal;
	const session = { id: "one", requestHeader: () => ({ config: previous }) };
	const agent = { session };
	function stream(purpose = "compaction", sessionId = session.id) {
		const options = { ...previous, signal, sessionId, purpose };
		ctx.waterfall({} as never, "llm/stream", options as never, () =>
			(async function* () {
				yield* [];
			})(),
		);
		return { provider: options.provider, model: options.model };
	}
	const routes: (typeof previous)[] = [];
	ctx.on(
		"agent/request",
		async (_, next) => {
			const config = await next();
			routes.push(
				stream(),
				stream("title"),
				stream("compaction", "two"),
				stream(),
			);
			return config;
		},
		{ prepend: true },
	);
	registerSwitchCompaction(ctx, ["claude", "codex"]);
	return {
		routes,
		stream,
		request: () =>
			ctx.waterfall(
				agent as never,
				"agent/request",
				{ agent, signal } as never,
				async () => target as never,
			),
	};
}

test("only switch summaries and their retries use the selected account", async () => {
	const { routes, request, stream } = setup();
	await request();
	assert.deepEqual(routes, [target, previous, previous, target]);
	assert.deepEqual(stream(), previous);
});

test("a summary target pinned to the previous provider is respected", async () => {
	const { routes, request } = setup("claude");
	await request();
	assert.deepEqual(routes[0], previous);
});
