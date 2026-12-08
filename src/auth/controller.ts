import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
	AttachmentStore,
	ImageAttachmentRef,
} from "@deepseek-ai/dsh-attachment";
import { errorChain } from "@deepseek-ai/dsh-llm";
import type { Config } from "../config.js";
import type { ProviderId } from "../core/provider-id.js";
import type { ProviderUsage } from "../core/usage-types.js";
import { resolveAntigravityOAuthConfig } from "../providers/antigravity/config.js";
import {
	antigravityFlow,
	exchangeAntigravityCode,
} from "../providers/antigravity/oauth.js";
import type { CliVersion } from "../providers/base/npm-cli-version.js";
import { claudeFlow, exchangeClaudeCode } from "../providers/claude/oauth.js";
import { codexFlow, exchangeCodexCode } from "../providers/codex/oauth.js";
import type { ResetRedemption } from "../providers/codex/reset-redemption.js";
import {
	completeCopilotLogin,
	copilotDeviceFlow,
} from "../providers/copilot/oauth.js";
import { exchangeGrokCode, grokFlow } from "../providers/grok/oauth.js";
import type { PoolUsageTracker } from "../providers/pool/usage.js";
import { videosDirectory } from "../tools/video-generate.js";
import type { UsageFetchers } from "../usage/snapshot-hook.js";
import { accountKeyOf } from "./account-resolve.js";
import { accountOf, planOf } from "./accounts.js";
import { readClaudeCodeCredentials } from "./claude-code-creds.js";
import type { DeviceAttempt, DeviceFlowManager } from "./device-flow.js";
import type { FlowSpec, OAuthAttempt, OAuthFlowManager } from "./oauth-flow.js";
import { BadRequest } from "./rpc-errors.js";
import type {
	AuthController,
	ImageBytesResult,
	LoginMethod,
	ProviderStatus,
	VideoBytesResult,
} from "./rpc-types.js";
import type { ClaudeSession, StoredSession } from "./session-types.js";
import {
	deleteAccountSession,
	listAccounts,
	saveAccountSession,
	setDefaultAccount,
} from "./store.js";

/**
 * Auth operations behind the `/subscriptions-auth` RPC channel: start/complete
 * OAuth attempts in the background, feed pasted codes, cancel, log out, and
 * answer usage lookups.
 *
 * @internal Exported for tests only; not part of the plugin's public surface.
 */
export class SubscriptionsAuthController implements AuthController {
	// Last login failure per provider, surfaced as `detail` until the next success.
	private lastError = new Map<ProviderId, string>();

	// Logins per provider whose attempt has left its flow manager (the code
	// arrived, or the device poll settled) but whose token exchange + persist
	// is still running. In that window the flow manager says busy=false while
	// no session exists yet (loggedIn=false); the Settings page polls only
	// while busy, so without counting it the card would stop at "not logged
	// in" one tick before the session lands and never refresh on its own. A
	// count rather than a set: a superseded attempt finishing late must not
	// clear the window of the attempt that replaced it.
	private finalizing = new Map<ProviderId, number>();

	private beginFinalizing(provider: ProviderId): void {
		this.finalizing.set(provider, (this.finalizing.get(provider) ?? 0) + 1);
	}

	private endFinalizing(provider: ProviderId): void {
		const left = (this.finalizing.get(provider) ?? 1) - 1;
		if (left <= 0) {
			this.finalizing.delete(provider);
		} else {
			this.finalizing.set(provider, left);
		}
	}

	// In-flight OAuth completions, one per provider at most.
	private completions = new Map<ProviderId, Promise<void>>();

	// Per-provider claim counter. Everything that takes ownership of a
	// provider's session — starting a login, importing Claude Code credentials,
	// cancelling, logging out — bumps it, and a session write carrying an older
	// number has been superseded and is dropped.
	//
	// The counter is what makes a late OAuth completion safe: an attempt leaves
	// `OAuthFlowManager`'s pending map the moment its callback delivers the
	// code, while the token exchange that follows can still run for seconds. For
	// that whole window `pending(provider)?.cancel()` is a no-op, so ownership
	// cannot be read off the flow manager.
	private claims = new Map<ProviderId, number>();

	constructor(
		private readonly flows: OAuthFlowManager,
		// Device-flow attempts (copilot); polled in the background like the loopback flows.
		private readonly deviceFlows: DeviceFlowManager,
		// Announces an auth-state change so catalog readers re-query (fires `llm/adapters-updated`).
		private readonly onAuthChanged: (
			provider: ProviderId,
			account?: string,
		) => void,
		// Lazy attachment-store lookup for the `image` endpoint.
		private readonly resolveAttachments: () => AttachmentStore | undefined,
		// Usage lookups for providers that expose a usage endpoint.
		private readonly usageFetchers: UsageFetchers = {},
		// Reads the Claude Code session from its own store. Constructor-injected so
		// tests can drive both login paths without a real credential store; the
		// plugin itself always uses the default.
		private readonly readClaudeCreds: () =>
			| ClaudeSession
			| undefined = readClaudeCodeCredentials,
		// The pool's usage cache, when the pool is enabled. Routing `usage`
		// through it (instead of the raw fetcher) means the Settings page shares
		// the same negative cache as `quota_aware` selection — reopening the
		// page can no longer re-hit an endpoint that is still cooling down from
		// a 429.
		private readonly poolUsage?: PoolUsageTracker,
		// Antigravity OAuth/runtime configuration.
		private readonly antigravityConfig: Config["antigravity"] = {},
		// The CLI version each route presents, shown beside the provider in Settings.
		private readonly clientVersions: Partial<
			Record<ProviderId, () => Promise<CliVersion | undefined>>
		> = {},
		private readonly resetRedemption?: ResetRedemption,
		// Runs on a manual (forced) usage refresh of one account. The plugin
		// clears that account's pool cooldowns here: the Settings "Refresh"
		// button is the user's "retry now" — a stale cooldown left by a transient
		// failure must not outlive an explicit re-check (issue #139).
		private readonly onUsageForced?: (
			provider: ProviderId,
			account: string,
		) => void,
		// Opt-in provider gate (Antigravity defaults to disabled); false blocks login and usage calls.
		private readonly providerEnabled: (provider: ProviderId) => boolean = () =>
			true,
	) {}

	prepareReset(account: string, signal: AbortSignal) {
		if (!this.resetRedemption) {
			throw new BadRequest("Reset redemption unavailable");
		}
		return this.resetRedemption.prepare(
			account,
			AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
		);
	}

	async consumeReset(
		account: string,
		ticket: string,
		signal: AbortSignal,
	): Promise<void> {
		if (!this.resetRedemption) {
			throw new BadRequest("Reset redemption unavailable");
		}
		await this.resetRedemption.redeem(
			account,
			ticket,
			AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
		);
	}

	usage(
		provider: ProviderId,
		account: string,
		signal: AbortSignal,
		force = false,
	): Promise<ProviderUsage> {
		if (!this.providerEnabled(provider)) {
			return Promise.resolve({ supported: false });
		}
		if (force) {
			this.onUsageForced?.(provider, account);
		}
		const fetcher = this.usageFetchers[provider];
		if (fetcher === undefined) {
			return Promise.resolve({ supported: false });
		}
		if (this.poolUsage === undefined) {
			return fetcher(account, signal).then((snapshot) => {
				const fetchedAt = Date.now();
				return { ...snapshot, fetchedAt, staleAt: fetchedAt + 5 * 60_000 };
			});
		}
		return this.poolUsage.displaySnapshotFor(provider, account, force);
	}

	async readImage(
		ref: ImageAttachmentRef,
		signal: AbortSignal,
	): Promise<ImageBytesResult> {
		const attachments = this.resolveAttachments();
		if (attachments === undefined) {
			throw new Error(
				"no attachment service is mounted; generated-image bytes are unavailable",
			);
		}
		const stored = await attachments.readImage(ref, signal);
		return {
			mediaType: stored.ref.mediaType,
			dataBase64: Buffer.from(stored.data).toString("base64"),
		};
	}

	async readVideo(
		name: string,
		signal: AbortSignal,
	): Promise<VideoBytesResult> {
		// The RPC layer validated `name` down to a bare file name, so this join
		// cannot escape the videos directory.
		const data = await readFile(join(videosDirectory(), name), { signal });
		return { mediaType: "video/mp4", dataBase64: data.toString("base64") };
	}

	async status(provider: ProviderId): Promise<ProviderStatus> {
		// Reading accounts before version resolution can pair a stale snapshot with an already completed login.
		const clientVersion = await this.clientVersions[provider]?.();
		const busy =
			this.flows.isBusy(provider) ||
			this.deviceFlows.isBusy(provider) ||
			this.finalizing.has(provider);
		const entries = await listAccounts(provider);
		const detail = this.lastError.get(provider);
		return {
			busy,
			accounts: entries.map(({ key, session }, index) => {
				const account = accountOf(provider, session);
				const plan = planOf(provider, session);
				return {
					key,
					isDefault: index === 0,
					expiresAt: session.expiresAt,
					...(account === undefined ? {} : { account }),
					...(plan === undefined ? {} : { plan }),
				};
			}),
			...(detail === undefined ? {} : { detail }),
			...(clientVersion === undefined ? {} : { clientVersion }),
		};
	}

	async login(
		provider: ProviderId,
		method?: LoginMethod,
	): Promise<{ authorizeUrl: string; userCode?: string }> {
		if (!this.providerEnabled(provider)) {
			throw new BadRequest(
				`provider ${provider} is disabled; enable it manually in Settings > Subscriptions first`,
			);
		}
		if (provider === "claude" && method !== "oauth") {
			const imported = this.readClaudeCreds();
			if (imported !== undefined) {
				// An OAuth attempt may be in flight from an earlier click — the user
				// logged in through the CLI meanwhile. Claiming supersedes it whether
				// it is still waiting for its code or already exchanging one; the
				// cancel on top of that frees the listener, so `busy` clears and the
				// still-open browser tab cannot finish the flow.
				this.claim("claude");
				this.flows.pending("claude")?.cancel();
				// Keychain imports are bound: only they sync refreshes back to
				// Claude Code's credential store.
				const session: ClaudeSession = { ...imported, keychainBound: true };
				await this.persist("claude", session);
				this.lastError.delete("claude");
				this.onAuthChanged("claude", accountKeyOf("claude", session));
				return { authorizeUrl: "" };
			}
			if (method === "keychain") {
				throw new Error(
					"no Claude Code credentials found; run `claude` and log in first, or choose the browser flow",
				);
			}
			// No Claude Code CLI / credential store — fall back to interactive OAuth.
			const attempt = await this.flows.start("claude", claudeFlow);
			this.completions.set(
				"claude",
				this.complete("claude", attempt, this.claim("claude")),
			);
			return { authorizeUrl: attempt.authorizeUrl };
		}
		if (provider === "claude") {
			// Explicit browser flow: skip the credential import entirely.
			const attempt = await this.flows.start("claude", claudeFlow);
			this.completions.set(
				"claude",
				this.complete("claude", attempt, this.claim("claude")),
			);
			return { authorizeUrl: attempt.authorizeUrl };
		}
		if (provider === "copilot") {
			// Device flow: no redirect URI — the UI shows the user code while the
			// background task polls GitHub for the token.
			const attempt = await this.deviceFlows.start(
				provider,
				copilotDeviceFlow(),
			);
			this.beginFinalizing(provider);
			void this.completeDevice(provider, attempt);
			return {
				authorizeUrl: attempt.verificationUrl,
				userCode: attempt.userCode,
			};
		}
		const spec = await this.resolveFlowSpec(provider);
		const attempt = await this.flows.start(provider, spec);
		// Claimed only once the attempt exists: a rejected `start()` (one attempt
		// per provider) must not supersede the attempt already running.
		this.beginFinalizing(provider);
		this.completions.set(
			provider,
			this.complete(provider, attempt, this.claim(provider)),
		);
		return { authorizeUrl: attempt.authorizeUrl };
	}

	// ブラウザ認可フローの仕様をプロバイダーごとに解決する
	// @param provider - 対象のプロバイダー
	// @returns 認可フローの仕様
	private async resolveFlowSpec(provider: ProviderId): Promise<FlowSpec> {
		if (provider === "grok") {
			return await grokFlow();
		}
		if (provider === "antigravity") {
			return antigravityFlow(
				resolveAntigravityOAuthConfig(this.antigravityConfig),
			);
		}
		return codexFlow;
	}

	// Take ownership of a provider's session, superseding every older claim.
	// @param provider - the provider route.
	// @returns the claim number a later write checks itself against.
	private claim(provider: ProviderId): number {
		const next = (this.claims.get(provider) ?? 0) + 1;
		this.claims.set(provider, next);
		return next;
	}

	// Drive one attempt to a stored session; records failures for the status
	// endpoint. The exchange runs unsupervised — the attempt is gone from the
	// flow manager as soon as its code arrives — so the result is stored only
	// while `claim` still owns the provider's session.
	private async complete(
		provider: ProviderId,
		attempt: OAuthAttempt,
		claim: number,
	): Promise<void> {
		try {
			const code = await attempt.waitCode();
			const session = await this.exchange(provider, code, attempt);
			// Whoever claimed the session while the exchange ran owns it now, and
			// this result is stale. The check and the store call sit in one
			// synchronous stretch, and the store queues a write the moment it is
			// called, so a claim arriving after the check is ordered after this
			// write too.
			if (this.claims.get(provider) !== claim) {
				return;
			}
			await this.persist(provider, session);
			this.lastError.delete(provider);
			this.onAuthChanged(provider, accountKeyOf(provider, session));
		} catch (error) {
			// A failure is as stale as a success would have been: whoever claimed
			// the session while the exchange ran owns what the card shows, so a
			// superseded attempt must not put an error on a provider that has since
			// been imported, logged in again, or logged out.
			if (this.claims.get(provider) !== claim) {
				return;
			}
			// A user-cancelled attempt is not a failure worth surfacing. Every
			// in-tree canceller claims first, so the guard above already covers
			// this; the check stands on its own so the invariant does not depend on
			// callers ordering the two.
			if (!(error instanceof Error && error.message === "login cancelled")) {
				this.lastError.set(provider, errorChain(error));
			}
		} finally {
			this.endFinalizing(provider);
		}
	}

	// Drive one device-flow attempt to a stored session (the copilot path of {@link complete}).
	private async completeDevice(
		provider: ProviderId,
		attempt: DeviceAttempt,
	): Promise<void> {
		try {
			const githubToken = await attempt.waitToken();
			const session = await completeCopilotLogin(githubToken);
			await this.persist(provider, session);
			this.lastError.delete(provider);
			this.onAuthChanged(provider, accountKeyOf(provider, session));
		} catch (error) {
			// A user-cancelled attempt is not a failure worth surfacing.
			if (!(error instanceof Error && error.message === "login cancelled")) {
				this.lastError.set(provider, errorChain(error));
			}
		} finally {
			this.endFinalizing(provider);
		}
	}

	// Token exchange for one OAuth code; `protected` so tests can stand in for the provider endpoint.
	protected exchange(
		provider: ProviderId,
		code: string,
		attempt: OAuthAttempt,
	): Promise<StoredSession> {
		switch (provider) {
			case "codex":
				return exchangeCodexCode(
					code,
					attempt.pkce.verifier,
					attempt.redirectUri,
				);
			case "claude":
				return exchangeClaudeCode(
					code,
					attempt.pkce.verifier,
					attempt.redirectUri,
					attempt.state,
				);
			case "grok":
				return exchangeGrokCode(
					code,
					attempt.pkce.verifier,
					attempt.redirectUri,
					attempt.pkce.challenge,
				);
			case "copilot":
				// Device flow: exchange happens in completeDevice, never here.
				return Promise.reject(
					new Error(
						"copilot uses the device flow; no authorization code to exchange",
					),
				);
			case "antigravity":
				return exchangeAntigravityCode(
					code,
					attempt.pkce.verifier,
					attempt.redirectUri,
					resolveAntigravityOAuthConfig(this.antigravityConfig),
					this.antigravityConfig,
				);
		}
	}

	private persist(provider: ProviderId, session: StoredSession): Promise<void> {
		// Keyed by the account's stable identity: re-logging the same account
		// updates in place, a different account appends.
		return saveAccountSession(
			provider,
			accountKeyOf(provider, session),
			session as never,
		);
	}

	// Settle once no OAuth completion is running for a provider.
	//
	// @internal Exported for tests only: a login's token exchange outlives the
	// `login()` call that started it, and a test asserting on what it stored
	// would otherwise have to guess at a timeout.
	async settled(provider: ProviderId): Promise<void> {
		await this.completions.get(provider);
	}

	manual(provider: ProviderId, input: string): Promise<void> {
		const attempt = this.flows.pending(provider);
		if (attempt === undefined) {
			return Promise.reject(
				new Error(`no ${provider} login attempt is in progress`),
			);
		}
		attempt.manual(input);
		return Promise.resolve();
	}

	cancel(provider: ProviderId): Promise<void> {
		// Claiming covers the attempt whose code already arrived: it is no longer
		// pending, but its token exchange may still be on its way to a store write.
		this.claim(provider);
		this.flows.pending(provider)?.cancel();
		this.deviceFlows.pending(provider)?.cancel();
		return Promise.resolve();
	}

	async logout(provider: ProviderId, account: string): Promise<void> {
		this.claim(provider);
		this.flows.pending(provider)?.cancel();
		this.deviceFlows.pending(provider)?.cancel();
		await deleteAccountSession(provider, account);
		this.lastError.delete(provider);
		this.onAuthChanged(provider, account);
	}

	async setDefault(provider: ProviderId, account: string): Promise<void> {
		await setDefaultAccount(provider, account);
		this.onAuthChanged(provider, account);
	}
}
