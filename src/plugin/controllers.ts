import type { LlmResolvedModelInfo } from "@deepseek-ai/dsh-llm";
import { BadRequest } from "../auth/rpc-errors.js";
import type {
	ModelDefaultsCatalog,
	ModelDefaultsController,
	ModelDefaultView,
	SpeedController,
} from "../auth/rpc-types.js";
import {
	accountModelId,
	parseAccountModelId,
} from "../core/account-model-id.js";
import { proxiedFetch } from "../core/http.js";
import type { ProviderId } from "../core/provider-id.js";
import { PROVIDER_IDS } from "../core/provider-id.js";
import type { SpeedTier } from "../core/speed-tier.js";
import { ResetRedemption } from "../providers/codex/reset-redemption.js";
import { consumeCodexResetCredit } from "../providers/codex/usage.js";
import {
	defaultEffortOf,
	setDefaultEffort,
} from "../settings/model-defaults.js";
import type { Runtime } from "./runtime.js";
import type { SpeedState } from "./speed.js";
import type { UsageTracking } from "./usage.js";

/**
 * アカウント単独で扱うモデルのうち Fast ティア対応のものを fastModels に加える
 *
 * @param runtime - プラグインのランタイム
 * @param fastModels - Fast ティア対応のモデル id、追記される
 */
async function appendIndependentFastModels(
	runtime: Runtime,
	fastModels: string[],
): Promise<void> {
	const accountPreferences = runtime.preferences.get("codex").accounts;
	for (const { key } of (await runtime.codexTokens?.list()) ?? []) {
		if (
			!accountPreferences ||
			!Object.hasOwn(accountPreferences, key) ||
			accountPreferences[key]?.independentEntry !== true
		) {
			continue;
		}
		for (const model of fastModels) {
			if (parseAccountModelId(model)) {
				continue;
			}
			if (await runtime.codexAdapter?.supportsFastTier(model, key)) {
				fastModels.push(accountModelId(key, model));
			}
		}
	}
}

/**
 * Speed 設定の取得と更新を担うコントローラーを作る
 *
 * @param runtime - プラグインのランタイム
 * @param speedState - セッションごとの速度状態
 * @returns Speed コントローラー
 */
export function createSpeedController(
	runtime: Runtime,
	speedState: SpeedState,
): SpeedController {
	const { modelSpeeds, speedBySession, speedBySessionModel, selectedSpeed } =
		speedState;
	return {
		async speed(sessionId, model) {
			const fastModels =
				(await runtime.codexAdapter?.fastCapableModels()) ?? [];
			await appendIndependentFastModels(runtime, fastModels);
			return {
				tier:
					model !== undefined && !fastModels.includes(model)
						? "standard"
						: selectedSpeed(sessionId, model),
				fastModels,
			};
		},
		async setSpeed(sessionId, tier, model) {
			if (model === undefined) {
				speedBySession.set(sessionId, tier);
				return;
			}
			model = parseAccountModelId(model)?.model ?? model;
			await modelSpeeds.set(model, tier);
			const choices =
				speedBySessionModel.get(sessionId) ?? new Map<string, SpeedTier>();
			choices.set(model, tier);
			speedBySessionModel.set(sessionId, choices);
		},
	};
}

/**
 * 解決済みのモデル情報から選択画面用の行を作る
 *
 * @param provider - プロバイダー
 * @param model - モデルの id と表示名
 * @param info - 解決済みのモデル情報
 * @returns 選択画面の行
 */
function modelDefaultView(
	provider: ProviderId,
	model: { id: string; name: string },
	info: LlmResolvedModelInfo,
): ModelDefaultView {
	// `defaultEffortOf` rather than a bare index: model ids are catalog
	// data, and an id like `toString` would otherwise inherit a function.
	const override = defaultEffortOf(provider, model.id);
	return {
		id: model.id,
		name: model.name,
		efforts:
			info.reasoning?.efforts.map((effort) => ({
				id: effort.id,
				name: effort.name,
			})) ?? [],
		...(override === undefined ? {} : { configured: override }),
	};
}

/**
 * 1 プロバイダー分のモデル選択画面の行を集める
 *
 * @param runtime - プラグインのランタイム
 * @param provider - プロバイダー
 * @param models - プロバイダーのモデル一覧
 * @param tierIds - プールが扱うティア ID
 * @returns モデルごとの行
 */
async function modelDefaultViews(
	runtime: Runtime,
	provider: ProviderId,
	models: readonly { id: string; name: string }[],
	tierIds: ReadonlySet<string>,
): Promise<ModelDefaultView[]> {
	const views: ModelDefaultView[] = [];
	for (const model of models) {
		if (tierIds.has(model.id) || parseAccountModelId(model.id)) {
			continue;
		}
		let info: LlmResolvedModelInfo | undefined;
		try {
			info = await runtime.ctx.llm.resolveModelInfo(provider, model.id);
		} catch {
			continue; // one broken entry must not hide the rest
		}
		if (info === undefined) {
			continue;
		}
		views.push(modelDefaultView(provider, model, info));
	}
	return views;
}

/**
 * 全アカウントの探索キャッシュを無効化してルートを再公開する
 *
 * @param runtime - プラグインのランタイム
 */
function invalidateModelCatalogs(runtime: Runtime): void {
	const { codexVersion, claudeVersion, adapters, handles } = runtime;
	codexVersion.invalidate();
	claudeVersion.invalidate();
	// This is not an auth transition: retain health, usage and Copilot
	// reasoning replay, but bypass every account's discovery cache.
	for (const adapter of adapters.values()) {
		adapter.clearAccountCatalog();
	}
	runtime.poolAdapter?.invalidate();
	for (const [route, handle] of handles) {
		handle.replace([route]);
	}
}

/**
 * Per-model default effort overrides (the Settings page's model pickers).
 * The catalog re-reads the live model info per model — same source as the
 * session model picker, so the offered effort levels match the picker
 * exactly, and the configured default merges in through the adapters.
 *
 * @param runtime - プラグインのランタイム
 * @param poolTierIds - プールが扱うティア ID を返す関数
 * @returns モデル既定値コントローラー
 */
export function createModelDefaultsController(
	runtime: Runtime,
	poolTierIds: (provider: ProviderId) => Promise<ReadonlySet<string>>,
): ModelDefaultsController {
	const { ctx, handles } = runtime;
	return {
		async catalog(force = false): Promise<ModelDefaultsCatalog[]> {
			if (force) {
				invalidateModelCatalogs(runtime);
			}
			const visible = new Set(
				ctx.llm.listProviders().map((provider) => provider.id),
			);
			const catalog: ModelDefaultsCatalog[] = [];
			for (const provider of PROVIDER_IDS) {
				if (!visible.has(provider)) {
					continue;
				}
				let models: readonly { id: string; name: string }[] = [];
				try {
					models = await ctx.llm.listModels(provider);
				} catch {
					continue; // provider unregistered or catalog unavailable; leave it out
				}
				// Configured tier rows resolve through the pool, which intersects its
				// members' own capabilities and never consults defaultEffortOf for the
				// tier id — an override on one would save cleanly and do nothing. Leave
				// them out rather than offer a control that cannot take effect.
				const tierIds = await poolTierIds(provider);
				catalog.push({
					provider,
					models: await modelDefaultViews(runtime, provider, models, tierIds),
				});
			}
			return catalog;
		},
		async set(provider, model, effort) {
			// Garbage in, garbage out: accept only levels the model's own catalog
			// actually advertises (clearing with `undefined` always passes). A value
			// from elsewhere — a hand-edited store file — would otherwise ride on
			// every request and 400. An unknown effort fails the save instead of
			// silently saving something unusable.
			if (effort !== undefined) {
				let info: LlmResolvedModelInfo | undefined;
				try {
					info = await ctx.llm.resolveModelInfo(provider, model);
				} catch {
					// Fall through when the catalog is unavailable: rejecting the save
					// here would make every write fail during an outage.
				}
				const offered = info?.reasoning?.efforts ?? [];
				if (
					offered.length > 0 &&
					!offered.some((entry) => entry.id === effort)
				) {
					throw new BadRequest(
						`model ${model} does not advertise a "${effort}" reasoning effort`,
					);
				}
			}
			await setDefaultEffort(provider, model, effort);
			// Re-announce the route so the model picker re-queries `listModels` and
			// reflects the new default immediately (same path as auth changes).
			handles.get(provider)?.replace([provider]);
		},
	};
}

/**
 * クォータリセットの償還処理を作る
 *
 * @param runtime - プラグインのランタイム
 * @param usage - 使用量トラッキング
 * @returns リセット償還オブジェクト
 */
export function createResetRedemption(
	runtime: Runtime,
	usage: UsageTracking,
): ResetRedemption {
	const { usageFetchers } = runtime;
	const { usageStore } = usage;
	return new ResetRedemption(
		async (account, signal) => {
			if (!usageFetchers.codex) {
				throw new BadRequest("Codex unavailable");
			}
			return usageFetchers.codex(account, signal);
		},
		async (account, creditId, requestId, signal) => {
			if (!runtime.codexTokens) {
				throw new BadRequest("Codex unavailable");
			}
			await consumeCodexResetCredit(
				await runtime.codexTokens.session(account),
				creditId,
				requestId,
				proxiedFetch,
				signal,
			);
		},
		(account) => runtime.poolUsage?.invalidate("codex", account),
		(account, at) => {
			usageStore.redeem("codex", account, at);
		},
	);
}
