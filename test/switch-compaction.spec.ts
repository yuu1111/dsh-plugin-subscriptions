import assert from "node:assert/strict";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { LlmError } from "@deepseek-ai/dsh-llm";
import { registerSwitchCompaction } from "../src/plugin/switch-compaction.js";

const previous = { provider: "claude", model: "sonnet" };
const target = { provider: "codex", model: "~account:example:gpt" };

function setup(summarizationProvider = "", failure?: LlmError) {
	const ctx = new Context();
	const agentCtx = ctx.isolate("compaction");
	agentCtx.provide("compaction");
	agentCtx.set("compaction", {
		config: { summarizationProvider, modelPolicies: [] },
	} as never);
	const signal = new AbortController().signal;
	const session = {
		id: "one",
		requestHeader: () => ({
			config: { ...previous, model: "~account:old:sonnet" },
		}),
	};
	const agent = { session, ctx: agentCtx };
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
		"agent/pre-step",
		async (_, next) => {
			await Promise.resolve();
			routes.push(
				stream(),
				stream("title"),
				stream("compaction", "two"),
				stream(),
			);
			if (failure) {
				throw failure;
			}
			return next();
		},
		{ prepend: true },
	);
	registerSwitchCompaction(ctx, ["claude", "codex"]);
	return {
		routes,
		stream,
		preStep: () =>
			ctx.waterfall(
				agent as never,
				"agent/pre-step",
				{ agent, signal, modelSelection: target } as never,
				async () => undefined as never,
			),
	};
}

test("only switch summaries and their retries use the selected account", async () => {
	const { routes, preStep, stream } = setup();
	await preStep();
	assert.deepEqual(routes, [target, previous, previous, target]);
	assert.deepEqual(stream(), previous);
});

test("a summary target pinned to the previous provider is respected", async () => {
	const { routes, preStep } = setup("claude");
	await preStep();
	assert.deepEqual(routes[0], previous);
});

test("switch failure exposes the route in the serialized error", async () => {
	const failure = new LlmError(
		"context compaction failed: test",
		"MODEL_SWITCH_COMPACTION_FAILED",
	);
	const { preStep } = setup("", failure);
	await assert.rejects(preStep, (error: unknown) => {
		assert.ok(error instanceof LlmError);
		assert.equal(error.failure.code, failure.failure.code);
		assert.equal(
			error.failure.message,
			"[switch-compact: routed-to-codex] context compaction failed: test",
		);
		return true;
	});
});
