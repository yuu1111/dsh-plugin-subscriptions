import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { ModelSpeeds } from "../../src/settings/model-speeds.js";
import { accountHome } from "../support/accounts.js";

void test("composer model speeds persist independently and concurrent writes retain all choices", async () => {
	const path = join(
		accountHome(),
		"plugins",
		"subscriptions",
		"model-speeds.json",
	);
	const store = new ModelSpeeds();
	assert.equal(store.get("unseen"), undefined);
	await Promise.all([
		store.set("first", "fast"),
		store.set("second", "standard"),
		store.set("__proto__", "fast"),
	]);
	const restored = new ModelSpeeds();
	assert.equal(restored.get("first"), "fast");
	assert.equal(restored.get("second"), "standard");
	assert.equal(restored.get("__proto__"), "fast");
	assert.deepEqual(
		JSON.parse(await readFile(path, "utf8")),
		JSON.parse('{"first":"fast","second":"standard","__proto__":"fast"}'),
	);
	await writeFile(path, '\uFEFF{"first":"fast"}');
	assert.equal(new ModelSpeeds().get("first"), "fast");
	await writeFile(path, '\uFEFF{"first":"invalid"}');
	assert.throws(() => new ModelSpeeds(), /Cannot read model speeds/);
});
