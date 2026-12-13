import assert from "node:assert/strict";
import {
	getDefaultAutoSelectFamilyAttemptTimeout,
	setDefaultAutoSelectFamilyAttemptTimeout,
} from "node:net";
import { test } from "node:test";
import {
	ensureConnectAttemptTimeout,
	restoreConnectAttemptTimeout,
} from "../../src/core/http.js";

void test("ensureConnectAttemptTimeout raises a short Happy Eyeballs budget and never lowers a longer one", () => {
	const original = getDefaultAutoSelectFamilyAttemptTimeout();
	try {
		setDefaultAutoSelectFamilyAttemptTimeout(250);
		assert.equal(ensureConnectAttemptTimeout(), 250);
		assert.equal(getDefaultAutoSelectFamilyAttemptTimeout(), 1_500);
		setDefaultAutoSelectFamilyAttemptTimeout(2_500);
		assert.equal(ensureConnectAttemptTimeout(), 2_500);
		assert.equal(getDefaultAutoSelectFamilyAttemptTimeout(), 2_500);
		restoreConnectAttemptTimeout(250);
		assert.equal(getDefaultAutoSelectFamilyAttemptTimeout(), 250);
	} finally {
		setDefaultAutoSelectFamilyAttemptTimeout(original);
	}
});
