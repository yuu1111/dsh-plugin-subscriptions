import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import type { CSSProperties } from "react";
import {
	forwardRef,
	useCallback,
	useEffect,
	useId,
	useImperativeHandle,
	useRef,
	useState,
} from "react";
import type {
	ProviderPreferences,
	SubagentSpeedTier,
	SubscriptionTool,
} from "../../../settings/provider-settings.js";
import type { SubscriptionsKey } from "../../i18n/locales.js";
import type { AccountCatalogRow } from "../../lib/account-preferences.js";
import {
	contextWindowChoice,
	formatWindowLabel,
	modelEditorState,
	pruneDefaultContextOverrides,
	savedModelIds,
} from "../../lib/model-filter.js";
import { callSubscriptionsAuth } from "../../lib/subscriptions-rpc.js";
import type { SubscriptionProvider } from "../../types.js";
import { ProviderRefreshButton } from "../common/ProviderRefreshButton.js";
import { SettingHelp } from "../common/SettingHelp.js";

interface ModelRow {
	id: string;
	name: string;
	contextWindow?: number;
	defaultContextWindow?: number;
	// Selectable tiers the provider's catalog advertises (ascending), when it discloses a choice.
	contextWindowOptions?: number[];
	efforts?: { id: string; name: string }[];
	configured?: string;
	maxContextWindow?: number;
	fastTier?: boolean;
}

interface Catalog {
	provider: SubscriptionProvider;
	settings: ProviderPreferences;
	models: ModelRow[];
	// One row per connected account; `unavailable` means its discovery failed.
	accounts: AccountCatalogRow[];
	tools: SubscriptionTool[];
}

interface Props {
	provider: SubscriptionProvider;
	rpc: ConnectionHandle["rpc"];
	t: (key: SubscriptionsKey, params?: Record<string, unknown>) => string;
	// Freeze the editor while the owning dialog submits.
	disabled?: boolean;
	globalContextWindow?: number | undefined;
	// Reports whether the draft differs from the loaded catalog.
	onDirtyChange?: (dirty: boolean) => void;
}

/**
 * The editor's unsaved edits, collected by the owning dialog's single Save.
 */
export interface ModelDraft {
	// Provider settings minus `accounts`; absent when the draft has no edits.
	settings?: ProviderPreferences;
	// Reasoning-effort overrides that differ from the catalog; '' clears one.
	efforts: { model: string; effort: string }[];
}

/**
 * モデルエディターが親に公開するハンドル
 */
export interface ProviderModelEditorHandle {
	// Validate and collect the draft without mutating it, so a failed submit
	// keeps every edit. Returns undefined when a value is invalid; the editor
	// shows the reason itself.
	collect(): ModelDraft | undefined;
}

const border = "0.5px solid var(--dsw-alias-border-l2, #ddd)";
const actions: CSSProperties = {
	display: "flex",
	flexWrap: "wrap",
	gap: 8,
	alignItems: "center",
};

/**
 * ツールごとの図形を返す
 *
 * @param tool - 対象のツール
 * @returns SVG の中身
 */
function toolGlyph(tool: SubscriptionTool) {
	if (tool === "image_generate") {
		return (
			<>
				<rect x="3" y="4" width="18" height="16" rx="2" />
				<circle cx="8" cy="9" r="1.5" />
				<path d="m4 18 5-5 3 3 3-4 5 6" />
			</>
		);
	}
	if (tool === "video_generate") {
		return (
			<>
				<rect x="3" y="5" width="13" height="14" rx="2" />
				<path d="m16 10 5-3v10l-5-3z" />
			</>
		);
	}
	if (tool === "web_search") {
		return (
			<>
				<circle cx="12" cy="12" r="9" />
				<path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18" />
			</>
		);
	}
	return (
		<>
			<path d="M5 4 19 20M19 4 5 20" />
			<circle cx="18" cy="18" r="3" />
			<path d="m20.2 20.2 1.8 1.8" />
		</>
	);
}

/**
 * ツールの表示名に対応する翻訳キーを返す
 *
 * @param tool - 対象のツール
 * @returns 翻訳キー
 */
function toolLabelKey(tool: SubscriptionTool): SubscriptionsKey {
	if (tool === "image_generate") {
		return "modelsImage";
	}
	if (tool === "video_generate") {
		return "modelsVideo";
	}
	if (tool === "web_search") {
		return "modelsWebSearch";
	}
	return "modelsSearch";
}

/** Decorative symbols complement the existing translated labels. */
function ToolIcon({ tool }: { tool: SubscriptionTool }) {
	return (
		<svg
			aria-hidden="true"
			width="16"
			height="16"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.7"
			strokeLinecap="round"
			strokeLinejoin="round"
			style={{ flex: "0 0 auto", marginTop: 2 }}
		>
			{toolGlyph(tool)}
		</svg>
	);
}

/**
 * 文字列で入力されたコンテキストウィンドウを数値に変換する
 *
 * @param contexts - モデル ID から入力文字列への対応
 * @returns 変換結果、または最初に不正だったモデル ID
 */
function parseContextWindows(
	contexts: Record<string, string>,
): { windows: Record<string, number> } | { invalid: string } {
	const windows: Record<string, number> = Object.create(null) as Record<
		string,
		number
	>;
	for (const [model, text] of Object.entries(contexts)) {
		if (!text.trim()) {
			continue;
		}
		const value = Number(text);
		if (
			!/^\d+$/.test(text.trim()) ||
			!Number.isSafeInteger(value) ||
			value <= 0
		) {
			return { invalid: model };
		}
		windows[model] = value;
	}
	return { windows };
}

/**
 * 保存対象の下書きを組み立てる
 *
 * @param input - カタログ、編集中の設定、変換済みのウィンドウ、推論強度、プロバイダー
 * @returns 親ダイアログが保存する下書き
 */
function buildModelDraft(input: {
	catalog: Catalog;
	draft: ProviderPreferences;
	windows: Record<string, number>;
	efforts: Record<string, string>;
	provider: SubscriptionProvider;
}): ModelDraft {
	const { catalog, draft, windows, efforts, provider } = input;
	// A saved grok value equal to the advertised default is rendered as
	// "follow provider"; persist that choice by dropping the key, never by
	// pinning it. Keep Codex's explicit numeric overrides intact.
	const keptWindows =
		provider === "grok"
			? pruneDefaultContextOverrides(windows, catalog.models)
			: windows;
	const { accounts: _accounts, ...settings } = {
		...draft,
		...(provider === "codex" || provider === "grok"
			? { contextWindows: keptWindows }
			: {}),
	};
	return {
		settings,
		efforts: catalog.models.flatMap((model) => {
			const effort = efforts[model.id] ?? "";
			return effort === (model.configured ?? "") || !model.efforts?.length
				? []
				: [{ model: model.id, effort }];
		}),
	};
}

/**
 * 保存済みの grok コンテキスト上書きが、公開された既定値と異なるかを判定する
 *
 * @param model - 対象のモデル
 * @param contextWindows - 保存済みのコンテキストウィンドウ
 * @returns 既定値と異なる上書きがあれば true
 */
function hasGrokContextOverride(
	model: ModelRow,
	contextWindows: Record<string, number> | undefined,
): boolean {
	const saved = Object.hasOwn(contextWindows ?? {}, model.id)
		? contextWindows?.[model.id]
		: undefined;
	return saved !== undefined && saved !== model.defaultContextWindow;
}

/**
 * 保存済みの subagent 速度を返す(未設定なら標準)
 *
 * @param speeds - モデルごとの速度設定
 * @param id - モデル ID
 * @returns 速度
 */
function subagentSpeedOf(
	speeds: Record<string, SubagentSpeedTier> | undefined,
	id: string,
): SubagentSpeedTier | undefined {
	return Object.hasOwn(speeds ?? {}, id) ? speeds?.[id] : "standard";
}

/**
 * codex のコンテキスト入力欄に出すプレースホルダーを返す
 *
 * @param model - 対象のモデル
 * @param maxContextWindow - モデルの上限
 * @param globalContextWindow - 全体のコンテキストウィンドウ
 * @returns プレースホルダー
 */
function codexContextPlaceholder(
	model: ModelRow,
	maxContextWindow: number,
	globalContextWindow: number | undefined,
): string {
	if (globalContextWindow === undefined) {
		return String(model.defaultContextWindow ?? "");
	}
	return String(Math.min(globalContextWindow, maxContextWindow));
}

type Translate = Props["t"];

// モデル行から親へ操作を伝えるコールバック群
interface ModelRowHandlers {
	toggleVisible(id: string, checked: boolean): void;
	toggleExpanded(id: string): void;
	editingName(id: string | undefined): void;
	editName(id: string, value: string): void;
	changeEffort(id: string, value: string): void;
	changeContext(id: string, value: string): void;
	changeSpeed(id: string, tier: SubagentSpeedTier): void;
}

interface ModelRowProps {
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
 * コンテキストウィンドウの選択欄で、段階は実際の grok カタログから決まる
 *
 * @param props - モデル、現在値、翻訳関数、変更時のコールバック
 * @returns 選択欄
 */
function GrokContextPicker(props: {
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
function EffortSelect(props: {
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
function CodexContextInput(props: {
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
function SubagentSpeedSelect(props: {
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
function ModelListItem(props: ModelRowProps) {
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

/**
 * Embedded section of the account manager dialog. It owns the model draft
 * (visibility, effort, context, tools) but not its submission: the dialog
 * collects the draft through the handle and saves it with the account edits
 * in one go, so there is a single Save/Cancel pair.
 */
export const ProviderModelEditor = forwardRef<ProviderModelEditorHandle, Props>(
	function ProviderModelEditor(
		{ provider, rpc, t, disabled = false, globalContextWindow, onDirtyChange },
		ref,
	) {
		const [catalog, setCatalog] = useState<Catalog>();
		const [draft, setDraft] = useState<ProviderPreferences>({});
		const [contexts, setContexts] = useState<Record<string, string>>({});
		const [efforts, setEfforts] = useState<Record<string, string>>({});
		const [query, setQuery] = useState("");
		const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
		const [revealedInvalidModel, setRevealedInvalidModel] = useState<string>();
		const [editingName, setEditingName] = useState<string>();
		const idPrefix = useId();
		const [busy, setBusy] = useState(false);
		const [dirty, setDirty] = useState(false);
		const [error, setError] = useState("");
		const generation = useRef(0);
		useEffect(
			() => () => {
				generation.current++;
			},
			[],
		);
		useEffect(() => {
			onDirtyChange?.(dirty);
		}, [dirty, onDirtyChange]);

		const reset = useCallback((data: Catalog) => {
			setCatalog(data);
			setExpanded(new Set());
			setRevealedInvalidModel(undefined);
			setDraft(data.settings);
			setEfforts(
				Object.fromEntries(
					data.models.map((model) => [model.id, model.configured ?? ""]),
				),
			);
			setContexts(
				Object.fromEntries(
					Object.entries(data.settings.contextWindows ?? {}).map(
						([id, value]) => [id, String(value)],
					),
				),
			);
			setDirty(false);
		}, []);

		const load = useCallback(
			async (force = false) => {
				const request = ++generation.current;
				setBusy(true);
				setError("");
				try {
					const data = await callSubscriptionsAuth<Catalog>(
						rpc,
						"providerSettings",
						{ provider, force },
					);
					if (generation.current === request) {
						reset(data);
					}
				} catch (error) {
					if (generation.current === request) {
						setError(String(error instanceof Error ? error.message : error));
					}
				} finally {
					if (generation.current === request) {
						setBusy(false);
					}
				}
			},
			[provider, rpc, reset],
		);

		function edit(next: ProviderPreferences) {
			setDraft(next);
			setDirty(true);
		}

		useEffect(() => {
			void load();
		}, [load]);

		useImperativeHandle(
			ref,
			() => ({
				collect() {
					if (!catalog || !dirty) {
						return { efforts: [] };
					}
					const parsed = parseContextWindows(contexts);
					if ("invalid" in parsed) {
						const model = parsed.invalid;
						setExpanded((previous) => new Set(previous).add(model));
						setRevealedInvalidModel(model);
						setError(t("modelsContextInvalid", { model }));
						return undefined;
					}
					setError("");
					setRevealedInvalidModel(undefined);
					return buildModelDraft({
						catalog,
						draft,
						windows: parsed.windows,
						efforts,
						provider,
					});
				},
			}),
			[catalog, dirty, draft, contexts, efforts, provider, t],
		);

		const allModels = catalog?.models ?? [];
		const known = new Set(allModels.map((model) => model.id));
		const savedIds = savedModelIds(
			draft.visibleModels,
			draft.modelDisplayNames,
			draft.subagentSpeeds,
		);
		const missing = savedIds
			.filter((id) => !known.has(id))
			.map((id) => ({ id, name: id }) as ModelRow);
		const customName = (id: string): string => {
			const names = draft.modelDisplayNames;
			return names !== undefined && Object.hasOwn(names, id)
				? (names[id] ?? "")
				: "";
		};
		const editName = (id: string, value: string) => {
			const names: Record<string, string> = Object.assign(
				Object.create(null),
				draft.modelDisplayNames,
			);
			if (value.trim()) {
				names[id] = value;
			} else {
				delete names[id];
			}
			edit({ ...draft, modelDisplayNames: names });
		};
		const displayName = (model: ModelRow) =>
			customName(model.id).trim() || model.name;
		const models = [...allModels, ...missing]
			.filter(
				(model) =>
					model.id === editingName ||
					model.id === revealedInvalidModel ||
					`${model.name} ${model.id} ${customName(model.id)}`
						.toLowerCase()
						.includes(query.trim().toLowerCase()),
			)
			.sort(
				(a, b) =>
					displayName(b).localeCompare(displayName(a), undefined, {
						sensitivity: "base",
						numeric: true,
					}) || b.id.localeCompare(a.id),
			);
		const editorState = modelEditorState({
			discovered: allModels.length,
			saved: missing.length,
			matched: models.length,
			accounts: catalog?.accounts ?? [],
		});
		const selected = new Set(
			draft.visibleModels ?? allModels.map((model) => model.id),
		);
		const modelDescriptionId = (id: string) =>
			`${idPrefix}-model-id-${Array.from({ length: id.length }, (_, i) => id.charCodeAt(i).toString(16).padStart(4, "0")).join("")}`;
		const rowHandlers: ModelRowHandlers = {
			toggleVisible(id, checked) {
				const next = new Set(selected);
				if (checked) {
					next.add(id);
				} else {
					next.delete(id);
				}
				edit({ ...draft, visibleModels: [...next] });
			},
			toggleExpanded(id) {
				setExpanded((previous) => {
					const next = new Set(previous);
					if (next.has(id)) {
						next.delete(id);
					} else {
						next.add(id);
					}
					return next;
				});
			},
			editingName: setEditingName,
			editName,
			changeEffort(id, value) {
				setEfforts({ ...efforts, [id]: value });
				setDirty(true);
			},
			changeContext(id, value) {
				setContexts({ ...contexts, [id]: value });
				setDirty(true);
			},
			changeSpeed(id, tier) {
				edit({
					...draft,
					subagentSpeeds: { ...draft.subagentSpeeds, [id]: tier },
				});
			},
		};
		return (
			<div style={{ borderTop: border, marginTop: 12, paddingTop: 12 }}>
				<div style={{ ...actions, gap: 4 }}>
					<h3 style={{ margin: 0 }}>{t("modelsEdit")}</h3>
					<SettingHelp
						title={t("modelsEdit")}
						hint={t("modelsHint")}
						t={t}
						portal={false}
					/>
					<ProviderRefreshButton
						label={t("usageRefresh")}
						disabled={busy || disabled || dirty}
						onClick={() => {
							void load(true);
						}}
					/>
					{busy && <span role="status">{t("modelDefaultsLoading")}</span>}
				</div>
				<div style={{ display: "grid", gap: 12, marginTop: 12 }}>
					{error && <p role="alert">{error}</p>}
					{catalog && (
						<fieldset
							disabled={busy || disabled}
							style={{
								border: 0,
								padding: 0,
								margin: 0,
								minWidth: 0,
								display: "grid",
								gap: 12,
							}}
						>
							<label>
								<input
									type="checkbox"
									checked={draft.visibleModels === undefined}
									onChange={(event) => {
										const next = { ...draft };
										if (event.target.checked) {
											delete next.visibleModels;
										} else {
											next.visibleModels = allModels.map((model) => model.id);
										}
										edit(next);
									}}
								/>{" "}
								{t("modelsAutomatic")}
							</label>
							{editorState.listState === "provider-empty" ? (
								<p className="dsh-subscription-hint">
									{t(editorState.noticeKey)}
								</p>
							) : (
								<>
									<div style={actions}>
										<input
											style={{ flex: "1 1 180px" }}
											value={query}
											onChange={(event) => {
												setQuery(event.target.value);
												setRevealedInvalidModel(undefined);
											}}
											placeholder={t("modelDefaultsFilterPlaceholder")}
											aria-label={t("modelDefaultsFilterPlaceholder")}
										/>
										<button
											type="button"
											onClick={() =>
												edit({
													...draft,
													visibleModels: allModels.map((model) => model.id),
												})
											}
										>
											{t("modelsSelectAll")}
										</button>
										<button
											type="button"
											onClick={() => edit({ ...draft, visibleModels: [] })}
										>
											{t("modelsSelectNone")}
										</button>
									</div>
									<div
										style={{
											maxHeight: 360,
											overflowY: "auto",
											display: "grid",
											gap: 0,
											alignContent: "start",
										}}
									>
										{models.map((model) => (
											<ModelListItem
												key={model.id}
												model={model}
												provider={provider}
												t={t}
												known={known.has(model.id)}
												selected={selected.has(model.id)}
												expanded={expanded.has(model.id)}
												displayName={displayName(model)}
												customName={customName(model.id)}
												descriptionId={modelDescriptionId(model.id)}
												effort={efforts[model.id] ?? ""}
												context={contexts[model.id] ?? ""}
												draft={draft}
												globalContextWindow={globalContextWindow}
												handlers={rowHandlers}
											/>
										))}
										{models.length === 0 && (
											<span>{t("modelDefaultsFilterEmpty", { query })}</span>
										)}
									</div>
								</>
							)}
							{provider === "codex" && <small>{t("modelsContextHint")}</small>}
							{provider === "grok" && (
								<small>{t("modelsContextGrokHint")}</small>
							)}
							{catalog.tools.length > 0 && (
								<div style={{ display: "grid", gap: 8 }}>
									<div
										style={{ display: "flex", alignItems: "center", gap: 4 }}
									>
										<strong>{t("modelsTools")}</strong>
										<SettingHelp
											title={t("modelsTools")}
											hint={t("modelsToolsHint")}
											t={t}
											portal={false}
										/>
									</div>
									<div className="dsh-subscription-tools">
										{catalog.tools.map((tool) => (
											<label key={tool}>
												<input
													type="checkbox"
													checked={draft.tools?.[tool] !== false}
													onChange={(event) =>
														edit({
															...draft,
															tools: {
																...draft.tools,
																[tool]: event.target.checked,
															},
														})
													}
												/>
												<ToolIcon tool={tool} />
												<span>{t(toolLabelKey(tool))}</span>
											</label>
										))}
									</div>
								</div>
							)}
						</fieldset>
					)}
				</div>
			</div>
		);
	},
);
