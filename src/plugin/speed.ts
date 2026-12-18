import type { Context } from "@deepseek-ai/cordis";
import type { GenerateOptions } from "@deepseek-ai/dsh-llm";
import { parseAccountModelId } from "../core/account-model-id.js";
import type { SpeedTier } from "../core/speed-tier.js";
import { claudeSupportsFastMode } from "../providers/claude/fast-mode.js";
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
 * コンポーザーでモデルごとに選んだ速度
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
	const selectedSpeed = (sessionId: string, requested?: string): SpeedTier => {
		const model =
			requested && (parseAccountModelId(requested)?.model ?? requested);
		const explicit =
			(model === undefined
				? undefined
				: speedBySessionModel.get(sessionId)?.get(model)) ??
			speedBySession.get(sessionId);
		if (explicit !== undefined || model === undefined) {
			return explicit ?? "standard";
		}
		const agent = ctx
			.get("agents")
			?.get(sessionId as NonNullable<GenerateOptions["sessionId"]>);
		if (agent?.session.header.origin === "subagent") {
			return claudeSupportsFastMode(model)
				? "standard"
				: preferences.subagentSpeed(model);
		}
		return modelSpeeds.get(model) ?? "standard";
	};
	return { modelSpeeds, speedBySession, speedBySessionModel, selectedSpeed };
}
