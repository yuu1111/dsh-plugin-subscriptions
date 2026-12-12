import assert from "node:assert/strict";
import { test } from "node:test";
import { httpLlmError } from "../../src/core/errors.js";

/**
 * 利用規約違反でアカウントが停止されたときに Antigravity と Cloud Code Private API が返す 403 応答の原文
 */
const SUSPENDED_BODY =
	'{"error":{"code":403,"message":"This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.","status":"PERMISSION_DENIED","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"TOS_VIOLATION","domain":"cloudcode-pa.googleapis.com","metadata":{"uiMessage":"true","appeal_url":"https://forms.gle/hGzM9MEUv2azZsrb9","appeal_url_link_text":"Submit Appeal"}}]}}';

void test("unclassified HTTP responses retain their HTTP code and status", async () => {
	const error = await httpLlmError(
		new Response("no tea", { status: 418 }),
		"fixture",
	);
	assert.equal(error.code, "HTTP_418");
	assert.equal(error.failure.status, 418);
});

void test("a 403 for a terms-of-service violation surfaces as a suspended account", async () => {
	const error = await httpLlmError(
		new Response(SUSPENDED_BODY, { status: 403 }),
		"antigravity",
	);
	assert.equal(error.code, "ACCOUNT_SUSPENDED");
	assert.equal(error.failure.status, 403);
	assert.ok(
		error.message.includes(SUSPENDED_BODY.slice(0, 500)),
		"the original body must reach the message",
	);
});

void test("a suspension past the displayed prefix is still classified", async () => {
	const padded = `{"error":{"message":"${"x".repeat(600)}","details":[{"reason":"TOS_VIOLATION"}]}}`;
	const error = await httpLlmError(
		new Response(padded, { status: 403 }),
		"antigravity",
	);
	assert.equal(error.code, "ACCOUNT_SUSPENDED");
	assert.ok(
		!error.message.includes("TOS_VIOLATION"),
		"the displayed message stays truncated",
	);
});

void test("a 403 without the ToS reason stays an auth failure", async () => {
	const error = await httpLlmError(
		new Response('{"error":{"status":"PERMISSION_DENIED"}}', { status: 403 }),
		"antigravity",
	);
	assert.equal(error.code, "AUTH");
	assert.equal(error.failure.status, 403);
});

void test("a 401 stays an auth failure whatever its body says", async () => {
	const error = await httpLlmError(
		new Response(SUSPENDED_BODY, { status: 401 }),
		"antigravity",
	);
	assert.equal(error.code, "AUTH");
	assert.equal(error.failure.status, 401);
});
