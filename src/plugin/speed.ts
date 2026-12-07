import type { Context } from "@deepseek-ai/cordis";
import type { GenerateOptions } from "@deepseek-ai/dsh-llm";
import { parseAccountModelId } from "../core/account-model-id.js";
import type { SpeedTier } from "../core/speed-tier.js";
import { ModelSpeeds } from "../settings/model-speeds.js";
import type { ProviderSettingsStore } from "../settings/provider-settings.js";

/**
 * セッションとモデルごとの速度ティア状態
 */
export interface SpeedState {
	modelSpeeds: ModelSpeeds;
	speedBySession: Map<string, SpeedTier>;
	speedBySessionModel: Map<string, Map<string, SpeedTier>>;
	selectedSpeed: (sessionId: string, model?: string) => SpeedTier;
}

/**
 * Model-bound composer speed choices, kept apart from subagent defaults.
 *
 * @param ctx - プラグインコンテキスト
 * @param preferences - プロバイダー設定ストア
 * @returns 速度状態
 */
export function createSpeedState(
	ctx: Context,
	preferences: ProviderSettingsStore,
): SpeedState {
	const modelSpeeds = new ModelSpeeds();
	const speedBySession = new Map<string, SpeedTier>();
	const speedBySessionModel = new Map<string, Map<string, SpeedTier>>();
	const selectedSpeed = (sessionId: string, model?: string): SpeedTier => {
		if (model !== undefined) {
			model = parseAccountModelId(model)?.model ?? model;
		}
		const explicit =
			(model === undefined
				? undefined
				: speedBySessionModel.get(sessionId)?.get(model)) ??
			speedBySession.get(sessionId);
		if (explicit !== undefined) {
			return explicit;
		}
		const agent = ctx
			.get("agents")
			?.get(sessionId as NonNullable<GenerateOptions["sessionId"]>);
		if (model !== undefined && agent?.session.header.origin === "subagent") {
			return preferences.subagentSpeed(
				parseAccountModelId(model)?.model ?? model,
			);
		}
		return model === undefined
			? "standard"
			: (modelSpeeds.get(model) ?? "standard");
	};
	return { modelSpeeds, speedBySession, speedBySessionModel, selectedSpeed };
}
