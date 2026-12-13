import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import { defined } from "../../src/core/defined.js";
import { registerWithAlias } from "../../src/tools/registration.js";

function definition(name: string): ToolDefinition {
	return {
		name,
		description: name,
		parameters: {},
		output: { schema: { type: "string" }, render: () => [] },
		execute: async () => "ok",
	};
}

function registry(occupied: string[]) {
	const names = new Set(occupied);
	return {
		names,
		register(tool: ToolDefinition) {
			if (names.has(tool.name)) {
				throw new Error(`${tool.name} already registered`);
			}
			names.add(tool.name);
			return () => names.delete(tool.name);
		},
	};
}

void test("registerWithAlias uses the canonical name when available", () => {
	const tools = registry([]);
	const result = registerWithAlias(tools, definition("x_search"));
	assert.equal(result?.name, "x_search");
	assert.deepEqual([...tools.names], ["x_search"]);
});

void test("registerWithAlias falls back to the plugin namespace on collision", () => {
	const tools = registry(["x_search"]);
	const result = registerWithAlias(tools, definition("x_search"));
	assert.equal(result?.name, "dsh_subscriptions_x_search");
	assert.deepEqual([...tools.names].sort(), [
		"dsh_subscriptions_x_search",
		"x_search",
	]);
});

void test("registerWithAlias skips and warns when canonical and alias collide", (t) => {
	const tools = registry(["x_search", "dsh_subscriptions_x_search"]);
	const warnings: string[] = [];
	t.mock.method(console, "warn", (message: string) => {
		warnings.push(message);
	});
	const result = registerWithAlias(tools, definition("x_search"));
	assert.equal(result, undefined);
	assert.equal(warnings.length, 1);
	assert.match(
		defined(warnings[0], "warnings[0] is missing"),
		/tool "x_search" and alias "dsh_subscriptions_x_search" are already registered; skipping/,
	);
	assert.deepEqual([...tools.names].sort(), [
		"dsh_subscriptions_x_search",
		"x_search",
	]);
});
