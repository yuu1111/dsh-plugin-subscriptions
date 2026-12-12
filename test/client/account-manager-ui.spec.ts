import assert from "node:assert/strict";
import { test } from "node:test";
import { en } from "../../src/client/i18n/en.js";
import { zh } from "../../src/client/i18n/zh.js";
import {
	accountModelRows,
	accountPoolSelection,
	mergeAccountChanges,
	mergeLatestAccounts,
} from "../../src/client/lib/accounts/account-preferences.js";

const models = [
	{ id: "a", name: "Alpha" },
	{ id: "b", name: "Beta" },
];
void test("account pool defaults include newly discovered models; [] includes none", () => {
	assert.deepEqual([...accountPoolSelection({}, models)], ["a", "b"]);
	assert.deepEqual([...accountPoolSelection({ poolModels: [] }, models)], []);
	assert.deepEqual(
		[...accountPoolSelection({ poolModels: ["a"] }, models)],
		["a"],
	);
});
void test("the account picker keeps exact effort IDs rather than selecting their family", () => {
	const family = { id: "claude-sonnet-5-5", name: "Sonnet" };
	const concrete = { id: "claude-sonnet-5-5-low", name: "Sonnet Low" };
	const stale = "claude-sonnet-5-5-high";
	const account = {
		key: "primary",
		label: "Primary",
		models: [family, concrete],
	};
	const preferences = { poolModels: [concrete.id, stale] };
	assert.deepEqual(
		accountPoolSelection(preferences, account.models),
		new Set([concrete.id, stale]),
	);
	assert.deepEqual(accountModelRows(account, preferences), [
		{ ...family, unavailable: false },
		{ ...concrete, unavailable: false },
		{ id: stale, name: stale, unavailable: true },
	]);
});

void test("model editor saves latest accounts, not its old draft, including removal", () => {
	const draft = {
		visibleModels: ["a"],
		accounts: { personal: { alias: "Old" } },
	};
	assert.deepEqual(
		mergeLatestAccounts(draft, {
			accounts: { personal: { alias: "New", poolEnabled: false } },
		}),
		{
			visibleModels: ["a"],
			accounts: { personal: { alias: "New", poolEnabled: false } },
		},
	);
	assert.deepEqual(mergeLatestAccounts(draft, {}), { visibleModels: ["a"] });
	assert.equal(draft.accounts.personal.alias, "Old");
});
void test("account manager preserves latest other settings and untouched accounts", () => {
	const latest = {
		visibleModels: [],
		tools: { image_generate: false },
		contextWindows: { a: 1000 },
		accounts: { work: { alias: "Work" }, personal: { alias: "Old" } },
	};
	assert.deepEqual(
		mergeAccountChanges(latest, {
			personal: { poolEnabled: false, independentEntry: true, poolModels: [] },
		}),
		{
			...latest,
			accounts: {
				work: { alias: "Work" },
				personal: {
					poolEnabled: false,
					independentEntry: true,
					poolModels: [],
				},
			},
		},
	);
	assert.equal(latest.accounts.personal.alias, "Old");
});
void test("account manager has bilingual copy and explicitly limits isolation claims", () => {
	for (const key of Object.keys(en).filter((key) =>
		key.startsWith("accounts"),
	) as (keyof typeof en)[]) {
		assert.ok(en[key].length);
		assert.ok(zh[key].length);
	}
	assert.match(en.accountsHint, /only to LLM routing/);
	assert.match(en.accountsIndependentHint, /no fallback/);
	assert.match(zh.accountsIndependentHint, /不会回退/);
});
