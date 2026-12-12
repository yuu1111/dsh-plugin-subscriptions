import type {
	ProviderPreferences,
	SubagentSpeedTier,
} from "../../../settings/preferences-types.js";
import type { ModelRow } from "../../lib/accounts/model-editor-draft.js";
import {
	hasGrokContextOverride,
	subagentSpeedOf,
} from "../../lib/accounts/model-editor-draft.js";
import type { Translate } from "../../lib/usage/usage-format.js";
import {
	modelEditorActions as actions,
	modelEditorBorder as border,
} from "../../styles/model-editor-styles.js";
import type { SubscriptionProvider } from "../../types.js";
import {
	CodexContextInput,
	EffortSelect,
	GrokContextPicker,
	SubagentSpeedSelect,
} from "./ModelRowControls.js";

/**
 * モデル行から親へ操作を伝えるコールバック群
 */
export interface ModelRowHandlers {
	toggleVisible(id: string, checked: boolean): void;
	toggleExpanded(id: string): void;
	editingName(id: string | undefined): void;
	editName(id: string, value: string): void;
	changeEffort(id: string, value: string): void;
	changeContext(id: string, value: string): void;
	changeSpeed(id: string, tier: SubagentSpeedTier): void;
}

/**
 * モデル行の表示に必要な状態とコールバック
 */
export interface ModelRowProps {
	model: ModelRow;
	provider: SubscriptionProvider;
	t: Translate;
	known: boolean;
	selected: boolean;
	expanded: boolean;
	displayName: string;
	customName: string;
	descriptionId: string;
	effort: string;
	context: string;
	draft: ProviderPreferences;
	globalContextWindow: number | undefined;
	handlers: ModelRowHandlers;
}

/**
 * 表示切替のチェックボックスと開閉ボタンを持つモデル行の見出し
 *
 * @param props - 行の状態と親へのコールバック
 * @returns 見出し
 */
function ModelRowHeader(props: ModelRowProps) {
	const {
		model,
		t,
		known,
		selected,
		expanded,
		displayName,
		descriptionId,
		handlers,
	} = props;
	return (
		<div
			style={{
				...actions,
				flexWrap: "nowrap",
				minWidth: 0,
			}}
		>
			<input
				type="checkbox"
				aria-describedby={descriptionId}
				aria-label={`${displayName}${!known ? ` (${t("modelsUnavailable")})` : ""}`}
				checked={selected}
				onChange={(event) =>
					handlers.toggleVisible(model.id, event.target.checked)
				}
			/>
			<button
				type="button"
				aria-labelledby={`${descriptionId}-name`}
				aria-describedby={descriptionId}
				aria-expanded={expanded}
				onClick={() => handlers.toggleExpanded(model.id)}
				className="dsh-subscription-model-toggle"
			>
				<span
					className="dsh-subscription-model-name"
					id={`${descriptionId}-name`}
				>
					{displayName}
					{!known && ` (${t("modelsUnavailable")})`}
				</span>
				<span className="dsh-subscription-model-id" id={descriptionId}>
					ID: {model.id}
				</span>
				<span className="dsh-subscription-model-action" aria-hidden="true">
					{t(expanded ? "modelsCollapse" : "modelsExpand")}
					<svg
						aria-hidden="true"
						width="16"
						height="16"
						viewBox="0 0 16 16"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.7"
						strokeLinecap="round"
						strokeLinejoin="round"
					>
						<path d={expanded ? "m4 10 4-4 4 4" : "m4 6 4 4 4-4"} />
					</svg>
				</span>
			</button>
		</div>
	);
}

/**
 * 表示名の編集欄とそのリセットボタン
 *
 * @param props - 行の状態と親へのコールバック
 * @returns 編集欄
 */
function ModelNameEditor(props: ModelRowProps) {
	const { model, t, customName, handlers } = props;
	return (
		<>
			<div style={actions}>
				<label
					style={{
						display: "grid",
						gap: 6,
						flex: "1 1 200px",
						minWidth: 0,
					}}
				>
					<span style={{ fontSize: 12 }}>{t("modelDisplayName")}</span>
					<input
						maxLength={80}
						aria-label={`${model.name} ${t("modelDisplayName")}`}
						placeholder={model.name}
						value={customName}
						onFocus={() => handlers.editingName(model.id)}
						onBlur={() => handlers.editingName(undefined)}
						onChange={(event) =>
							handlers.editName(model.id, event.target.value)
						}
					/>
				</label>
				<button
					type="button"
					style={{ alignSelf: "end" }}
					aria-label={`${model.name} ${t("displayNameReset")}`}
					disabled={!customName}
					onClick={() => handlers.editName(model.id, "")}
				>
					{t("displayNameReset")}
				</button>
			</div>
			<small
				style={{
					color: "var(--dsw-alias-label-tertiary)",
				}}
			>
				{t("modelDisplayNameHint")}
			</small>
		</>
	);
}

/**
 * 展開したモデル行の本体
 *
 * @param props - 行の状態と親へのコールバック
 * @returns 展開部分
 */
function ModelRowDetails(props: ModelRowProps) {
	const { model, provider, t, effort, context, draft, handlers } = props;
	const { globalContextWindow } = props;
	const showEffort = (model.efforts?.length ?? 0) > 0;
	const showGrokContext =
		provider === "grok" &&
		model.defaultContextWindow !== undefined &&
		((model.contextWindowOptions?.length ?? 0) > 1 ||
			hasGrokContextOverride(model, draft.contextWindows));
	const showSpeed =
		provider === "codex" &&
		(model.fastTier || Object.hasOwn(draft.subagentSpeeds ?? {}, model.id));
	return (
		<>
			<ModelNameEditor {...props} />
			<div style={actions}>
				{showEffort && (
					<EffortSelect
						model={model}
						value={effort}
						t={t}
						onChange={(value) => handlers.changeEffort(model.id, value)}
					/>
				)}
				{provider === "codex" && model.maxContextWindow !== undefined && (
					<CodexContextInput
						model={model}
						maxContextWindow={model.maxContextWindow}
						value={context}
						globalContextWindow={globalContextWindow}
						t={t}
						onChange={(value) => handlers.changeContext(model.id, value)}
					/>
				)}
				{showGrokContext && (
					<GrokContextPicker
						model={model}
						value={context}
						t={t}
						onChange={(value) => handlers.changeContext(model.id, value)}
					/>
				)}
			</div>
			{showSpeed && (
				<SubagentSpeedSelect
					model={model}
					value={subagentSpeedOf(draft.subagentSpeeds, model.id)}
					t={t}
					onChange={(tier) => handlers.changeSpeed(model.id, tier)}
				/>
			)}
		</>
	);
}

/**
 * モデル一覧の 1 行
 *
 * @param props - 行の状態と親へのコールバック
 * @returns 1 行分の表示
 */
export function ModelListItem(props: ModelRowProps) {
	const { expanded } = props;
	return (
		<div
			style={{
				borderBottom: expanded ? border : "none",
				padding: expanded ? "2px 2px 10px" : "2px",
				display: "grid",
				gap: expanded ? 8 : 0,
			}}
		>
			<ModelRowHeader {...props} />
			{expanded && <ModelRowDetails {...props} />}
		</div>
	);
}
