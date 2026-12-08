import assert from "node:assert/strict";
import { test } from "node:test";
import { fastCommandDescription } from "../../src/client/lib/fast-command.js";

void test("/fast description is a callable locale resolver", () => {
	let locale = "commandFast";
	const description = fastCommandDescription(() => locale);
	assert.equal(description(), "commandFast");
	locale = "切换速度档";
	assert.equal(description(), "切换速度档");
});
