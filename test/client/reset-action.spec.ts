import assert from "node:assert/strict";
import test from "node:test";
import { resetActionBlock } from "../../src/client/lib/section/reset-action.js";

function usage(percent: number, id: string | undefined = "credit") {
	return {
		plan: "plus",
		windows: [
			{ kind: "weekly" as const, usedPercent: percent, resetsAt: 2000 },
		],
		resetCredits: [{ ...(id ? { id } : {}), expiresAt: 3000 }],
	};
}
void test("reset action allows 80% and 92%, explains disabled lower usage", (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1000 });
	assert.equal(resetActionBlock(usage(54)), "resetUseGuard");
	assert.equal(resetActionBlock(usage(79.99)), "resetUseGuard");
	assert.equal(resetActionBlock(usage(80)), undefined);
	assert.equal(resetActionBlock(usage(92)), undefined);
});
void test("old server without credit IDs has a distinct restart hint at 92%", (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1000 });
	assert.equal(resetActionBlock(usage(92, "")), "resetUseRestart");
});
void test("expired or unknown weekly data cannot enable consumption", (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1000 });
	assert.equal(
		resetActionBlock({ ...usage(92), resetCreditsError: "unavailable" }),
		"resetUseRefresh",
	);
	assert.equal(resetActionBlock(usage(NaN)), "resetUseRefresh");
	assert.equal(resetActionBlock({}), "resetUseRefresh");
	t.mock.timers.setTime(1999);
	assert.equal(resetActionBlock(usage(92)), undefined);
	t.mock.timers.tick(1);
	assert.equal(resetActionBlock(usage(92)), "resetUseRefresh");
	t.mock.timers.setTime(4000);
	assert.equal(resetActionBlock(usage(92)), "resetUseRefresh");
});

void test("the last credit expires independently of the weekly window", (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1499 });
	const data = {
		...usage(92),
		resetCredits: [{ id: "credit", expiresAt: 1500 }],
	};
	assert.equal(resetActionBlock(data), undefined);
	t.mock.timers.tick(1);
	assert.equal(resetActionBlock(data), "resetUseRefresh");
});
