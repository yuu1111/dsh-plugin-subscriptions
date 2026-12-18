import assert from "node:assert/strict";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { LlmRuntime } from "@deepseek-ai/dsh-llm";
import {
	getAccountSession,
	saveAccountSession,
} from "../../../src/auth/store.js";
import * as plugin from "../../../src/index.js";
import { generateDpopKey } from "../../../src/providers/google-ai-ultra/dpop.js";
import { fixtureAccounts } from "../../support/accounts.js";
import { createFakeConnection } from "../../support/fake-connection.js";

const provider = "google-ai-ultra";
const clientId = "fixture.apps.googleusercontent.com";

for (const scenario of [
	"logout",
	"success",
	"failed",
	"relogin",
	"aborted",
	"refresh",
] as const) {
	void test(`Google grant revocation: ${scenario}`, async (t) => {
		const session = {
			accessToken: "fixture-access",
			refreshToken: "fixture-grant",
			expiresAt: Date.now() + (scenario === "refresh" ? 60_000 : 3_600_000),
			clientId,
			sub: "fixture-subject",
			scopes: "fixture-scope",
			dpopKey: await generateDpopKey(),
		};
		fixtureAccounts(provider, {
			a: session,
			b: { ...session, sub: "different-subject" },
		});
		const settings = {
			GOOGLE_AI_ULTRA_APPROVED_CLIENT: "1",
			GOOGLE_AI_ULTRA_CLIENT_ID: clientId,
			GOOGLE_AI_ULTRA_CLIENT_SECRET: "fixture-only",
		};
		for (const [key, value] of Object.entries(settings)) {
			const previous = process.env[key];
			process.env[key] = value;
			t.after(() => {
				if (previous === undefined) {
					delete process.env[key];
				} else {
					process.env[key] = previous;
				}
			});
		}
		const replacement =
			scenario === "relogin"
				? {
						...session,
						refreshToken: "replacement-grant",
						dpopKey: await generateDpopKey(),
					}
				: undefined;
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		let revokeCalls = 0;
		t.mock.method(
			globalThis,
			"fetch",
			async (url: RequestInfo | URL, init?: RequestInit) => {
				if (
					scenario === "refresh" &&
					url === "https://oauth2.googleapis.com/token"
				) {
					started.resolve();
					await finish.promise;
					return Response.json({
						access_token: "late-access",
						expires_in: 3600,
					});
				}
				revokeCalls++;
				assert.equal(url, "https://oauth2.googleapis.com/revoke");
				assert.equal(init?.method, "POST");
				assert.equal(init?.redirect, "error");
				assert.equal(String(init?.body), "token=fixture-grant");
				if (replacement) {
					await saveAccountSession(provider, "a", replacement);
				}
				return new Response(null, {
					status: scenario === "failed" ? 503 : 200,
				});
			},
		);
		const ctx = new Context();
		const llm = new LlmRuntime(ctx);
		const conn = createFakeConnection();
		ctx.provide("connection", conn.connection);
		const mounted = ctx.plugin(plugin, {
			providers: [provider],
			pool: { enabled: false },
		});
		try {
			await t.waitFor(() => assert.ok(conn.registered()), { timeout: 1000 });
			const generation =
				scenario === "refresh"
					? Array.fromAsync(
							llm.stream({ provider, model: "gemini-4-neon", messages: [] }),
						)
					: undefined;
			if (generation) {
				await Promise.race([
					started.promise,
					generation.then(() => assert.fail("did not begin refresh")),
				]);
			}
			const result = await conn.handler(
				scenario === "logout" ? "logout" : "revokeGoogleGrant",
				{ provider, account: "a" },
				scenario === "aborted"
					? AbortSignal.abort()
					: new AbortController().signal,
			);
			if (scenario === "failed") {
				assert.equal(result.ok, false);
				assert.match(
					JSON.stringify(result),
					/remove the connection in your Google Account/i,
				);
			} else {
				assert.equal(result.ok, scenario !== "aborted");
			}
			finish.resolve();
			if (generation) {
				const output = await generation;
				assert.match(JSON.stringify(output), /MISSING_CREDENTIAL/);
			}
			assert.equal(
				revokeCalls,
				scenario === "logout" || scenario === "aborted" ? 0 : 1,
			);
			assert.deepEqual(
				await getAccountSession(provider, "a"),
				scenario === "aborted" ? session : replacement,
			);
			assert.equal(
				(await getAccountSession(provider, "b"))?.sub,
				"different-subject",
			);
		} finally {
			finish.resolve();
			await mounted.dispose();
		}
	});
}
