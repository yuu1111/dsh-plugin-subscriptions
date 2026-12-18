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
import type { GoogleAiUltraCredentials } from "../providers/google-ai-ultra/config.js";
import {
	exchangeGoogleAiUltraCode,
	googleAiUltraFlow,
	revokeGoogleAiUltraToken,
} from "../providers/google-ai-ultra/oauth.js";
import { exchangeGrokCode, grokFlow } from "../providers/grok/oauth.js";
import { sameGoogleGrant } from "../providers/google-ai-ultra/session.js";
import type { PoolUsageTracker } from "../providers/pool/usage.js";
import { videosDirectory } from "../tools/video-generate.js";
import type { UsageFetchers } from "../usage/tracking/snapshot-hook.js";
import { accountKeyOf } from "./account-resolve.js";
import { accountOf, planOf } from "./accounts.js";
import { readClaudeCodeCredentials } from "./claude-code-creds.js";
import type { DeviceAttempt, DeviceFlowManager } from "./device-flow.js";
import {
	completeKimiLogin,
	fetchKimiIdentity,
	kimiDeviceFlow,
} from "./kimi.js";
import type { FlowSpec, OAuthAttempt, OAuthFlowManager } from "./oauth-flow.js";
import { qwenSessionFromKey } from "./qwen.js";
import { startQwenConsoleLogin } from "./qwen-console.js";
import { BadRequest } from "./rpc-errors.js";
import type {
	AuthController,
	ImageBytesResult,
	LoginMethod,
	ProviderStatus,
	VideoBytesResult,
} from "./rpc-types.js";
import type { ClaudeSession, SessionOf, StoredSession } from "./session-types.js";
import {
	deleteAccountSession,
	deleteMatchingAccountSession,
	getAccountSession,
	listAccounts,
	resolveAccountKey,
	saveAccountSession,
	setDefaultAccount,
	updateQwenConsole,
} from "./store.js";
import { type GlmStation, startGlmLogin } from "./zcode.js";

/**
 * `/subscriptions-auth` RPC チャネルが提供する認証操作
 *
 * @internal
 */
export class SubscriptionsAuthController implements AuthController {
	private lastError = new Map<ProviderId, string>();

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

	private claims = new Map<ProviderId, number>();
	private externalAttempts = new Map<ProviderId, () => void>();

	constructor(
		private readonly flows: OAuthFlowManager,
		private readonly deviceFlows: DeviceFlowManager,
		private readonly onAuthChanged: (
			provider: ProviderId,
			account: string,
		) => void,
		private readonly resolveAttachments: () => AttachmentStore | undefined,
		private readonly usageFetchers: UsageFetchers,
		private readonly poolUsage: PoolUsageTracker | undefined,
		private readonly antigravityConfig: Config["antigravity"] = {},
		private readonly clientVersions: Partial<
			Record<ProviderId, () => Promise<CliVersion | undefined>>
		>,
		private readonly resetRedemption: ResetRedemption,
		private readonly providerEnabled: (provider: ProviderId) => boolean,
		private readonly googleUltraCredentials?: GoogleAiUltraCredentials,
		private readonly glmStation: GlmStation = "bigmodel",
	) {}

	providerAvailable(provider: ProviderId): boolean {
		return (
			provider !== "google-ai-ultra" ||
			this.googleUltraCredentials !== undefined
		);
	}

	private requireGoogleUltraCredentials(): GoogleAiUltraCredentials {
		if (!this.googleUltraCredentials) {
			throw new BadRequest(
				"Google AI Ultra requires an explicitly configured approved Desktop OAuth client",
			);
		}
		return this.googleUltraCredentials;
	}

	prepareReset(account: string, signal: AbortSignal) {
		return this.resetRedemption.prepare(
			account,
			AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
		);
	}

	async consumeReset(account: string, ticket: string, signal: AbortSignal) {
		return this.resetRedemption.redeem(
			account,
			ticket,
			AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
		);
	}

	usage(
		provider: ProviderId,
		account: string,
		signal: AbortSignal,
		force: boolean,
		badge = false,
	): Promise<ProviderUsage> {
		if (!this.providerEnabled(provider)) {
			return Promise.resolve({ supported: false });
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
		return this.poolUsage.displaySnapshotFor(provider, account, force, badge);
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
		const data = await readFile(join(videosDirectory(), name), { signal });
		return { mediaType: "video/mp4", dataBase64: data.toString("base64") };
	}

	async status(provider: ProviderId): Promise<ProviderStatus> {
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
			...(provider === "glm" ? { glmStation: this.glmStation } : {}),
			...(clientVersion === undefined ? {} : { clientVersion }),
		};
	}

	async login(
		provider: ProviderId,
		method: LoginMethod | undefined,
		input?: string,
	): Promise<{ authorizeUrl: string; userCode?: string }> {
		if (!this.providerEnabled(provider)) {
			throw new BadRequest(
				`provider ${provider} is disabled; enable it manually in Settings > Subscriptions first`,
			);
		}
		if (provider === "claude" && method !== "oauth") {
			const imported = readClaudeCodeCredentials();
			if (imported !== undefined) {
				this.claim("claude");
				this.flows.pending("claude")?.cancel();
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
			const attempt = await this.flows.start("claude", claudeFlow);
			void this.complete("claude", attempt, this.claim("claude"));
			return { authorizeUrl: attempt.authorizeUrl };
		}
		if (provider === "claude") {
			const attempt = await this.flows.start("claude", claudeFlow);
			void this.complete("claude", attempt, this.claim("claude"));
			return { authorizeUrl: attempt.authorizeUrl };
		}
		if (provider === "qwen") {
			await this.cancel(provider);
			const session = qwenSessionFromKey(input);
			const account = accountKeyOf(provider, session);
			const existing = await getAccountSession(provider, account);
			if (existing === undefined) {
				await this.persist(provider, session);
			}
			this.lastError.delete(provider);
			this.onAuthChanged(provider, account);
			return { authorizeUrl: "" };
		}
		if (provider === "glm") {
			if (input !== undefined && input !== "zai" && input !== "bigmodel") {
				throw new BadRequest("Unknown GLM station");
			}
			await this.cancel(provider);
			const claim = this.claim(provider);
			const attempt = await startGlmLogin(input ?? this.glmStation);
			this.completeExternal(provider, claim, attempt.cancel, async () => {
				const session = await attempt.wait();
				if (this.claims.get(provider) !== claim) {
					return;
				}
				await this.persist(provider, session);
				this.onAuthChanged(provider, accountKeyOf(provider, session));
			});
			return { authorizeUrl: attempt.authorizeUrl };
		}
		if (provider === "kimi" || provider === "copilot") {
			const claim = this.claim(provider);
			const attempt = await this.deviceFlows.start(
				provider,
				provider === "kimi" ? await kimiDeviceFlow() : copilotDeviceFlow(),
			);
			this.beginFinalizing(provider);
			void this.completeDevice(provider, attempt, claim);
			return {
				authorizeUrl: attempt.verificationUrl,
				userCode: attempt.userCode,
			};
		}
		const spec = await this.resolveFlowSpec(provider);
		const attempt = await this.flows.start(provider, spec);
		this.beginFinalizing(provider);
		void this.complete(provider, attempt, this.claim(provider));
		return { authorizeUrl: attempt.authorizeUrl };
	}

	private async resolveFlowSpec(provider: ProviderId): Promise<FlowSpec> {
		if (provider === "google-ai-ultra") {
			return googleAiUltraFlow(this.requireGoogleUltraCredentials());
		}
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

	private claim(provider: ProviderId): number {
		const next = (this.claims.get(provider) ?? 0) + 1;
		this.claims.set(provider, next);
		return next;
	}

	private async complete(
		provider: ProviderId,
		attempt: OAuthAttempt,
		claim: number,
	): Promise<void> {
		try {
			const code = await attempt.waitCode();
			const session = await this.exchange(provider, code, attempt);
			if (this.claims.get(provider) !== claim) {
				return;
			}
			await this.persist(provider, session);
			this.lastError.delete(provider);
			this.onAuthChanged(provider, accountKeyOf(provider, session));
		} catch (error) {
			if (this.claims.get(provider) !== claim) {
				return;
			}
			if (!(error instanceof Error && error.message === "login cancelled")) {
				this.lastError.set(provider, errorChain(error));
			}
		} finally {
			this.endFinalizing(provider);
		}
	}

	private async completeDevice(
		provider: ProviderId,
		attempt: DeviceAttempt,
		claim: number,
	): Promise<void> {
		try {
			const session =
				provider === "kimi"
					? await this.completeKimi(attempt)
					: await completeCopilotLogin(await attempt.waitToken());
			if (this.claims.get(provider) !== claim) {
				return;
			}
			await this.persist(provider, session);
			this.lastError.delete(provider);
			this.onAuthChanged(provider, accountKeyOf(provider, session));
		} catch (error) {
			if (!(error instanceof Error && error.message === "login cancelled")) {
				this.lastError.set(provider, errorChain(error));
			}
		} finally {
			this.endFinalizing(provider);
		}
	}

	private async completeKimi(attempt: DeviceAttempt): Promise<StoredSession> {
		const session = completeKimiLogin(await attempt.waitTokens());
		const account =
			session.account ??
			(await fetchKimiIdentity(session).catch(() => undefined));
		return { ...session, ...(account === undefined ? {} : { account }) };
	}

	private completeExternal(
		provider: ProviderId,
		claim: number,
		cancel: () => void,
		finish: () => Promise<void>,
	): void {
		if (this.claims.get(provider) !== claim) {
			cancel();
			throw new BadRequest("Login was cancelled");
		}
		this.externalAttempts.set(provider, cancel);
		this.beginFinalizing(provider);
		void finish()
			.then(() => {
				if (this.claims.get(provider) === claim) {
					this.lastError.delete(provider);
				}
			})
			.catch((error: unknown) => {
				if (this.claims.get(provider) === claim) {
					this.lastError.set(provider, errorChain(error));
				}
			})
			.finally(() => {
				if (this.externalAttempts.get(provider) === cancel) {
					this.externalAttempts.delete(provider);
				}
				this.endFinalizing(provider);
			});
	}

	async qwenConsoleLogin(account: string): Promise<{ authorizeUrl: string }> {
		const provider = "qwen";
		if (!this.providerEnabled(provider)) {
			throw new BadRequest("Qwen is disabled");
		}
		await this.cancel(provider);
		const claim = this.claim(provider);
		const expected = await getAccountSession(provider, account);
		if (expected === undefined) {
			throw new BadRequest("Add a Qwen API key first");
		}
		const attempt = await startQwenConsoleLogin();
		this.completeExternal(provider, claim, attempt.cancel, async () => {
			const console = await attempt.wait();
			const updated = await updateQwenConsole(
				account,
				(current) =>
					this.claims.get(provider) === claim &&
					current.accessToken === expected.accessToken,
				console,
			);
			if (updated) {
				this.onAuthChanged(provider, account);
			}
		});
		return { authorizeUrl: attempt.authorizeUrl };
	}

	private exchange(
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
			case "kimi":
			case "glm":
			case "qwen":
			case "copilot":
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
			case "google-ai-ultra":
				return exchangeGoogleAiUltraCode(
					code,
					attempt,
					this.requireGoogleUltraCredentials(),
				);
		}
	}

	private persist(provider: ProviderId, session: StoredSession): Promise<void> {
		return saveAccountSession(
			provider,
			accountKeyOf(provider, session),
			session as never,
		);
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
		this.claim(provider);
		this.flows.pending(provider)?.cancel();
		this.deviceFlows.pending(provider)?.cancel();
		this.externalAttempts.get(provider)?.();
		return Promise.resolve();
	}

	async logout(provider: ProviderId, account: string): Promise<void> {
		this.claim(provider);
		this.flows.pending(provider)?.cancel();
		this.deviceFlows.pending(provider)?.cancel();
		this.externalAttempts.get(provider)?.();
		await deleteAccountSession(provider, account);
		this.lastError.delete(provider);
		this.onAuthChanged(provider, account);
	}

	async setDefault(provider: ProviderId, account: string): Promise<void> {
		await setDefaultAccount(provider, account);
		this.onAuthChanged(provider, account);
	}

	async revokeGoogleGrant(account: string, signal: AbortSignal): Promise<void> {
		const provider = "google-ai-ultra";
		const credentials = this.requireGoogleUltraCredentials();
		const key = await resolveAccountKey(provider, account);
		const session = await getAccountSession(provider, key);
		if (session === undefined || session.clientId !== credentials.clientId) {
			throw new BadRequest("No Google AI Ultra grant for the configured OAuth client");
		}
		signal.throwIfAborted();
		try {
			await revokeGoogleAiUltraToken(session.refreshToken, signal);
		} catch (error) {
			signal.throwIfAborted();
			await this.clearGoogleGrant(key, session);
			throw error;
		}
		await this.clearGoogleGrant(key, session);
	}

	private async clearGoogleGrant(
		key: string,
		session: SessionOf<"google-ai-ultra">,
	): Promise<void> {
		const provider = "google-ai-ultra";
		if (await deleteMatchingAccountSession(provider, key, (current) => sameGoogleGrant(current, session))) {
			this.lastError.delete(provider);
			this.onAuthChanged(provider, key);
		}
	}
}
