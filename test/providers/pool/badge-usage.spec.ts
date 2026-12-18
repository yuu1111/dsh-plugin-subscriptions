import assert from "node:assert/strict";
import { test } from "node:test";
import { PoolUsageTracker } from "../../../src/providers/pool/usage.js";

void test("badge requests share a 60 second account refresh floor without throttling Settings", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
	let fetches = 0;
	const cache = new PoolUsageTracker(() => async () => ({
		supported: true,
		plan: String(++fetches),
	}));
	const readBadge = (account: string) =>
		cache.displaySnapshotFor("codex", account, true, true);
	assert.equal((await cache.displaySnapshotFor("codex", "a", false)).plan, "1");
	assert.equal((await readBadge("a")).plan, "2");
	t.mock.timers.tick(59_999);
	assert.equal((await readBadge("a")).plan, "2");
	assert.equal((await readBadge("b")).plan, "3");
	assert.equal((await cache.displaySnapshotFor("codex", "a", true)).plan, "4");
	assert.equal((await readBadge("a")).plan, "4");
	t.mock.timers.tick(1);
	assert.equal((await readBadge("a")).plan, "5");
});
