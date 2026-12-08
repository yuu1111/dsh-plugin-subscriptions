import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, type TestContext, test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { accountKeyOf } from "../../src/auth/account-resolve.js";
import { readClaudeCodeCredentials } from "../../src/auth/claude-code-creds.js";
import { SubscriptionsAuthController } from "../../src/auth/controller.js";
import { DeviceFlowManager } from "../../src/auth/device-flow.js";
import { OAuthFlowManager } from "../../src/auth/oauth-flow.js";
import type { SubscriptionsRpcHandler as ConnectionRpcHandler } from "../../src/auth/rpc-types.js";
import type {
	ClaudeSession,
	StoredSession,
} from "../../src/auth/session-types.js";
import { listAccounts } from "../../src/auth/store.js";
import { authFilePath } from "../../src/auth/store-read.js";
import type { RpcResult } from "../../src/core/compat.js";
import { defined } from "../../src/core/defined.js";
import { noop } from "../../src/core/noop.js";
import * as plugin from "../../src/index.js";
import {
	CLAUDE_AUTHORIZE_URL,
	CLAUDE_CALLBACK_PATH,
	CLAUDE_CLIENT_ID,
	CLAUDE_SCOPE,
	CLAUDE_TOKEN_URL,
} from "../../src/providers/claude/constants.js";
import { createFakeConnection } from "../support/fake-connection.js";

const TEMP_DIRS: string[] = [];

/** A temp directory removed when the file finishes, fake tokens and all. */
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

/** Restore an environment variable, keeping "unset" distinct from "empty". */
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
 * Run inside a private harness home. The override is scoped to the call, not
 * to the process, because the specs share one process and the aggregate run
 * imports this file after others that set their own home.
 */
async function inIsolatedHome<T>(run: () => Promise<T>): Promise<T> {
	const home = tempDir("login-spec-dsh-");
	return withEnv("DSH_HOME", home, async () => {
		assert.ok(
			authFilePath().startsWith(home),
			"the session store resolves inside the temp home",
		);
		return run();
	});
}

/**
 * Whether this machine answers credential reads from the macOS Keychain. When
 * it does, no `CLAUDE_CONFIG_DIR` fixture can be observed, so the file-parsing
 * tests are skipped outright — reporting them as passed would be a lie.
 */
const keychainAnswers = ((): boolean => {
	const saved = process.env.CLAUDE_CONFIG_DIR;
	process.env.CLAUDE_CONFIG_DIR = tempDir("claude-probe-");
	try {
		return readClaudeCodeCredentials() !== undefined;
	} finally {
		restoreEnv("CLAUDE_CONFIG_DIR", saved);
	}
})();

const needsFileStore: { skip?: string } = keychainAnswers
	? {
			skip: "a Claude Code Keychain entry shadows the credentials file on this machine",
		}
	: {};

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

/** A controller with no LLM/RPC wiring: enough to drive `login` and `status`. */
function makeController(
	readClaudeCreds: () => ClaudeSession | undefined,
	flows = new OAuthFlowManager(),
) {
	return new SubscriptionsAuthController(
		flows,
		new DeviceFlowManager(),
		noop,
		() => undefined,
		{},
		readClaudeCreds,
	);
}

/** A credentials directory holding one blob, cleaned up with the rest. */
function credentialsDir(prefix: string, blob: string): string {
	const dir = tempDir(prefix);
	writeFileSync(join(dir, ".credentials.json"), blob, { mode: 0o600 });
	return dir;
}

void test("status reports the CLI version a route presents, only where one is wired", () =>
	inIsolatedHome(async () => {
		const controller = new SubscriptionsAuthController(
			new OAuthFlowManager(),
			new DeviceFlowManager(),
			noop,
			() => undefined,
			{},
			() => undefined,
			undefined,
			{},
			{ codex: async () => ({ version: "0.157.1", source: "npm" }) },
		);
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

void test(
	"readClaudeCodeCredentials returns session from .credentials.json",
	needsFileStore,
	async () => {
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
	},
);

void test(
	"readClaudeCodeCredentials returns undefined when no credentials file",
	needsFileStore,
	async () => {
		await withEnv("CLAUDE_CONFIG_DIR", tempDir("claude-empty-"), () => {
			assert.equal(readClaudeCodeCredentials(), undefined);
			return Promise.resolve();
		});
	},
);

void test(
	"readClaudeCodeCredentials returns undefined for malformed JSON",
	needsFileStore,
	async () => {
		await withEnv(
			"CLAUDE_CONFIG_DIR",
			credentialsDir("claude-bad-", "{not valid json!!!"),
			() => {
				assert.equal(readClaudeCodeCredentials(), undefined);
				return Promise.resolve();
			},
		);
	},
);

void test(
	"readClaudeCodeCredentials returns undefined for incomplete credentials",
	needsFileStore,
	async () => {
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
	},
);

void test(
	"readClaudeCodeCredentials returns undefined for EMPTY-string credentials",
	needsFileStore,
	async () => {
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
	},
);

void test(
	"readClaudeCodeCredentials reads bare fields (no claudeAiOauth wrapper)",
	needsFileStore,
	async () => {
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
	},
);

void test("login(claude): credentials found → instant import, session persisted", async () => {
	await inIsolatedHome(async () => {
		const controller = makeController(() => FAKE_SESSION);
		const { authorizeUrl } = await controller.login("claude");
		assert.equal(authorizeUrl, "", "the import path opens no browser");

		assert.equal(
			(await listAccounts("claude"))[0]?.session.accessToken,
			FAKE_SESSION.accessToken,
		);
		assert.equal((await controller.status("claude")).accounts.length, 1);
	});
});

void test(
	"login(claude): the shipped controller reads the credential store by default",
	needsFileStore,
	async () => {
		await inIsolatedHome(async () => {
			const dir = credentialsDir("claude-default-", VALID_BLOB);
			await withEnv("CLAUDE_CONFIG_DIR", dir, async () => {
				const controller = new SubscriptionsAuthController(
					new OAuthFlowManager(),
					new DeviceFlowManager(),
					noop,
					() => undefined,
				);
				const { authorizeUrl } = await controller.login("claude");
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
	},
);

void test("login(claude): credentials absent → OAuth fallback with Claude Code parameters", async () => {
	await inIsolatedHome(async () => {
		const controller = makeController(() => undefined);
		try {
			const { authorizeUrl } = await controller.login("claude");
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

void test("login(codex): status stays busy through the token exchange so the Settings page keeps polling", async () => {
	await inIsolatedHome(async () => {
		let releaseExchange: ((session: StoredSession) => void) | undefined;
		let exchanged = 0;

		class Probe extends SubscriptionsAuthController {
			protected override exchange(): Promise<StoredSession> {
				exchanged += 1;
				return new Promise((resolve) => {
					releaseExchange = resolve;
				});
			}
		}

		let holdVersion = false;
		let versionStarted!: () => void;
		let releaseVersion!: () => void;
		let persisted!: () => void;
		const readingVersion = new Promise<void>((resolve) => {
			versionStarted = resolve;
		});
		const versionGate = new Promise<void>((resolve) => {
			releaseVersion = resolve;
		});
		const persistenceComplete = new Promise<void>((resolve) => {
			persisted = resolve;
		});
		const flows = new OAuthFlowManager();
		const controller = new Probe(
			flows,
			new DeviceFlowManager(),
			() => persisted(),
			() => undefined,
			{},
			() => undefined,
			undefined,
			{},
			{
				codex: async () => {
					if (holdVersion) {
						versionStarted();
						await versionGate;
					}
					return undefined;
				},
			},
		);
		try {
			const { authorizeUrl } = await controller.login("codex");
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
			await new Promise((resolve) => setImmediate(resolve));
			assert.equal(
				flows.isBusy("codex"),
				false,
				"the flow manager has already let go of the attempt",
			);
			assert.equal(exchanged, 1, "the exchange is running");
			const during = await controller.status("codex");
			assert.equal(
				during.busy,
				true,
				"the exchange window still reads as busy",
			);
			assert.equal(during.accounts.length, 0);

			holdVersion = true;
			const pendingStatus = controller.status("codex");
			await readingVersion;
			releaseExchange?.({
				accessToken: "at",
				refreshToken: "rt",
				expiresAt: Date.now() + 3600_000,
				accountId: "acct-1",
				emailAddress: "me@example.com",
			} as StoredSession);
			await persistenceComplete;
			releaseVersion();
			const after = await pendingStatus;
			assert.equal(after.busy, false, "settled once the session is stored");
			assert.equal(after.accounts.length, 1);
			assert.equal(after.accounts[0]?.account, "me@example.com");
		} finally {
			releaseVersion();
			await controller.cancel("codex");
		}
	});
});

void test("login(claude): a later import cancels the OAuth attempt left in flight", async () => {
	await inIsolatedHome(async () => {
		let credentials: ClaudeSession | undefined;
		const flows = new OAuthFlowManager();
		const controller = makeController(() => credentials, flows);

		try {
			const { authorizeUrl } = await controller.login("claude");
			assert.ok(authorizeUrl.length > 0);
			assert.equal(flows.isBusy("claude"), true, "an attempt is in flight");

			credentials = FAKE_SESSION;
			const second = await controller.login("claude");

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

/** How a held token request ends once it is released. */
type ExchangeOutcome = "token" | "network-failure";

/** A Claude token endpoint that answers only when `release()` is called. */
interface HeldTokenEndpoint {
	readonly requested: Promise<void>;
	release(): void;
	restore(): void;
}

/**
 * Hold the Claude token endpoint open. Only that URL is served; the profile
 * lookup that follows a successful exchange is best-effort and tolerates the
 * 404, so no network is touched either way.
 *
 * @param accessToken - the access token the held response finally carries.
 * @param outcome - what the release produces: the token, or the network
 *   failure a token exchange hits when the connection drops mid-flight.
 */
function holdTokenEndpoint(
	accessToken: string,
	outcome: ExchangeOutcome = "token",
): HeldTokenEndpoint {
	const real = globalThis.fetch;
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let requested!: () => void;
	const seen = new Promise<void>((resolve) => {
		requested = resolve;
	});
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = input instanceof Request ? input.url : String(input);
		if (url !== CLAUDE_TOKEN_URL) {
			return new Response("not found", { status: 404 });
		}
		requested();
		await gate;
		if (outcome === "network-failure") {
			throw new TypeError("fetch failed");
		}
		return Response.json({
			access_token: accessToken,
			refresh_token: `${accessToken}-rt`,
			expires_in: 3600,
			scope: CLAUDE_SCOPE,
		});
	}) as typeof fetch;
	return {
		requested: seen,
		release,
		restore: () => {
			globalThis.fetch = real;
		},
	};
}

/**
 * Drive one OAuth attempt up to the point where its code has arrived but the
 * token exchange is still running — the window in which the attempt is gone
 * from the flow manager's pending map and nothing can cancel it any more.
 *
 * @param authorizeUrl - the URL `login('claude')` returned.
 * @param accessToken - the token the delayed exchange will produce.
 * @param outcome - how that exchange ends once the endpoint is released.
 * @returns the held endpoint, to be released once the racing actor has run.
 */
async function deliverCallback(
	authorizeUrl: string,
	accessToken: string,
	outcome: ExchangeOutcome = "token",
): Promise<HeldTokenEndpoint> {
	const real = globalThis.fetch;
	const params = new URL(authorizeUrl).searchParams;
	const held = holdTokenEndpoint(accessToken, outcome);
	const callback = new URL(params.get("redirect_uri") ?? "");
	callback.searchParams.set("code", "callback-code");
	callback.searchParams.set("state", params.get("state") ?? "");
	const response = await real(callback);
	assert.equal(response.status, 200, "the callback server accepted the code");
	await response.text();
	await held.requested;
	return held;
}

void test("login(claude): an import beats a token exchange that is still running", async () => {
	await inIsolatedHome(async () => {
		let credentials: ClaudeSession | undefined;
		const flows = new OAuthFlowManager();
		const controller = makeController(() => credentials, flows);
		const { authorizeUrl } = await controller.login("claude");
		const held = await deliverCallback(authorizeUrl, "old-oauth");
		try {
			assert.equal(
				flows.pending("claude"),
				undefined,
				"the attempt left the pending map",
			);
			assert.equal((await controller.status("claude")).busy, false);

			credentials = { ...FAKE_SESSION, accessToken: "imported-cli" };
			await controller.login("claude");
			assert.equal(
				(await listAccounts("claude"))[0]?.session.accessToken,
				"imported-cli",
			);

			held.release();
			await controller.settled("claude");
			assert.equal(
				(await listAccounts("claude"))[0]?.session.accessToken,
				"imported-cli",
				"the superseded exchange did not overwrite the imported session",
			);
		} finally {
			held.restore();
		}
	});
});

void test("login(claude): an import beats a token exchange that then fails", async () => {
	await inIsolatedHome(async () => {
		let credentials: ClaudeSession | undefined;
		const flows = new OAuthFlowManager();
		const controller = makeController(() => credentials, flows);
		const { authorizeUrl } = await controller.login("claude");
		const held = await deliverCallback(
			authorizeUrl,
			"old-oauth",
			"network-failure",
		);
		try {
			credentials = { ...FAKE_SESSION, accessToken: "imported-cli" };
			await controller.login("claude");

			held.release();
			await controller.settled("claude");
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
		} finally {
			held.restore();
		}
	});
});

void test("login(claude): a logout beats a token exchange that is still running", async () => {
	await inIsolatedHome(async () => {
		const flows = new OAuthFlowManager();
		const controller = makeController(() => undefined, flows);
		const { authorizeUrl } = await controller.login("claude");
		const held = await deliverCallback(authorizeUrl, "old-oauth");
		try {
			await controller.logout("claude", accountKeyOf("claude", FAKE_SESSION));
			assert.equal(
				(await listAccounts("claude")).length,
				0,
				"the logout cleared the store",
			);

			held.release();
			await controller.settled("claude");
			assert.equal(
				(await listAccounts("claude")).length,
				0,
				"the superseded exchange did not restore the session",
			);
			assert.equal((await controller.status("claude")).accounts.length, 0);
		} finally {
			held.restore();
		}
	});
});

void test("claude: an import and a logout fired together settle in call order", async () => {
	await inIsolatedHome(async () => {
		const controller = makeController(() => ({
			...FAKE_SESSION,
			accessToken: "imported-cli",
		}));
		const importing = controller.login("claude");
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

/** Mount the plugin with a fake llm/connection host; return the RPC handler. */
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

/** Unwrap a successful RPC result, failing the test with its error otherwise. */
function okValue<T>(result: RpcResult<unknown>, what: string): T {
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
				const controller = makeController(() => undefined);
				try {
					const { authorizeUrl } = await controller.login("antigravity");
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
