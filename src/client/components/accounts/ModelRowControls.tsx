import type { SubagentSpeedTier } from "../../../settings/preferences-types.js";
import type { ModelRow } from "../../lib/accounts/model-editor-draft.js";
import { codexContextPlaceholder } from "../../lib/accounts/model-editor-draft.js";
import {
	contextWindowChoice,
	formatWindowLabel,
} from "../../lib/accounts/model-filter.js";
import type { Translate } from "../../lib/usage/usage-format.js";
import { modelEditorActions as actions } from "../../styles/model-editor-styles.js";
import { SettingHelp } from "../common/SettingHelp.js";

/**
 * コンテキストウィンドウの選択欄で、段階は実際の grok カタログから決まる
 *
 * @param props - モデル、現在値、翻訳関数、変更時のコールバック
 * @returns 選択欄
 */
export function GrokContextPicker(props: {
	model: ModelRow;
	value: string;
	t: Translate;
	onChange: (value: string) => void;
}) {
	const { model, value, t, onChange } = props;
	const choice = contextWindowChoice(value, model);
	return (
		<div style={actions}>
			<label style={actions}>
				{t("modelsContextWindow")}
				<select
					aria-label={`${model.name} ${t("modelsContextWindow")}`}
					value={choice.value}
					onChange={(event) => onChange(event.target.value)}
				>
					<option value="">
						{t("modelsContextFollow", {
							default: formatWindowLabel(model.defaultContextWindow),
						})}
					</option>
					{choice.tiers.map((tier) => (
						<option key={tier} value={String(tier)}>
							{formatWindowLabel(tier)}
						</option>
					))}
					{choice.unavailable !== undefined && (
						<option value={String(choice.unavailable)} disabled>
							{t("modelsContextUnavailableOption", {
								value: formatWindowLabel(choice.unavailable),
							})}
						</option>
					)}
				</select>
			</label>
			<small>
				{t("modelsContextBounds", {
					default: formatWindowLabel(model.defaultContextWindow),
					max: formatWindowLabel(model.maxContextWindow),
				})}
			</small>
		</div>
	);
}

/**
 * 既定の推論強度を選ぶ欄
 *
 * @param props - モデル、現在値、翻訳関数、変更時のコールバック
 * @returns 選択欄
 */
export function EffortSelect(props: {
	model: ModelRow;
	value: string;
	t: Translate;
	onChange: (value: string) => void;
}) {
	const { model, value, t, onChange } = props;
	const configuredUnavailable =
		model.configured &&
		!model.efforts?.some((effort) => effort.id === model.configured);
	return (
		<label style={actions}>
			{t("modelDefaultsTitle")}
			<select
				aria-label={`${model.name} ${t("modelDefaultsTitle")}`}
				value={value}
				onChange={(event) => onChange(event.target.value)}
			>
				<option value="">{t("modelDefaultsFollowProvider")}</option>
				{configuredUnavailable && (
					<option value={model.configured} disabled>
						{model.configured} ({t("modelsUnavailable")})
					</option>
				)}
				{model.efforts?.map((effort) => (
					<option key={effort.id} value={effort.id}>
						{effort.name}
					</option>
				))}
			</select>
		</label>
	);
}

/**
 * codex のコンテキスト入力欄
 *
 * @param props - モデル、上限、現在値、全体設定、翻訳関数、変更時のコールバック
 * @returns 入力欄
 */
export function CodexContextInput(props: {
	model: ModelRow;
	maxContextWindow: number;
	value: string;
	globalContextWindow: number | undefined;
	t: Translate;
	onChange: (value: string) => void;
}) {
	const { model, maxContextWindow, value, globalContextWindow, t, onChange } =
		props;
	const bounds =
		globalContextWindow === undefined
			? t("modelsContextBounds", {
					default: model.defaultContextWindow,
					max: maxContextWindow,
				})
			: t("modelsGlobalContextBounds", {
					default: Math.min(globalContextWindow, maxContextWindow),
					max: maxContextWindow,
				});
	return (
		<div style={actions}>
			<label style={actions}>
				{t("modelsContext")}
				<input
					style={{ width: 140 }}
					inputMode="numeric"
					value={value}
					aria-label={`${model.name} ${t("modelsContext")}`}
					placeholder={codexContextPlaceholder(
						model,
						maxContextWindow,
						globalContextWindow,
					)}
					onChange={(event) => onChange(event.target.value)}
				/>
			</label>
			<small>{bounds}</small>
		</div>
	);
}

/**
 * subagent の速度を選ぶ欄
 *
 * @param props - モデル、現在値、翻訳関数、変更時のコールバック
 * @returns 選択欄
 */
export function SubagentSpeedSelect(props: {
	model: ModelRow;
	value: SubagentSpeedTier | undefined;
	t: Translate;
	onChange: (tier: SubagentSpeedTier) => void;
}) {
	const { model, value, t, onChange } = props;
	return (
		<div style={{ display: "grid", gap: 6 }}>
			<div style={actions}>
				<label style={actions}>
					{t("modelsSubagentSpeed")}
					<select
						aria-label={`${model.name} ${t("modelsSubagentSpeed")}`}
						value={value}
						onChange={(event) =>
							onChange(event.target.value as SubagentSpeedTier)
						}
					>
						<option value="standard">{t("speedStandard")}</option>
						<option value="fast" disabled={!model.fastTier}>
							{t("speedFast")}
							{!model.fastTier && ` (${t("modelsUnavailable")})`}
						</option>
					</select>
				</label>
				<SettingHelp
					title={`${model.name} ${t("modelsSubagentSpeed")}`}
					hint={t("modelsSubagentSpeedHint")}
					t={t}
					portal={false}
				/>
			</div>
		</div>
	);
}
