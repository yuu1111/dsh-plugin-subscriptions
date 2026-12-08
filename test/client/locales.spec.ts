import assert from "node:assert/strict";
import { test } from "node:test";
import { en } from "../../src/client/i18n/en.js";
import { subscriptionsLocales } from "../../src/client/i18n/locales.js";

const placeholders = (text: string): string =>
	[...text.matchAll(/\{(\w+)\}/g)]
		.map((match) => match[1])
		.sort()
		.join(",");

void test("every shipped dictionary carries the same keys as en", () => {
	const keys = Object.keys(en).sort();
	for (const [locale, dictionary] of Object.entries(subscriptionsLocales)) {
		assert.deepEqual(Object.keys(dictionary).sort(), keys, locale);
	}
});

void test("every shipped dictionary keeps the placeholders of en", () => {
	for (const [locale, dictionary] of Object.entries(subscriptionsLocales)) {
		for (const [key, text] of Object.entries(dictionary)) {
			assert.equal(
				placeholders(text),
				placeholders(en[key as keyof typeof en]),
				`${locale}.${key}`,
			);
		}
	}
});

void test("no shipped dictionary leaves a value empty", () => {
	for (const [locale, dictionary] of Object.entries(subscriptionsLocales)) {
		for (const [key, text] of Object.entries(dictionary)) {
			assert.notEqual(text.trim(), "", `${locale}.${key}`);
		}
	}
});
