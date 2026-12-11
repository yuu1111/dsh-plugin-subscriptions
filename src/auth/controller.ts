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
import type { UsageFetchers } from "../usage/tracking/snapshot-hook.js";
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
 * `/subscriptions-auth` RPC チャネルが提供する認証操作
 *
 * バックグラウンドで OAuth の認証試行を開始・完了するほか、貼り付けたコードの受け付け、キャンセル、ログアウト、使用量の照会を処理する
 *
 * @internal テスト用にのみエクスポートする
 *   プラグインの公開 API には含まれない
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

	private completions = new Map<ProviderId, Promise<void>>();

	private claims = new Map<ProviderId, number>();

	constructor(
		private readonly flows: OAuthFlowManager,
		private readonly deviceFlows: DeviceFlowManager,
		private readonly onAuthChanged: (
			provider: ProviderId,
			account?: string,
		) => void,
		private readonly resolveAttachments: () => AttachmentStore | undefined,
		private readonly usageFetchers: UsageFetchers = {},
		private readonly readClaudeCreds: () =>
			| ClaudeSession
			| undefined = readClaudeCodeCredentials,
		private readonly poolUsage?: PoolUsageTracker,
		private readonly antigravityConfig: Config["antigravity"] = {},
		private readonly clientVersions: Partial<
			Record<ProviderId, () => Promise<CliVersion | undefined>>
		> = {},
		private readonly resetRedemption?: ResetRedemption,
		private readonly onUsageForced?: (
			provider: ProviderId,
			account: string,
		) => void,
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
			this.completions.set(
				"claude",
				this.complete("claude", attempt, this.claim("claude")),
			);
			return { authorizeUrl: attempt.authorizeUrl };
		}
		if (provider === "claude") {
			const attempt = await this.flows.start("claude", claudeFlow);
			this.completions.set(
				"claude",
				this.complete("claude", attempt, this.claim("claude")),
			);
			return { authorizeUrl: attempt.authorizeUrl };
		}
		if (provider === "copilot") {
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
		this.beginFinalizing(provider);
		this.completions.set(
			provider,
			this.complete(provider, attempt, this.claim(provider)),
		);
		return { authorizeUrl: attempt.authorizeUrl };
	}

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
	): Promise<void> {
		try {
			const githubToken = await attempt.waitToken();
			const session = await completeCopilotLogin(githubToken);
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
		return saveAccountSession(
			provider,
			accountKeyOf(provider, session),
			session as never,
		);
	}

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
