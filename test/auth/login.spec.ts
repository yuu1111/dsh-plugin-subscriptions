import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock, type TestContext, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Context } from "@deepseek-ai/cordis";
import type { ConnectionRpcResult } from "@deepseek-ai/dsh-client-connection";
import { accountKeyOf } from "../../src/auth/account-resolve.js";
import { readClaudeCodeCredentials } from "../../src/auth/claude-code-creds.js";
import { SubscriptionsAuthController } from "../../src/auth/controller.js";
import { DeviceFlowManager } from "../../src/auth/device-flow.js";
import { OAuthFlowManager } from "../../src/auth/oauth-flow.js";
import type { SubscriptionsRpcHandler as ConnectionRpcHandler } from "../../src/auth/rpc-types.js";
import type { ClaudeSession } from "../../src/auth/session-types.js";
import { listAccounts } from "../../src/auth/store.js";
import { authFilePath } from "../../src/auth/store-read.js";
import { serialize } from "../../src/auth/store-write.js";
import { defined } from "../../src/core/defined.js";
import * as plugin from "../../src/index.js";
import type { CliVersion } from "../../src/providers/base/npm-cli-version.js";
import {
	CLAUDE_AUTHORIZE_URL,
	CLAUDE_CALLBACK_PATH,
	CLAUDE_CLIENT_ID,
	CLAUDE_PROFILE_URL,
	CLAUDE_SCOPE,
	CLAUDE_TOKEN_URL,
} from "../../src/providers/claude/constants.js";
import { CODEX_TOKEN_URL } from "../../src/providers/codex/constants.js";
import { ResetRedemption } from "../../src/providers/codex/reset-redemption.js";
import { ProviderSettingsStore } from "../../src/settings/provider-settings.js";
import { createFakeConnection } from "../support/fake-connection.js";
import { noop } from "../support/noop.js";
import { requestUrl } from "../support/request-info.js";

const TEMP_DIRS: string[] = [];

/**
 * このファイルのテスト終了時に、テスト用トークンごと削除する一時ディレクトリ
 */
function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	TEMP_DIRS.push(dir);
	return dir;
}

after(() => {
	for (const dir of TEMP_DIRS) {
		rmSync(dir, { recursive: true, force: true });
	}
});

/**
 * 未設定と空文字列を区別したまま環境変数の値を元に戻す
 */
function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[name];
	} else {
		process.env[name] = value;
	}
}

async function withEnv<T>(
	name: string,
	value: string,
	run: () => Promise<T>,
): Promise<T> {
	const saved = process.env[name];
	process.env[name] = value;
	try {
		return await run();
	} finally {
		restoreEnv(name, saved);
	}
}

/**
 * この呼び出しの間だけ Harness 専用のホームを使う
 */
async function inIsolatedHome<T>(run: () => Promise<T>): Promise<T> {
	const home = tempDir("login-spec-dsh-");
	return withEnv("DSH_HOME", home, async () => {
		assert.ok(
			authFilePath().startsWith(home),
			"the session store resolves inside the temp home",
		);
		return withEnv("CLAUDE_CONFIG_DIR", home, run);
	});
}

if (process.platform === "darwin") {
	const security = mock.method(childProcess, "execFileSync", () => {
		throw new Error("no keychain entry");
	});
	syncBuiltinESMExports();
	after(() => {
		security.mock.restore();
		syncBuiltinESMExports();
	});
}

function installCredentials(session: ClaudeSession): void {
	const dir = defined(
		process.env.CLAUDE_CONFIG_DIR,
		"missing temporary Claude config directory",
	);
	assert.ok(TEMP_DIRS.includes(dir));
	writeFileSync(
		join(dir, ".credentials.json"),
		JSON.stringify({ claudeAiOauth: session }),
		{ mode: 0o600 },
	);
}

const FAKE_SESSION: ClaudeSession = {
	accessToken: "test-at",
	refreshToken: "test-rt",
	expiresAt: Date.now() + 3600_000,
	scopes: "user:inference",
};

const VALID_BLOB = JSON.stringify({
	claudeAiOauth: {
		accessToken: "test-access-token",
		refreshToken: "test-refresh-token",
		expiresAt: Date.now() + 3600_000,
		scopes: "user:inference",
	},
});

/**
 * `login` と `status` の呼び出しに必要な、LLM や RPC に接続しないコントローラー
 */
function makeController(
	flows = new OAuthFlowManager(),
	{
		preferences = new ProviderSettingsStore(),
		codex,
		onAuthChanged = noop,
	}: {
		preferences?: ProviderSettingsStore;
		codex?: () => Promise<CliVersion | undefined>;
		onAuthChanged?: () => void;
	} = {},
) {
	return new SubscriptionsAuthController(
		flows,
		new DeviceFlowManager(),
		onAuthChanged,
		() => undefined,
		{},
		undefined,
		undefined,
		codex ? { codex } : {},
		new ResetRedemption(
			async () => ({ supported: false }),
			async () => assert.fail(),
			noop,
			noop,
		),
		noop,
		(provider) => preferences.providerEnabled(provider),
	);
}

/**
 * 認証データを 1 件だけ格納し、他の一時ファイルと一緒に削除するディレクトリ
 */
function credentialsDir(prefix: string, blob: string): string {
	const dir = tempDir(prefix);
	writeFileSync(join(dir, ".credentials.json"), blob, { mode: 0o600 });
	return dir;
}

void test("status reports the CLI version a route presents, only where one is wired", () =>
	inIsolatedHome(async () => {
		const controller = makeController(undefined, {
			codex: async () => ({ version: "0.157.1", source: "npm" }),
		});
		assert.deepEqual((await controller.status("codex")).clientVersion, {
			version: "0.157.1",
			source: "npm",
		});
		assert.equal("clientVersion" in (await controller.status("grok")), false);
	}));

void test("Claude OAuth parameters match what Claude Code sends", () => {
	assert.equal(CLAUDE_AUTHORIZE_URL, "https://claude.ai/oauth/authorize");
	assert.equal(CLAUDE_CLIENT_ID, "9d1c250a-e61b-44d9-88ed-5944d1962f5e");
	assert.equal(CLAUDE_CALLBACK_PATH, "/callback");
	assert.equal(
		CLAUDE_SCOPE,
		"org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload",
	);
});

void test("readClaudeCodeCredentials returns session from .credentials.json", async () => {
	await withEnv(
		"CLAUDE_CONFIG_DIR",
		credentialsDir("claude-creds-", VALID_BLOB),
		() => {
			const session = readClaudeCodeCredentials();
			assert.ok(session !== undefined, "the credentials file is read");
			assert.equal(session.accessToken, "test-access-token");
			assert.equal(session.refreshToken, "test-refresh-token");
			assert.equal(typeof session.expiresAt, "number");
			return Promise.resolve();
		},
	);
});

void test("readClaudeCodeCredentials returns undefined when no credentials file", async () => {
	await withEnv("CLAUDE_CONFIG_DIR", tempDir("claude-empty-"), () => {
		assert.equal(readClaudeCodeCredentials(), undefined);
		return Promise.resolve();
	});
});

void test("readClaudeCodeCredentials returns undefined for malformed JSON", async () => {
	await withEnv(
		"CLAUDE_CONFIG_DIR",
		credentialsDir("claude-bad-", "{not valid json!!!"),
		() => {
			assert.equal(readClaudeCodeCredentials(), undefined);
			return Promise.resolve();
		},
	);
});

void test("readClaudeCodeCredentials returns undefined for incomplete credentials", async () => {
	const blob = JSON.stringify({
		claudeAiOauth: { accessToken: "only-access" },
	});
	await withEnv(
		"CLAUDE_CONFIG_DIR",
		credentialsDir("claude-incomplete-", blob),
		() => {
			assert.equal(
				readClaudeCodeCredentials(),
				undefined,
				"missing refreshToken/expiresAt = undefined",
			);
			return Promise.resolve();
		},
	);
});

void test("readClaudeCodeCredentials returns undefined for EMPTY-string credentials", async () => {
	const blob = JSON.stringify({
		claudeAiOauth: {
			accessToken: "",
			refreshToken: "",
			expiresAt: 0,
			scopes: ["user:profile"],
			subscriptionType: "pro",
		},
	});
	await withEnv(
		"CLAUDE_CONFIG_DIR",
		credentialsDir("claude-empty-str-", blob),
		() => {
			assert.equal(
				readClaudeCodeCredentials(),
				undefined,
				"empty tokens = undefined",
			);
			return Promise.resolve();
		},
	);
});

void test("readClaudeCodeCredentials reads bare fields (no claudeAiOauth wrapper)", async () => {
	const blob = JSON.stringify({
		accessToken: "bare-at",
		refreshToken: "bare-rt",
		expiresAt: Date.now() + 3600_000,
	});
	await withEnv(
		"CLAUDE_CONFIG_DIR",
		credentialsDir("claude-bare-", blob),
		() => {
			const session = readClaudeCodeCredentials();
			assert.ok(session !== undefined, "bare fields are accepted too");
			assert.equal(session.accessToken, "bare-at");
			return Promise.resolve();
		},
	);
});

void test("login(claude): credentials found → instant import, session persisted", async () => {
	await inIsolatedHome(async () => {
		installCredentials(FAKE_SESSION);
		const controller = makeController();
		const { authorizeUrl } = await controller.login("claude", undefined);
		assert.equal(authorizeUrl, "", "the import path opens no browser");

		const [saved] = await listAccounts("claude");
		assert.equal(saved?.session.accessToken, FAKE_SESSION.accessToken);
		assert.equal(saved?.session.keychainBound, true);
		assert.equal((await controller.status("claude")).accounts.length, 1);
	});
});

void test("login(claude): the shipped controller reads the credential store by default", async () => {
	await inIsolatedHome(async () => {
		const dir = credentialsDir("claude-default-", VALID_BLOB);
		await withEnv("CLAUDE_CONFIG_DIR", dir, async () => {
			const controller = makeController();
			const { authorizeUrl } = await controller.login("claude", undefined);
			assert.equal(
				authorizeUrl,
				"",
				"the default reader found the credentials file",
			);
			assert.equal(
				(await listAccounts("claude"))[0]?.session.accessToken,
				"test-access-token",
			);
		});
	});
});

void test("login(claude): credentials absent → OAuth fallback with Claude Code parameters", async () => {
	await inIsolatedHome(async () => {
		const controller = makeController();
		try {
			const { authorizeUrl } = await controller.login("claude", undefined);
			assert.ok(
				authorizeUrl.length > 0,
				"the fallback returns an authorize URL",
			);

			const url = new URL(authorizeUrl);
			assert.equal(`${url.origin}${url.pathname}`, CLAUDE_AUTHORIZE_URL);

			const params = url.searchParams;
			assert.equal(params.get("code"), "true");
			assert.equal(params.get("client_id"), CLAUDE_CLIENT_ID);
			assert.equal(params.get("response_type"), "code");
			assert.equal(params.get("scope"), CLAUDE_SCOPE);
			assert.equal(params.get("code_challenge_method"), "S256");
			assert.ok(params.get("code_challenge"), "PKCE challenge present");

			const redirectUri = new URL(params.get("redirect_uri") ?? "");
			assert.equal(redirectUri.protocol, "http:");
			assert.equal(redirectUri.hostname, "localhost");
			assert.ok(
				Number(redirectUri.port) > 0,
				"the redirect URI carries the listening port",
			);
			assert.equal(redirectUri.pathname, CLAUDE_CALLBACK_PATH);

			assert.ok(
				(params.get("state") ?? "").length >= 43,
				"state carries at least 32 bytes of entropy",
			);
		} finally {
			await controller.cancel("claude");
		}
	});
});

void test("login(codex): status stays busy through the token exchange so the Settings page keeps polling", async (t) => {
	await inIsolatedHome(async () => {
		const held = holdTokenEndpoint(t, CODEX_TOKEN_URL);
		let holdVersion = false;
		const readingVersion = Promise.withResolvers<void>();
		const versionGate = Promise.withResolvers<void>();
		const persisted = Promise.withResolvers<void>();
		const flows = new OAuthFlowManager();
		const controller = makeController(flows, {
			onAuthChanged: () => persisted.resolve(),
			codex: async () => {
				if (holdVersion) {
					readingVersion.resolve();
					await versionGate.promise;
				}
				return undefined;
			},
		});
		try {
			const { authorizeUrl } = await controller.login("codex", undefined);
			const attempt = flows.pending("codex");
			assert.ok(attempt !== undefined);
			assert.equal(
				(await controller.status("codex")).busy,
				true,
				"busy while waiting for the code",
			);

			attempt.manual(
				`${attempt.redirectUri}?code=abc&state=${new URL(authorizeUrl).searchParams.get("state") ?? ""}`,
			);
			await held.requested;
			assert.equal(
				flows.isBusy("codex"),
				false,
				"the flow manager has already let go of the attempt",
			);
			assert.equal(held.fetch.mock.callCount(), 1, "the exchange is running");
			const during = await controller.status("codex");
			assert.equal(
				during.busy,
				true,
				"the exchange window still reads as busy",
			);
			assert.equal(during.accounts.length, 0);

			holdVersion = true;
			const pendingStatus = controller.status("codex");
			await readingVersion.promise;
			const claims = {
				email: "me@example.com",
				"https://api.openai.com/auth": { chatgpt_account_id: "acct-1" },
			};
			held.response.resolve(
				Response.json({
					access_token: "at",
					refresh_token: "rt",
					expires_in: 3600,
					id_token: `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`,
				}),
			);
			await persisted.promise;
			versionGate.resolve();
			const after = await pendingStatus;
			assert.equal(after.busy, false, "settled once the session is stored");
			assert.equal(after.accounts.length, 1);
			assert.equal(after.accounts[0]?.account, "me@example.com");
		} finally {
			versionGate.resolve();
			await controller.cancel("codex");
		}
	});
});

void test("login(claude): a later import cancels the OAuth attempt left in flight", async () => {
	await inIsolatedHome(async () => {
		const flows = new OAuthFlowManager();
		const controller = makeController(flows);

		try {
			const { authorizeUrl } = await controller.login("claude", undefined);
			assert.ok(authorizeUrl.length > 0);
			assert.equal(flows.isBusy("claude"), true, "an attempt is in flight");

			installCredentials(FAKE_SESSION);
			const second = await controller.login("claude", undefined);

			assert.equal(second.authorizeUrl, "", "the second click imports");
			assert.equal(
				flows.isBusy("claude"),
				false,
				"the stale attempt was cancelled",
			);
			assert.equal(flows.pending("claude"), undefined);
			assert.equal(
				(await controller.status("claude")).busy,
				false,
				"the Settings card leaves the busy state",
			);
			assert.equal(
				(await listAccounts("claude"))[0]?.session.accessToken,
				FAKE_SESSION.accessToken,
			);
		} finally {
			await controller.cancel("claude");
		}
	});
});

function holdTokenEndpoint(t: TestContext, tokenUrl: string) {
	const requested = Promise.withResolvers<void>();
	const response = Promise.withResolvers<Response>();
	const fetch = t.mock.method(
		globalThis,
		"fetch",
		async (input: RequestInfo | URL) => {
			const url = requestUrl(input);
			if (url !== tokenUrl) {
				return new Response("not found", { status: 404 });
			}
			requested.resolve();
			return response.promise;
		},
	);
	return { requested: requested.promise, response, fetch };
}

async function deliverCallback(t: TestContext, authorizeUrl: string) {
	const real = globalThis.fetch;
	const params = new URL(authorizeUrl).searchParams;
	const held = holdTokenEndpoint(t, CLAUDE_TOKEN_URL);
	const callback = new URL(params.get("redirect_uri") ?? "");
	callback.searchParams.set("code", "callback-code");
	callback.searchParams.set("state", params.get("state") ?? "");
	const response = await real(callback);
	assert.equal(response.status, 200, "the callback server accepted the code");
	await response.text();
	await held.requested;
	return async (outcome: "token" | "network-failure") => {
		if (outcome === "network-failure") {
			held.response.reject(new TypeError("fetch failed"));
		} else {
			held.response.resolve(
				Response.json({
					access_token: "old-oauth",
					refresh_token: "old-oauth-rt",
					expires_in: 3600,
					scope: CLAUDE_SCOPE,
				}),
			);
		}
		await setImmediate();
		if (outcome === "token") {
			const profile = held.fetch.mock.calls.find(
				({ arguments: [url] }) => requestUrl(url) === CLAUDE_PROFILE_URL,
			);
			assert.equal(
				new Headers(profile?.arguments[1]?.headers).get("authorization"),
				"Bearer old-oauth",
			);
		}
		await serialize(authFilePath(), async () => undefined);
	};
}

void test("login(claude): an import beats a token exchange that is still running", async (t) => {
	await inIsolatedHome(async () => {
		const flows = new OAuthFlowManager();
		const controller = makeController(flows);
		const { authorizeUrl } = await controller.login("claude", undefined);
		const finish = await deliverCallback(t, authorizeUrl);
		assert.equal(
			flows.pending("claude"),
			undefined,
			"the attempt left the pending map",
		);
		assert.equal((await controller.status("claude")).busy, false);

		installCredentials({ ...FAKE_SESSION, accessToken: "imported-cli" });
		await controller.login("claude", undefined);
		assert.equal(
			(await listAccounts("claude"))[0]?.session.accessToken,
			"imported-cli",
		);

		await finish("token");
		assert.deepEqual(
			(await listAccounts("claude")).map(({ session }) => session.accessToken),
			["imported-cli"],
			"the superseded exchange neither replaced nor added an account",
		);
	});
});

void test("login(claude): an import beats a token exchange that then fails", async (t) => {
	await inIsolatedHome(async () => {
		const flows = new OAuthFlowManager();
		const controller = makeController(flows);
		const { authorizeUrl } = await controller.login("claude", undefined);
		const finish = await deliverCallback(t, authorizeUrl);
		installCredentials({ ...FAKE_SESSION, accessToken: "imported-cli" });
		await controller.login("claude", undefined);

		await finish("network-failure");
		const status = await controller.status("claude");
		assert.equal(
			status.accounts.length,
			1,
			"the imported session is still the stored one",
		);
		assert.equal(
			(await listAccounts("claude"))[0]?.session.accessToken,
			"imported-cli",
		);
		assert.equal(
			status.detail,
			undefined,
			"the superseded failure stayed off the status",
		);
	});
});

void test("login(claude): a logout beats a token exchange that is still running", async (t) => {
	await inIsolatedHome(async () => {
		const flows = new OAuthFlowManager();
		const controller = makeController(flows);
		const { authorizeUrl } = await controller.login("claude", undefined);
		const finish = await deliverCallback(t, authorizeUrl);
		await controller.logout("claude", accountKeyOf("claude", FAKE_SESSION));
		assert.equal(
			(await listAccounts("claude")).length,
			0,
			"the logout cleared the store",
		);

		await finish("token");
		assert.equal(
			(await listAccounts("claude")).length,
			0,
			"the superseded exchange did not restore the session",
		);
		assert.equal((await controller.status("claude")).accounts.length, 0);
	});
});

void test("claude: an import and a logout fired together settle in call order", async () => {
	await inIsolatedHome(async () => {
		installCredentials({ ...FAKE_SESSION, accessToken: "imported-cli" });
		const controller = makeController();
		const importing = controller.login("claude", undefined);
		const loggingOut = controller.logout(
			"claude",
			accountKeyOf("claude", FAKE_SESSION),
		);
		await Promise.all([importing, loggingOut]);
		assert.equal(
			(await listAccounts("claude")).length,
			0,
			"the logout was the later call, so it wins",
		);
	});
});

/**
 * テスト用の llm と接続ホストでプラグインをマウントし、RPC ハンドラーを返す
 */
async function mountPlugin(t: TestContext): Promise<ConnectionRpcHandler> {
	const ctx = new Context();
	ctx.provide("llm", {
		registerAdapter: () => Object.assign(noop, { replace: noop }),
	});
	const fake = createFakeConnection();
	ctx.provide("connection", fake.connection);
	const runtime = ctx.plugin(plugin, {
		providers: ["codex"],
		codexClientVersion: "0.157.1",
	});
	t.after(() => runtime.dispose());
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.ok(fake.registered(), "the subscriptions-auth routes were registered");
	return fake.handler;
}

function signal(): AbortSignal {
	return new AbortController().signal;
}

interface StatusValue {
	providers: Record<string, { accounts: unknown[]; busy: boolean }>;
}

/**
 * RPC の成功結果から値を取り出す
 *
 * RPC が失敗した場合はそのエラーでテストを失敗させる
 */
function okValue<T>(result: ConnectionRpcResult<unknown>, what: string): T {
	assert.ok(result.ok, `${what}: ${result.ok ? "" : result.error.message}`);
	return result.value as T;
}

void test("auth RPC: status / login / cancel round trip", async (t) => {
	await inIsolatedHome(async () => {
		const handler = await mountPlugin(t);

		const before = okValue<StatusValue>(
			await handler("status", {}, signal()),
			"status",
		);
		const codexBefore = before.providers.codex;
		assert.ok(codexBefore, "status reports the codex provider");
		assert.equal(codexBefore.accounts.length, 0);
		assert.equal(codexBefore.busy, false);

		try {
			const login = okValue<{ authorizeUrl: string }>(
				await handler("login", { provider: "codex" }, signal()),
				"login",
			);
			assert.ok(
				login.authorizeUrl.startsWith("https://"),
				"login returns an authorize URL",
			);

			const during = okValue<StatusValue>(
				await handler("status", {}, signal()),
				"status while busy",
			);
			const codexDuring = during.providers.codex;
			assert.ok(codexDuring, "status reports the codex provider while busy");
			assert.equal(codexDuring.busy, true);
		} finally {
			okValue(
				await handler("cancel", { provider: "codex" }, signal()),
				"cancel",
			);
		}

		const after = okValue<StatusValue>(
			await handler("status", {}, signal()),
			"status after cancel",
		);
		const codexAfter = after.providers.codex;
		assert.ok(codexAfter, "status reports the codex provider after cancel");
		assert.equal(codexAfter.busy, false);
	});
});

void test("auth RPC: an unknown provider is rejected, not dispatched", async (t) => {
	await inIsolatedHome(async () => {
		const handler = await mountPlugin(t);
		const result = await handler("login", { provider: "gemini" }, signal());
		assert.equal(result.ok, false);
		if (!result.ok) {
			assert.equal(result.error.code, "bad-request");
		}
	});
});

void test("login(antigravity): no client configuration opens the Google PKCE authorization flow", async () => {
	await inIsolatedHome(() =>
		withEnv("ANTIGRAVITY_CLIENT_ID", "", () =>
			withEnv("ANTIGRAVITY_CLIENT_SECRET", "", async () => {
				const preferences = new ProviderSettingsStore();
				const controller = makeController(undefined, { preferences });
				await assert.rejects(
					controller.login("antigravity", undefined),
					/disabled/,
				);
				await preferences.setProviderEnabled("antigravity", true);
				try {
					const { authorizeUrl } = await controller.login(
						"antigravity",
						undefined,
					);
					const url = new URL(authorizeUrl);
					assert.equal(
						url.origin + url.pathname,
						"https://accounts.google.com/o/oauth2/v2/auth",
					);
					assert.match(
						url.searchParams.get("client_id") ?? "",
						/\.apps\.googleusercontent\.com$/,
					);
					assert.equal(url.searchParams.get("code_challenge_method"), "S256");
					assert.equal(url.searchParams.get("access_type"), "offline");
					assert.ok((url.searchParams.get("state") ?? "").length >= 43);
					assert.equal(
						new URL(
							defined(
								url.searchParams.get("redirect_uri"),
								"url.searchParams.get('redirect_uri') is missing",
							),
						).pathname,
						"/oauth-callback",
					);
					assert.equal(url.searchParams.has("client_secret"), false);
				} finally {
					await controller.cancel("antigravity");
				}
			}),
		),
	);
});
