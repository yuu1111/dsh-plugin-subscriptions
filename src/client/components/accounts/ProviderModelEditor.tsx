import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import {
	forwardRef,
	useCallback,
	useEffect,
	useId,
	useImperativeHandle,
	useRef,
	useState,
} from "react";
import type { ProviderPreferences } from "../../../settings/preferences-types.js";
import type { SubscriptionsKey } from "../../i18n/locales.js";
import type {
	ModelDraft,
	ModelEditorCatalog,
	ModelRow,
} from "../../lib/model-editor-draft.js";
import {
	buildModelDraft,
	modelDescriptionId,
	parseContextWindows,
	toolLabelKey,
} from "../../lib/model-editor-draft.js";
import { modelEditorState, savedModelIds } from "../../lib/model-filter.js";
import { callSubscriptionsAuth } from "../../lib/subscriptions-rpc.js";
import {
	modelEditorActions as actions,
	modelEditorBorder as border,
} from "../../styles/model-editor-styles.js";
import type { SubscriptionProvider } from "../../types.js";
import { ProviderRefreshButton } from "../common/ProviderRefreshButton.js";
import { SettingHelp } from "../common/SettingHelp.js";
import type { ModelRowHandlers } from "./ModelListItem.js";
import { ModelListItem } from "./ModelListItem.js";
import { ToolIcon } from "./ToolIcon.js";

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
 * モデルエディターが親に公開するハンドル
 */
export interface ProviderModelEditorHandle {
	// Validate and collect the draft without mutating it, so a failed submit
	// keeps every edit. Returns undefined when a value is invalid; the editor
	// shows the reason itself.
	collect(): ModelDraft | undefined;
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
		const [catalog, setCatalog] = useState<ModelEditorCatalog>();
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

		const reset = useCallback((data: ModelEditorCatalog) => {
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
					const data = await callSubscriptionsAuth<ModelEditorCatalog>(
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
		const describeModel = (id: string) => modelDescriptionId(idPrefix, id);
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
												descriptionId={describeModel(model.id)}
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
