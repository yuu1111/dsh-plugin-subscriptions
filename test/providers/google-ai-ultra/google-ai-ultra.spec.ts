import assert from "node:assert/strict";
import { createHash, createPublicKey, verify } from "node:crypto";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import type { StreamChunk } from "@deepseek-ai/dsh-llm";
import { LlmError, LlmRuntime } from "@deepseek-ai/dsh-llm";
import { createPkce } from "../../../src/auth/pkce.js";
import { sortedSubscriptionProviders } from "../../../src/client/lib/section/providers.js";
import { isRecord } from "../../../src/core/is-record.js";
import * as plugin from "../../../src/index.js";
import { resolveConfig } from "../../../src/plugin/resolve-config.js";
import { GoogleAiUltraAdapter } from "../../../src/providers/google-ai-ultra/adapter.js";
import { approvedGoogleAiUltraCredentials } from "../../../src/providers/google-ai-ultra/config.js";
import { GOOGLE_AI_ULTRA_FALLBACK } from "../../../src/providers/google-ai-ultra/models.js";
import {
	exchangeGoogleAiUltraCode,
	GOOGLE_AI_ULTRA_SCOPE,
	googleAiUltraFlow,
	refreshGoogleAiUltra,
} from "../../../src/providers/google-ai-ultra/oauth.js";
import { fixtureAccounts } from "../../support/accounts.js";
import { createFakeConnection } from "../../support/fake-connection.js";

const client = {
	clientId: "fixture.apps.googleusercontent.com",
	clientSecret: "fixture-only",
};
const attempt = {
	pkce: createPkce(),
	redirectUri: "http://127.0.0.1:49152/oauth2callback",
	nonce: "fixture-nonce",
};
const provider = "google-ai-ultra";
const tokenUrl = "https://oauth2.googleapis.com/token";

void test("the registered Ultra default route uses the automatic account pool", async (t) => {
	const session = await exchangeGoogleAiUltraCode(
		"fixture",
		attempt,
		client,
		async () => tokenFixture(),
	);
	fixtureAccounts(provider, {
		a: { ...session, sub: "a", accessToken: "fixture-a" },
		b: { ...session, sub: "b", accessToken: "fixture-b" },
	});
	const settings = {
		GOOGLE_AI_ULTRA_APPROVED_CLIENT: "1",
		GOOGLE_AI_ULTRA_CLIENT_ID: client.clientId,
		GOOGLE_AI_ULTRA_CLIENT_SECRET: client.clientSecret,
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
	const requests: (string | null)[] = [];
	t.mock.method(
		globalThis,
		"fetch",
		async (url: RequestInfo | URL, init?: RequestInit) => {
			assert.equal(
				url,
				"https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota",
			);
			const token = new Headers(init?.headers).get("Authorization");
			requests.push(token);
			if (token === "Bearer fixture-a") {
				return Response.json(
					{ error: { status: "QUOTA_LIMIT_EXCEEDED" } },
					{ status: 429, headers: { "retry-after": "7200" } },
				);
			}
			assert.equal(token, "Bearer fixture-b");
			const events = [
				{
					event_type: "step.start",
					index: 0,
					step: { type: "model_output", content: [{ text: "from b" }] },
				},
				{ event_type: "step.stop", index: 0 },
				{
					event_type: "interaction.completed",
					interaction: { status: "completed" },
				},
			];
			return new Response(
				events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
			);
		},
	);
	const ctx = new Context();
	const llm = new LlmRuntime(ctx);
	const connection = createFakeConnection();
	ctx.provide("connection", connection.connection);
	const runtime = ctx.plugin(plugin, {
		providers: [provider],
		pool: { strategy: "priority" },
	});
	try {
		await t.waitFor(() => assert.ok(connection.registered()), {
			timeout: 1000,
		});
		const chunks = await Array.fromAsync(
			llm.stream({ provider, model: "gemini-4-neon", messages: [] }),
		);
		assert.ok(
			chunks.some(
				(chunk) => chunk.type === "text-delta" && chunk.text === "from b",
			),
		);
		assert.deepEqual(requests, ["Bearer fixture-a", "Bearer fixture-b"]);
	} finally {
		await runtime.dispose();
	}
});

void test("Google AI Ultra remains absent until deployment explicitly opts in with an approved-client config", () => {
	const env = {
		GOOGLE_AI_ULTRA_CLIENT_ID: client.clientId,
		GOOGLE_AI_ULTRA_CLIENT_SECRET: client.clientSecret,
	};
	assert.equal(approvedGoogleAiUltraCredentials(env), undefined);
	assert.deepEqual(
		approvedGoogleAiUltraCredentials({
			...env,
			GOOGLE_AI_ULTRA_APPROVED_CLIENT: "1",
		}),
		client,
	);
	assert.equal(resolveConfig({}, true).providers.includes(provider), false);
	assert.equal(
		resolveConfig({ providers: [provider] }).providers.includes(provider),
		false,
	);
	assert.equal(
		resolveConfig({ providers: [provider] }, true).providers.includes(provider),
		true,
	);
	assert.equal(
		sortedSubscriptionProviders({}).some(({ id }) => id === provider),
		false,
	);
});

function claimFixture(nonce = attempt.nonce): string {
	return `e30.${Buffer.from(JSON.stringify({ iss: "https://accounts.google.com", aud: client.clientId, sub: "fixture-sub", nonce, exp: Date.now() / 1_000 + 300 })).toString("base64url")}.fixture`;
}

function tokenFixture(nonce?: string): Response {
	return Response.json({
		access_token: "synthetic-access",
		refresh_token: "synthetic-refresh",
		scope: GOOGLE_AI_ULTRA_SCOPE,
		id_token: claimFixture(nonce),
		expires_in: 3600,
	});
}

void test("Google exchange binds the code and nonce to the owner client and keeps the same proof key on refresh", async () => {
	const authorize = new URL(
		googleAiUltraFlow(client).buildAuthorizeUrl({
			...attempt,
			state: "fixture-state",
		}),
	);
	assert.equal(authorize.searchParams.get("client_id"), client.clientId);
	assert.equal(
		authorize.searchParams.get("code_challenge"),
		attempt.pkce.challenge,
	);
	assert.equal(authorize.searchParams.get("nonce"), attempt.nonce);
	assert.equal(authorize.searchParams.has("client_secret"), false);
	const transcript: { jti: string; nonce?: string; x: string | undefined }[] =
		[];
	const request: typeof fetch = async (url, init) => {
		assert.equal(url, tokenUrl);
		assert.equal(init?.redirect, "error");
		const body = init?.body;
		assert.ok(body instanceof URLSearchParams);
		assert.equal(body.get("client_id"), client.clientId);
		assert.equal(body.get("client_secret"), client.clientSecret);
		const proof = new Headers(init?.headers).get("DPoP");
		assert.ok(proof);
		const [header, payload, signature] = proof.split(".");
		assert.ok(header && payload && signature);
		const decoded: unknown = JSON.parse(
			Buffer.from(header, "base64url").toString(),
		);
		assert.ok(isRecord(decoded) && isRecord(decoded.jwk));
		const { jwk } = decoded;
		assert.ok(typeof jwk.x === "string");
		const claims: unknown = JSON.parse(
			Buffer.from(payload, "base64url").toString(),
		);
		assert.ok(
			isRecord(claims) &&
				typeof claims.jti === "string" &&
				(claims.nonce === undefined || typeof claims.nonce === "string"),
		);
		assert.equal(claims.htu, tokenUrl);
		assert.equal(jwk.d, undefined);
		assert.equal(
			verify(
				"sha256",
				Buffer.from(`${header}.${payload}`),
				{
					key: createPublicKey({ key: jwk, format: "jwk" }),
					dsaEncoding: "ieee-p1363",
				},
				Buffer.from(signature, "base64url"),
			),
			true,
		);
		transcript.push({
			jti: claims.jti,
			x: jwk.x,
			...(claims.nonce === undefined ? {} : { nonce: claims.nonce }),
		});
		if (body.get("grant_type") === "authorization_code") {
			assert.equal(body.get("code_verifier"), attempt.pkce.verifier);
			return tokenFixture();
		}
		assert.equal(body.get("refresh_token"), "synthetic-refresh");
		if (claims.nonce === undefined) {
			return Response.json(
				{ error: "use_dpop_nonce" },
				{ status: 400, headers: { "DPoP-Nonce": "fixture-challenge" } },
			);
		}
		return Response.json({ access_token: "renewed", expires_in: 3600 });
	};
	const session = await exchangeGoogleAiUltraCode(
		"one-time-code",
		attempt,
		client,
		request,
	);
	assert.equal(session.sub, "fixture-sub");
	assert.equal(session.clientId, client.clientId);
	const refreshed = await refreshGoogleAiUltra(session, client, request);
	assert.equal(refreshed.accessToken, "renewed");
	assert.equal(refreshed.dpopNonce, "fixture-challenge");
	assert.equal(transcript.length, 3);
	assert.equal(
		transcript[0]?.jti,
		createHash("sha256").update("one-time-code").digest("base64url"),
	);
	assert.equal(new Set(transcript.map(({ x }) => x)).size, 1);
	assert.notEqual(transcript[1]?.jti, transcript[2]?.jti);
	await assert.rejects(
		() =>
			refreshGoogleAiUltra(
				session,
				{ ...client, clientId: "other.apps.googleusercontent.com" },
				request,
			),
		/sign in again/i,
	);
	assert.equal(transcript.length, 3);
	await assert.rejects(
		() =>
			exchangeGoogleAiUltraCode("wrong-nonce", attempt, client, async () =>
				tokenFixture("wrong"),
			),
		/invalid ID token/,
	);
});

void test("Google adapter sends stateless Interactions to the quota endpoint and consumes its SSE response", async () => {
	const session = await exchangeGoogleAiUltraCode(
		"fixture",
		attempt,
		client,
		async () => tokenFixture(),
	);
	const events = [
		{
			event_type: "step.start",
			index: 0,
			step: { type: "model_output", content: [{ text: "hello" }] },
		},
		{ event_type: "step.stop", index: 0 },
		{
			event_type: "interaction.completed",
			interaction: { status: "completed" },
		},
	];
	let sent = 0;
	const adapter = new GoogleAiUltraAdapter({
		clientId: client.clientId,
		models: GOOGLE_AI_ULTRA_FALLBACK,
		streamIdleTimeoutMs: 1000,
		tokens: {
			defaultAccount: async () => "fixture-sub",
			hasSession: async () => true,
			resolveAccount: async (key) => key,
			session: async () => session,
		},
		fetchFn: async (url, init) => {
			sent++;
			assert.equal(
				url,
				"https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota",
			);
			assert.equal(init?.redirect, "error");
			assert.equal(
				new Headers(init?.headers).get("Authorization"),
				"Bearer synthetic-access",
			);
			assert.equal(typeof init?.body, "string");
			const body: unknown = JSON.parse(String(init?.body));
			assert.ok(isRecord(body));
			assert.equal(body.store, false);
			assert.equal(body.stream, true);
			assert.equal("previous_interaction_id" in body, false);
			return new Response(
				events
					.map(
						(event) => `data: ${JSON.stringify(event)}

`,
					)
					.join(""),
			);
		},
	});
	const chunks: StreamChunk[] = [];
	for await (const chunk of adapter.stream({
		provider,
		model: "gemini-4-neon",
		messages: [
			{ role: "user", content: [{ type: "text", text: "fixture prompt" }] },
		],
	})) {
		chunks.push(chunk);
	}
	assert.equal(sent, 1);
	assert.ok(
		chunks.some(
			(chunk) => chunk.type === "text-delta" && chunk.text === "hello",
		),
	);
	assert.ok(
		chunks.some(
			(chunk) => chunk.type === "finish" && chunk.reason.kind === "stop",
		),
	);
	await assert.rejects(
		async () => {
			for await (const _ of adapter.stream({
				provider,
				model: "does-not-exist",
				messages: [],
			})) {
				assert.fail("unexpected stream");
			}
		},
		(error: unknown) =>
			error instanceof LlmError && error.code === "NO_ADAPTER",
	);
	assert.equal(sent, 1);
});
