import assert from "node:assert/strict";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { hostLocale } from "../src/plugin/locale.js";

test("notice locale follows live DSH preferences and returns to the host default", () => {
	const ctx = new Context();
	const fallback = Intl.DateTimeFormat().resolvedOptions().locale;
	assert.equal(hostLocale(ctx), fallback);
	let preference: string | undefined = "zh-Hans";
	ctx.provide("settings");
	ctx.set("settings", {
		describe: () => [{ ns: "locale", value: { preference } }],
	} as never);
	assert.equal(hostLocale(ctx), "zh-Hans");
	preference = "ja";
	assert.equal(hostLocale(ctx), "ja");
	preference = undefined;
	assert.equal(hostLocale(ctx), fallback);
});
