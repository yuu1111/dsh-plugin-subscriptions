import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import "../support/keep-alive.js";
import type { DeviceFlowSpec } from "../../src/auth/device-flow.js";
import { DeviceFlowManager } from "../../src/auth/device-flow.js";
import { requestUrl } from "../support/request-info.js";

const DEVICE_CODE_URL = "https://github.com/login/device/code";
const TOKEN_URL = "https://github.com/login/oauth/access_token";

function mockFetch(t: TestContext, script: Record<string, unknown[]>) {
	const queues = new Map(
		Object.entries(script).map(([url, responses]) => [url, [...responses]]),
	);
	const bodies = new Map<string, string[]>();
	t.mock.method(
		globalThis,
		"fetch",
		(input: RequestInfo | URL, init?: RequestInit) => {
			const url = requestUrl(input);
			const queue = queues.get(url);
			if (queue === undefined || queue.length === 0) {
				return Promise.reject(new Error(`unexpected fetch to ${url}`));
			}
			const list = bodies.get(url) ?? [];
			list.push(typeof init?.body === "string" ? init.body : "");
			bodies.set(url, list);
			const payload = queue.shift();
			if (payload instanceof Error) {
				return Promise.reject(payload);
			}
			if (payload instanceof Response) {
				return Promise.resolve(payload);
			}
			return Promise.resolve(
				new Response(JSON.stringify(payload), { status: 200 }),
			);
		},
	);
	return (url: string) => bodies.get(url) ?? [];
}

const SPEC: DeviceFlowSpec = {
	clientId: "client-1",
	scope: "read:user",
	deviceCodeUrl: DEVICE_CODE_URL,
	tokenUrl: TOKEN_URL,
};

const DEVICE_CODE = {
	device_code: "dc-1",
	user_code: "ABCD-1234",
	verification_uri: "https://github.com/login/device",
	interval: 0.01,
	expires_in: 60,
};

void test("device flow: pending polls resolve to the access token", async (t) => {
	const bodies = mockFetch(t, {
		[DEVICE_CODE_URL]: [DEVICE_CODE],
		[TOKEN_URL]: [
			{ error: "authorization_pending" },
			{ error: "authorization_pending" },
			{ access_token: "gh-token" },
		],
	});
	const manager = new DeviceFlowManager();
	const attempt = await manager.start("copilot", SPEC);
	assert.equal(attempt.userCode, "ABCD-1234");
	assert.equal(attempt.verificationUrl, "https://github.com/login/device");
	assert.equal(manager.isBusy("copilot"), true);

	const [deviceBody] = bodies(DEVICE_CODE_URL);
	assert.equal(new URLSearchParams(deviceBody).get("client_id"), "client-1");
	assert.equal(new URLSearchParams(deviceBody).get("scope"), "read:user");

	assert.equal(await attempt.waitToken(), "gh-token");
	assert.equal(manager.isBusy("copilot"), false);

	for (const body of bodies(TOKEN_URL)) {
		const params = new URLSearchParams(body);
		assert.equal(params.get("device_code"), "dc-1");
		assert.equal(
			params.get("grant_type"),
			"urn:ietf:params:oauth:grant-type:device_code",
		);
	}
});

void test("device flow: slow_down keeps polling and still resolves", async (t) => {
	mockFetch(t, {
		[DEVICE_CODE_URL]: [DEVICE_CODE],
		[TOKEN_URL]: [{ error: "slow_down" }, { access_token: "gh-token" }],
	});
	const manager = new DeviceFlowManager();
	const attempt = await manager.start("copilot", SPEC);
	assert.equal(await attempt.waitToken(), "gh-token");
});

void test("device flow: access_denied rejects the login", async (t) => {
	mockFetch(t, {
		[DEVICE_CODE_URL]: [DEVICE_CODE],
		[TOKEN_URL]: [{ error: "access_denied" }],
	});
	const manager = new DeviceFlowManager();
	const attempt = await manager.start("copilot", SPEC);
	await assert.rejects(attempt.waitToken(), /declined/);
	assert.equal(manager.isBusy("copilot"), false);
});

void test("device flow: an expired device code rejects the login", async (t) => {
	mockFetch(t, {
		[DEVICE_CODE_URL]: [DEVICE_CODE],
		[TOKEN_URL]: [{ error: "expired_token" }],
	});
	const manager = new DeviceFlowManager();
	const attempt = await manager.start("copilot", SPEC);
	await assert.rejects(attempt.waitToken(), /expired/);
});

void test("device flow: cancel rejects waitToken and frees the provider slot", async (t) => {
	mockFetch(t, {
		[DEVICE_CODE_URL]: [DEVICE_CODE, DEVICE_CODE],
		[TOKEN_URL]: [
			{ error: "authorization_pending" },
			{ access_token: "gh-token" },
		],
	});
	const manager = new DeviceFlowManager();
	const attempt = await manager.start("copilot", SPEC);
	attempt.cancel();
	await assert.rejects(attempt.waitToken(), /cancelled/);
	assert.equal(manager.isBusy("copilot"), false);
	assert.equal(manager.pending("copilot"), undefined);

	const again = await manager.start("copilot", SPEC);
	assert.equal(again.userCode, "ABCD-1234");
	again.cancel();
});

void test("device flow: a second concurrent attempt for one provider is refused", async (t) => {
	mockFetch(t, {
		[DEVICE_CODE_URL]: [DEVICE_CODE, DEVICE_CODE],
		[TOKEN_URL]: [{ error: "authorization_pending" }],
	});
	const manager = new DeviceFlowManager();
	const attempt = await manager.start("copilot", SPEC);
	await assert.rejects(manager.start("copilot", SPEC), /already in progress/);
	attempt.cancel();
});

void test("device flow: a malformed device-code response fails the start", async (t) => {
	mockFetch(t, {
		[DEVICE_CODE_URL]: [{ device_code: "dc-1" }],
	});
	const manager = new DeviceFlowManager();
	await assert.rejects(manager.start("copilot", SPEC), /missing/);
	assert.equal(manager.isBusy("copilot"), false);
});

void test("device flow: a transport failure before the device code is retried", async (t) => {
	const bodies = mockFetch(t, {
		[DEVICE_CODE_URL]: [new Error("read ECONNRESET"), DEVICE_CODE],
		[TOKEN_URL]: [{ access_token: "gh-token" }],
	});
	const manager = new DeviceFlowManager();
	const attempt = await manager.start("copilot", SPEC);

	assert.equal(bodies(DEVICE_CODE_URL).length, 2);
	assert.equal(attempt.userCode, "ABCD-1234");
	assert.equal(await attempt.waitToken(), "gh-token");
});

void test("device flow: an HTTP error response is not retried", async (t) => {
	const bodies = mockFetch(t, {
		[DEVICE_CODE_URL]: [new Response("nope", { status: 403 }), DEVICE_CODE],
	});
	const manager = new DeviceFlowManager();

	await assert.rejects(manager.start("copilot", SPEC), /HTTP 403/);
	assert.equal(bodies(DEVICE_CODE_URL).length, 1);
});

void test("device flow: device-code retries are bounded", async (t) => {
	const reset = new Error("read ECONNRESET");
	const bodies = mockFetch(t, {
		[DEVICE_CODE_URL]: [
			reset,
			new Error("read ECONNRESET"),
			new Error("read ECONNRESET"),
			new Error("read ECONNRESET"),
		],
	});
	const manager = new DeviceFlowManager();

	await assert.rejects(manager.start("copilot", SPEC), /ECONNRESET/);
	assert.equal(bodies(DEVICE_CODE_URL).length, 3);
	assert.equal(manager.isBusy("copilot"), false);
});

void test("device flow: a transport failure while polling does not end the login", async (t) => {
	mockFetch(t, {
		[DEVICE_CODE_URL]: [DEVICE_CODE],
		[TOKEN_URL]: [
			new Error("read ECONNRESET"),
			{ error: "authorization_pending" },
			{ access_token: "gh-token" },
		],
	});
	const manager = new DeviceFlowManager();
	const attempt = await manager.start("copilot", SPEC);

	assert.equal(await attempt.waitToken(), "gh-token");
});

void test("device flow returns renewable grants and prefers the full verification link", async (t) => {
	const authorizeUrl = "https://example.test/authorize?user_code=fixture";
	mockFetch(t, {
		[DEVICE_CODE_URL]: [
			{ ...DEVICE_CODE, verification_uri_complete: authorizeUrl },
		],
		[TOKEN_URL]: [
			{ access_token: "access", refresh_token: "refresh", expires_in: 3600 },
		],
	});
	const attempt = await new DeviceFlowManager().start("kimi", {
		...SPEC,
		preferCompleteUri: true,
	});
	assert.equal(attempt.verificationUrl, authorizeUrl);
	assert.deepEqual(await attempt.waitTokens(), {
		accessToken: "access",
		refreshToken: "refresh",
		expiresIn: 3600,
	});
});
