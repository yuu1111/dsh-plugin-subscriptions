import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import {
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { defined } from "../../../core/defined.js";
import { CODEX_DEFAULT_MAX_TOKENS } from "../../../settings/codex-budget-defaults.js";
import type {
	AccountPreferences,
	PromptCacheTtlSetting,
	ProviderPreferences,
} from "../../../settings/provider-settings.js";
import type { SubscriptionsKey } from "../../i18n/locales.js";
import type { AccountCatalogRow } from "../../lib/account-preferences.js";
import {
	accountModelRows,
	accountPoolSelection,
	mergeAccountChanges,
	mergeLatestAccounts,
} from "../../lib/account-preferences.js";
import { notifyDisplayNameChange } from "../../lib/display-name-events.js";
import { callSubscriptionsAuth } from "../../lib/subscriptions-rpc.js";
import {
	dialogLayout,
	providerSettingsCss,
} from "../../styles/provider-settings-styles.js";
import type { SubscriptionProvider } from "../../types.js";
import { SettingHelp } from "../common/SettingHelp.js";
import { SubscriptionTabs } from "../common/SubscriptionTabs.js";
import type { ProviderModelEditorHandle } from "./ProviderModelEditor.js";
import { ProviderModelEditor } from "./ProviderModelEditor.js";

interface Catalog {
	settings: ProviderPreferences;
	accounts: AccountCatalogRow[];
	// Claude only: what "follow config" currently resolves to.
	promptCacheTtlDefault?: PromptCacheTtlSetting;
}

const PROMPT_CACHE_TTLS: readonly PromptCacheTtlSetting[] = ["5m", "1h"];

interface Props {
	provider: SubscriptionProvider;
	name: string;
	// Changes when the connected account set changes while the dialog is open.
	accountsVersion?: string;
	rpc: ConnectionHandle["rpc"];
	t: (key: SubscriptionsKey, params?: Record<string, unknown>) => string;
	onClose: () => void;
}

const { border, stack, actions } = dialogLayout;

type Translate = Props["t"];

type CollectedModels = NonNullable<
	ReturnType<ProviderModelEditorHandle["collect"]>
>;

interface SettingsDrafts {
	nameDirty: boolean;
	displayName: string;
	cacheTtlDirty: boolean;
	cacheTtl: PromptCacheTtlSetting | "";
	contextDirty: boolean;
	contextWindow: string;
	reserveDirty: boolean;
	outputReserve: string;
}

/**
 * 予算入力を数値へ変換する 空は上書きなしで、指数・小数・符号・安全でない整数は拒否する
 *
 * @param value - 入力文字列
 * @returns 正の安全な整数(不正または空なら undefined)
 */
function parseBudget(value: string): number | undefined {
	if (!/^[0-9]+$/.test(value)) {
		return undefined;
	}
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * 選択中だったアカウントのタブまたはパネルにフォーカスがあるかを調べる
 *
 * @param previous - 選択中だったアカウントのキー
 * @param tabs - アカウントのキーごとのタブ要素
 * @returns フォーカスがそのアカウントの中にあれば true
 */
function focusInAccount(
	previous: string,
	tabs: Record<string, HTMLButtonElement>,
): boolean {
	const focus = document.activeElement;
	const oldTab = tabs[previous];
	const oldPanel = oldTab?.getAttribute("aria-controls");
	return (
		focus === oldTab ||
		!!(oldPanel && document.getElementById(oldPanel)?.contains(focus))
	);
}

/**
 * 最新の設定へ入力欄とアカウントの変更を重ねて保存用の設定を作る
 *
 * @param base - 最新設定にモデル編集の内容を反映した設定
 * @param latest - 保存直前に読み直した最新の設定
 * @param changes - アカウントごとの未保存の変更
 * @param drafts - 入力欄の値と変更フラグ
 * @returns 保存用の設定
 */
function composeSettings(
	base: ProviderPreferences,
	latest: ProviderPreferences,
	changes: Record<string, AccountPreferences>,
	drafts: SettingsDrafts,
) {
	const {
		displayName: _staleName,
		promptCacheTtl: _staleTtl,
		contextWindow: _staleContext,
		defaultMaxTokens: _staleReserve,
		enabled: _staleEnabled,
		...rest
	} = mergeAccountChanges(base, changes);
	const savedName = drafts.nameDirty
		? drafts.displayName.trim()
		: latest.displayName;
	const savedTtl = drafts.cacheTtlDirty
		? drafts.cacheTtl
		: latest.promptCacheTtl;
	const savedContext = drafts.contextDirty
		? parseBudget(drafts.contextWindow)
		: latest.contextWindow;
	const savedReserve = drafts.reserveDirty
		? parseBudget(drafts.outputReserve)
		: latest.defaultMaxTokens;
	return {
		...rest,
		...(latest.enabled === true ? { enabled: true } : {}),
		...(savedName ? { displayName: savedName } : {}),
		...(savedTtl ? { promptCacheTtl: savedTtl } : {}),
		...(savedContext === undefined ? {} : { contextWindow: savedContext }),
		...(savedReserve === undefined ? {} : { defaultMaxTokens: savedReserve }),
	};
}

/**
 * モデルごとの既定の努力度を順に保存する
 *
 * @param rpc - 接続の RPC
 * @param provider - 対象のプロバイダー
 * @param efforts - 保存するモデルと努力度の一覧
 * @param alive - ダイアログがまだ開いているかの参照
 * @param progress - 保存済み件数の記録先
 * @returns 途中でダイアログが閉じられたら false
 */
async function saveModelEfforts(
	rpc: ConnectionHandle["rpc"],
	provider: SubscriptionProvider,
	efforts: CollectedModels["efforts"],
	alive: { current: boolean },
	progress: { savedEfforts: number },
): Promise<boolean> {
	for (const { model, effort } of efforts) {
		await callSubscriptionsAuth(rpc, "setModelDefault", {
			provider,
			model,
			...(effort ? { effort } : {}),
		});
		progress.savedEfforts++;
		if (!alive.current) {
			return false;
		}
	}
	return true;
}

/**
 * モデルエディターの下書きを集める エディターがなければ保存対象の努力度は空になる
 *
 * @param editor - モデルエディターのハンドル
 * @returns 集めた下書き(検証に失敗したら undefined)
 */
function collectModels(
	editor: ProviderModelEditorHandle | null,
): CollectedModels | undefined {
	return editor === null ? { efforts: [] } : editor.collect();
}

/**
 * 保存の失敗をユーザー向けのメッセージにする
 *
 * @param error - 捕捉したエラー
 * @param savedEfforts - 失敗までに保存できた努力度の件数
 * @param t - 翻訳関数
 * @returns 表示するメッセージ
 */
function saveFailureMessage(
	error: unknown,
	savedEfforts: number,
	t: Translate,
): string {
	const message = errorText(error);
	return (
		(savedEfforts ? `${t("modelsPartialSave")} ` : "") +
		t("accountsSaveFailed", { message })
	);
}

interface PersistRequest {
	rpc: ConnectionHandle["rpc"];
	provider: SubscriptionProvider;
	models: CollectedModels;
	alive: { current: boolean };
	progress: { savedEfforts: number };
	changes: Record<string, AccountPreferences>;
	drafts: SettingsDrafts;
}

/**
 * 努力度の保存、最新設定の読み直し、設定の書き込みを順に行う
 *
 * @param request - 保存に必要な接続、下書き、変更
 * @returns 書き込んだ設定(途中でダイアログが閉じられたら undefined)
 */
async function persistSettings(request: PersistRequest) {
	const { rpc, provider, models, alive, progress, changes, drafts } = request;
	if (
		!(await saveModelEfforts(rpc, provider, models.efforts, alive, progress))
	) {
		return undefined;
	}
	// Re-read before writing: another client may have saved since this
	// dialog loaded, and a stale snapshot must never be written back.
	const latest = await callSubscriptionsAuth<Catalog>(rpc, "providerSettings", {
		provider,
	});
	if (!alive.current) {
		return undefined;
	}
	const base =
		models.settings === undefined
			? latest.settings
			: mergeLatestAccounts(models.settings, latest.settings);
	const settings = composeSettings(base, latest.settings, changes, drafts);
	await callSubscriptionsAuth(rpc, "setProviderSettings", {
		provider,
		settings,
	});
	return settings;
}

/**
 * 表示中のアカウントを決める 選択が無効なら先頭のアカウントにする
 *
 * @param catalog - 読み込み済みのカタログ
 * @param selected - 選択中のアカウントのキー
 * @returns 表示するアカウントのキー
 */
function resolveActiveAccount(
	catalog: Catalog | undefined,
	selected: string | undefined,
): string | undefined {
	return catalog?.accounts.some((account) => account.key === selected)
		? selected
		: catalog?.accounts[0]?.key;
}

/**
 * アカウントの識別子を DOM の id に使える文字列へ変える
 *
 * @param key - アカウントのキー
 * @returns UTF-16 単位を十六進にした文字列(空なら "empty")
 */
function accountId(key: string): string {
	// Encode UTF-16 units rather than using raw account identifiers in DOM ids.
	return (
		Array.from({ length: key.length }, (_, index) =>
			key.charCodeAt(index).toString(16).padStart(4, "0"),
		).join("") || "empty"
	);
}

/**
 * 未保存の変更があるかを調べる
 *
 * @param changes - アカウントごとの未保存の変更
 * @param dirtyFlags - 各入力欄の変更フラグ
 * @returns 保存すべき変更があれば true
 */
function hasPendingChanges(
	changes: Record<string, AccountPreferences>,
	dirtyFlags: boolean[],
): boolean {
	return Object.keys(changes).length > 0 || dirtyFlags.some(Boolean);
}

/**
 * Codex の予算入力が不正で保存を止めるべきかを調べる
 *
 * @param provider - 対象のプロバイダー
 * @param contextInvalid - コンテキスト長の入力が不正か
 * @param reserveInvalid - 出力予約の入力が不正か
 * @returns 保存を止めるなら true
 */
function budgetBlocksSave(
	provider: SubscriptionProvider,
	contextInvalid: boolean,
	reserveInvalid: boolean,
): boolean {
	return provider === "codex" && (contextInvalid || reserveInvalid);
}

interface SubmitUi {
	onClose: () => void;
	setSaveError: (message: string) => void;
	setSaving: (saving: boolean) => void;
	saveLock: { current: boolean };
	t: Translate;
}

/**
 * 設定を保存し、結果に応じてダイアログを閉じるかエラーを表示する
 *
 * @param request - 保存に必要な接続、下書き、変更
 * @param ui - 画面の状態を操作するコールバック
 */
async function submitSettings(
	request: PersistRequest,
	ui: SubmitUi,
): Promise<void> {
	const { alive, progress, provider } = request;
	try {
		const settings = await persistSettings(request);
		if (settings === undefined) {
			return;
		}
		notifyDisplayNameChange(provider, settings.displayName);
		if (alive.current) {
			ui.onClose();
		}
	} catch (error) {
		if (alive.current) {
			ui.setSaveError(saveFailureMessage(error, progress.savedEfforts, ui.t));
		}
	} finally {
		ui.saveLock.current = false;
		if (alive.current) {
			ui.setSaving(false);
		}
	}
}

/**
 * タブに表示するアカウントの一覧を作る
 *
 * @param catalog - 読み込み済みのカタログ
 * @param changes - アカウントごとの未保存の変更
 * @returns タブの定義
 */
function accountTabs(
	catalog: Catalog,
	changes: Record<string, AccountPreferences>,
) {
	return catalog.accounts.map((account) => {
		const alias = (
			changes[account.key] ?? catalog.settings.accounts?.[account.key]
		)?.alias?.trim();
		return {
			key: account.key,
			id: accountId(account.key),
			label: alias || account.label,
			ariaLabel: alias ? `${alias} — ${account.label}` : account.label,
		};
	});
}

/**
 * 捕捉した値を表示用の文字列にする
 *
 * @param error - 捕捉した値
 * @returns エラーのメッセージ、またはその文字列表現
 */
function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * 保存とキャンセルのボタンを持つダイアログの下部
 *
 * @param props - 保存エラー、保存中か、保存の可否、各操作の処理
 * @returns ダイアログのフッター
 */
function DialogFooter(props: {
	saveError: string;
	saving: boolean;
	disabled: boolean;
	onClose: () => void;
	onSave: () => void;
	t: Translate;
}) {
	const { saveError, saving, disabled, onClose, onSave, t } = props;
	return (
		<footer
			style={{
				...stack,
				gap: 8,
				borderTop: border,
				padding: "14px 0 8px",
				position: "sticky",
				bottom: 0,
				background: "var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1))",
			}}
		>
			{saveError && <p role="alert">{saveError}</p>}
			<div style={{ ...actions, justifyContent: "flex-end" }}>
				<button type="button" disabled={saving} onClick={onClose}>
					{t("cancel")}
				</button>
				<button
					type="button"
					className="dsh-subscription-primary"
					disabled={disabled}
					onClick={onSave}
				>
					{saving ? t("modelDefaultsSaving") : t("modelsSave")}
				</button>
			</div>
		</footer>
	);
}

/**
 * 表示名の入力欄
 *
 * @param props - 入力欄の id と値、変更時の処理
 * @returns 表示名のセクション
 */
function DisplayNameSection(props: {
	id: string;
	name: string;
	value: string;
	onChange: (value: string) => void;
	t: Translate;
}) {
	const { id, name, value, onChange, t } = props;
	return (
		<section style={{ ...stack, gap: 6, paddingBottom: 8 }}>
			<div style={{ ...actions, gap: 4 }}>
				<label htmlFor={id}>
					<strong>{t("subscriptionDisplayName")}</strong>
				</label>
				<SettingHelp
					title={t("subscriptionDisplayName")}
					hint={t("subscriptionDisplayNameHint")}
					t={t}
					portal={false}
				/>
			</div>
			<div style={actions}>
				<input
					id={id}
					maxLength={80}
					value={value}
					placeholder={name}
					style={{ flex: "1 1 200px" }}
					onChange={(event) => onChange(event.target.value)}
				/>
				<button type="button" disabled={!value} onClick={() => onChange("")}>
					{t("displayNameReset")}
				</button>
			</div>
		</section>
	);
}

/**
 * Claude のプロンプトキャッシュ TTL の選択欄
 *
 * @param props - 選択欄の id と値、既定値、変更時の処理
 * @returns キャッシュ TTL のセクション
 */
function CacheTtlSection(props: {
	id: string;
	value: PromptCacheTtlSetting | "";
	defaultTtl: PromptCacheTtlSetting | undefined;
	onChange: (value: PromptCacheTtlSetting | "") => void;
	t: Translate;
}) {
	const { id, value, defaultTtl, onChange, t } = props;
	return (
		<section style={{ ...stack, gap: 6, paddingBottom: 8 }}>
			{/* Not a wrapping label: a select's accessible name would otherwise repeat its selected option. */}
			<label htmlFor={id}>
				<strong>{t("claudePromptCacheTtl")}</strong>
			</label>
			<select
				id={id}
				value={value}
				style={{ justifySelf: "start" }}
				onChange={(event) =>
					onChange(event.target.value as PromptCacheTtlSetting | "")
				}
			>
				<option value="">
					{t("claudePromptCacheTtlDefault", { ttl: defaultTtl ?? "5m" })}
				</option>
				{PROMPT_CACHE_TTLS.map((ttl) => (
					<option key={ttl} value={ttl}>
						{t(`claudePromptCacheTtl${ttl}`)}
					</option>
				))}
			</select>
			<small className="dsh-subscription-hint">
				{t("claudePromptCacheTtlHint")}
			</small>
		</section>
	);
}

/**
 * Codex の予算を入力する欄
 *
 * @param props - 入力欄の id、ラベル、値、検証状態、変更時の処理
 * @returns 予算入力のブロック
 */
function BudgetField(props: {
	id: string;
	label: string;
	hint: string;
	value: string;
	placeholder: string;
	showError: boolean;
	onChange: (value: string) => void;
	t: Translate;
}) {
	const { id, label, hint, value, placeholder, showError, onChange, t } = props;
	return (
		<div style={{ ...stack, gap: 6 }}>
			<div style={{ ...actions, gap: 4 }}>
				<label htmlFor={id}>{label}</label>
				<SettingHelp title={label} hint={hint} t={t} portal={false} />
			</div>
			<input
				id={id}
				type="text"
				inputMode="numeric"
				value={value}
				placeholder={placeholder}
				aria-describedby={showError ? `${id}-error` : undefined}
				aria-invalid={showError || undefined}
				onChange={(event) => onChange(event.target.value)}
			/>
			{showError && (
				<small id={`${id}-error`} role="alert">
					{t("codexBudgetInvalid")}
				</small>
			)}
		</div>
	);
}

/**
 * アカウント一件分の設定パネル
 *
 * @param props - 対象アカウント、設定、表示状態、編集時の処理
 * @returns アカウントのタブパネル
 */
function AccountPanel(props: {
	account: AccountCatalogRow;
	preferences: AccountPreferences;
	provider: SubscriptionProvider;
	tabIdPrefix: string;
	accountDomId: string;
	active: boolean;
	edit: (key: string, next: AccountPreferences) => void;
	t: Translate;
}) {
	const {
		account,
		preferences,
		provider,
		tabIdPrefix,
		accountDomId,
		active,
		edit,
		t,
	} = props;
	const selected = accountPoolSelection(preferences, account.models, provider);
	const models = accountModelRows(account, preferences, provider).sort(
		(a, b) =>
			b.name.localeCompare(a.name, undefined, {
				sensitivity: "base",
				numeric: true,
			}) || b.id.localeCompare(a.id),
	);
	return (
		<div
			role="tabpanel"
			id={`${tabIdPrefix}-panel-${accountDomId}`}
			aria-labelledby={`${tabIdPrefix}-tab-${accountDomId}`}
			hidden={!active}
		>
			<fieldset
				style={{
					...stack,
					border,
					borderRadius: "var(--dsw-radius-lg, 12px)",
					padding: 14,
					margin: 0,
				}}
			>
				<legend
					style={{
						padding: "0 6px",
						overflowWrap: "anywhere",
						maxWidth: "100%",
					}}
				>
					{account.label}
				</legend>
				{account.unavailable && (
					<p className="dsh-subscription-hint">
						{t("accountsCatalogUnavailable")}
					</p>
				)}
				<label style={{ ...stack, gap: 6 }}>
					<span className="dsh-subscription-label">{t("accountsAlias")}</span>
					<input
						value={preferences.alias ?? ""}
						placeholder={account.label}
						onChange={(event) => {
							const next = { ...preferences };
							if (event.target.value.trim()) {
								next.alias = event.target.value;
							} else {
								delete next.alias;
							}
							edit(account.key, next);
						}}
					/>
				</label>
				<label>
					<input
						type="checkbox"
						checked={preferences.poolEnabled !== false}
						onChange={(event) =>
							edit(account.key, {
								...preferences,
								poolEnabled: event.target.checked,
							})
						}
					/>{" "}
					{t("accountsPoolEnabled")}
				</label>
				<label>
					<input
						type="checkbox"
						checked={preferences.independentEntry === true}
						onChange={(event) =>
							edit(account.key, {
								...preferences,
								independentEntry: event.target.checked,
							})
						}
					/>{" "}
					{t("accountsIndependent")}
				</label>
				<p className="dsh-subscription-hint">{t("accountsIndependentHint")}</p>
				<details>
					<summary style={{ cursor: "pointer", fontSize: 13 }}>
						{t("accountsModels")} ·{" "}
						{preferences.poolModels === undefined
							? t("accountsModelsAll")
							: t("accountsModelsCount", { count: selected.size })}
					</summary>
					<div style={{ ...stack, marginTop: 12 }}>
						<p className="dsh-subscription-hint">{t("accountsModelsHint")}</p>
						<label>
							<input
								type="checkbox"
								checked={preferences.poolModels === undefined}
								onChange={(event) => {
									const next = { ...preferences };
									if (event.target.checked) {
										delete next.poolModels;
									} else {
										next.poolModels = account.models.map((model) => model.id);
									}
									edit(account.key, next);
								}}
							/>{" "}
							{t("accountsModelsAutomatic")}
						</label>
						<div style={actions}>
							<button
								type="button"
								onClick={() =>
									edit(account.key, {
										...preferences,
										poolModels: models.map((model) => model.id),
									})
								}
							>
								{t("modelsSelectAll")}
							</button>
							<button
								type="button"
								onClick={() =>
									edit(account.key, {
										...preferences,
										poolModels: [],
									})
								}
							>
								{t("modelsSelectNone")}
							</button>
						</div>
						<div
							style={{
								...stack,
								gap: 8,
								maxHeight: 240,
								overflowY: "auto",
							}}
						>
							{models.map((model) => (
								<label key={model.id} style={{ overflowWrap: "anywhere" }}>
									<input
										type="checkbox"
										checked={selected.has(model.id)}
										onChange={(event) => {
											const next = new Set(selected);
											if (event.target.checked) {
												next.add(model.id);
											} else {
												next.delete(model.id);
											}
											edit(account.key, {
												...preferences,
												poolModels: [...next],
											});
										}}
									/>{" "}
									{model.name}
									{model.unavailable && ` (${t("modelsUnavailable")})`}
								</label>
							))}
							{models.length === 0 && (
								<p className="dsh-subscription-hint">{t("accountsNoModels")}</p>
							)}
						</div>
					</div>
				</details>
			</fieldset>
		</div>
	);
}

/**
 * Native top-layer dialog provides keyboard containment, Escape and focus restoration.
 */
export function ProviderAccountManager({
	provider,
	name,
	accountsVersion,
	rpc,
	t,
	onClose,
}: Props) {
	const dialog = useRef<HTMLDialogElement>(null);
	const title = useId();
	const description = useId();
	const cacheTtlId = useId();
	const displayNameId = useId();
	const tabIdPrefix = useId();
	const [selectedAccount, setSelectedAccount] = useState<string>();
	const selectedAccountRef = useRef<string>();
	selectedAccountRef.current = selectedAccount;
	const tabRefs = useRef<Record<string, HTMLButtonElement>>({});
	const restoreAccountFocus = useRef(false);
	const initialized = useRef(false);
	const contextWindowId = useId();
	const outputReserveId = useId();
	const [catalog, setCatalog] = useState<Catalog>();
	const [changes, setChanges] = useState<Record<string, AccountPreferences>>(
		{},
	);
	const [loading, setLoading] = useState(true);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState("");
	const [saveError, setSaveError] = useState("");
	const [attempt, setAttempt] = useState(0);
	const [modelsDirty, setModelsDirty] = useState(false);
	const [displayName, setDisplayName] = useState("");
	const [nameDirty, setNameDirty] = useState(false);
	// '' follows the plugin config; otherwise an explicit TTL.
	const [cacheTtl, setCacheTtl] = useState<PromptCacheTtlSetting | "">("");
	const [cacheTtlDirty, setCacheTtlDirty] = useState(false);
	const [contextWindow, setContextWindow] = useState("");
	const [outputReserve, setOutputReserve] = useState("");
	const [contextDirty, setContextDirty] = useState(false);
	const [reserveDirty, setReserveDirty] = useState(false);
	const [budgetSubmitted, setBudgetSubmitted] = useState(false);
	const alive = useRef(true);
	const saveLock = useRef(false);
	const editor = useRef<ProviderModelEditorHandle>(null);
	const refetchKey = `${attempt}:${accountsVersion ?? ""}`;
	const translate = useRef(t);
	translate.current = t;
	useEffect(() => {
		alive.current = true;
		const element = defined(dialog.current, "dialog.current is missing");
		const previous = document.activeElement;
		element.showModal();
		return () => {
			alive.current = false;
			element.close();
			if (previous instanceof HTMLElement && previous.isConnected) {
				previous.focus();
			}
		};
	}, []);
	const applyCatalog = useCallback((data: Catalog) => {
		// Keep all drafts when another client connects or disconnects an account.
		if (!initialized.current) {
			setDisplayName(data.settings.displayName ?? "");
			setCacheTtl(data.settings.promptCacheTtl ?? "");
			setContextWindow(data.settings.contextWindow?.toString() ?? "");
			setOutputReserve(data.settings.defaultMaxTokens?.toString() ?? "");
			initialized.current = true;
		}
		const previous = selectedAccountRef.current;
		if (
			previous !== undefined &&
			!data.accounts.some((account) => account.key === previous)
		) {
			restoreAccountFocus.current = focusInAccount(previous, tabRefs.current);
			setSelectedAccount(data.accounts[0]?.key);
		} else if (previous === undefined) {
			setSelectedAccount(data.accounts[0]?.key);
		}
		setCatalog(data);
	}, []);

	useEffect(() => {
		let current = true;
		setLoading(refetchKey !== "");
		setError("");
		void callSubscriptionsAuth<Catalog>(rpc, "providerSettings", { provider })
			.then((data) => {
				if (current) {
					applyCatalog(data);
				}
			})
			.catch((error) => {
				if (current) {
					setError(
						translate.current("accountsLoadFailed", {
							message: errorText(error),
						}),
					);
				}
			})
			.finally(() => {
				if (current) {
					setLoading(false);
				}
			});
		return () => {
			current = false;
		};
	}, [provider, rpc, refetchKey, applyCatalog]);
	useLayoutEffect(() => {
		if (catalog === undefined || !restoreAccountFocus.current) {
			return;
		}
		restoreAccountFocus.current = false;
		if (selectedAccount !== undefined && tabRefs.current[selectedAccount]) {
			tabRefs.current[selectedAccount].focus();
		} else {
			dialog.current
				?.querySelector<HTMLButtonElement>("header button")
				?.focus();
		}
	}, [catalog, selectedAccount]);

	const contextInvalid =
		contextWindow !== "" && parseBudget(contextWindow) === undefined;
	const reserveInvalid =
		outputReserve !== "" && parseBudget(outputReserve) === undefined;

	function edit(key: string, next: AccountPreferences) {
		setChanges((current) => ({ ...current, [key]: next }));
	}

	/**
	 * One submit for both drafts: the model editor's (visibility, effort,
	 * context, tools) and this dialog's account edits. A failure keeps the
	 * dialog open with every edit intact.
	 */

	async function save() {
		if (saveLock.current) {
			return;
		}
		if (budgetBlocksSave(provider, contextInvalid, reserveInvalid)) {
			setBudgetSubmitted(true);
			return;
		}
		// An invalid model draft (e.g. a malformed context window) blocks the
		// whole submit; the editor shows the reason next to the field.
		const models = collectModels(editor.current);
		if (models === undefined) {
			return;
		}
		saveLock.current = true;
		setSaving(true);
		setSaveError("");
		await submitSettings(
			{
				rpc,
				provider,
				models,
				alive,
				progress: { savedEfforts: 0 },
				changes,
				drafts: {
					nameDirty,
					displayName,
					cacheTtlDirty,
					cacheTtl,
					contextDirty,
					contextWindow,
					reserveDirty,
					outputReserve,
				},
			},
			{ onClose, setSaveError, setSaving, saveLock, t },
		);
	}

	const pending = hasPendingChanges(changes, [
		modelsDirty,
		nameDirty,
		cacheTtlDirty,
		contextDirty,
		reserveDirty,
	]);
	const activeAccount = resolveActiveAccount(catalog, selectedAccount);
	return (
		<dialog
			className="dsh-subscription-manager"
			ref={dialog}
			aria-labelledby={title}
			aria-describedby={description}
			onCancel={(event) => {
				if (saveLock.current) {
					event.preventDefault();
				}
			}}
			onClose={onClose}
			style={{
				width: 900,
				maxWidth: "calc(100vw - 32px)",
				maxHeight: "calc(100dvh - 32px)",
				overflow: "auto",
			}}
		>
			<style>{providerSettingsCss}</style>
			<div style={{ ...stack, padding: 20 }}>
				<header style={{ ...actions, justifyContent: "space-between" }}>
					<h2 id={title} style={{ margin: 0 }}>
						{t("accountsTitle", { provider: name })}
					</h2>
					<button type="button" disabled={saving} onClick={onClose}>
						{t("imageClose")}
					</button>
				</header>
				<p id={description} className="dsh-subscription-hint">
					{t("accountsHint")}
				</p>
				{error && <p role="alert">{error}</p>}
				{loading && (
					<p role="status" className="dsh-subscription-hint">
						{t("accountsLoading")}
					</p>
				)}
				{!loading && (!catalog || !!error) && (
					<button
						type="button"
						onClick={() => setAttempt((value) => value + 1)}
					>
						{t("modelDefaultsRetry")}
					</button>
				)}
				{catalog && (
					<fieldset
						disabled={saving}
						style={{ ...stack, border: 0, margin: 0, padding: 0 }}
					>
						<DisplayNameSection
							id={displayNameId}
							name={name}
							value={displayName}
							onChange={(value) => {
								setDisplayName(value);
								setNameDirty(true);
							}}
							t={t}
						/>
						{provider === "claude" && (
							<CacheTtlSection
								id={cacheTtlId}
								value={cacheTtl}
								defaultTtl={catalog.promptCacheTtlDefault}
								onChange={(value) => {
									setCacheTtl(value);
									setCacheTtlDirty(true);
								}}
								t={t}
							/>
						)}
						{catalog.accounts.length === 0 && (
							<p className="dsh-subscription-hint">{t("accountsEmpty")}</p>
						)}
						{catalog.accounts.length > 0 && (
							<SubscriptionTabs
								prefix={tabIdPrefix}
								label={t("accountsTabs")}
								scrollLeftLabel={t("scrollAccountsLeft")}
								scrollRightLabel={t("scrollAccountsRight")}
								active={activeAccount}
								onSelect={setSelectedAccount}
								tabRefs={tabRefs}
								tabs={accountTabs(catalog, changes)}
							/>
						)}
						{catalog.accounts.map((account) => (
							<AccountPanel
								key={account.key}
								account={account}
								preferences={
									changes[account.key] ??
									catalog.settings.accounts?.[account.key] ??
									{}
								}
								provider={provider}
								tabIdPrefix={tabIdPrefix}
								accountDomId={accountId(account.key)}
								active={activeAccount === account.key}
								edit={edit}
								t={t}
							/>
						))}
						{provider === "codex" && (
							<section style={{ ...stack, gap: 10, paddingBottom: 8 }}>
								<h3 style={{ margin: 0 }}>{t("codexModelDefaults")}</h3>
								<div
									style={{
										display: "grid",
										gridTemplateColumns:
											"repeat(auto-fit, minmax(min(100%, 240px), 1fr))",
										gap: 12,
										alignItems: "start",
									}}
								>
									<BudgetField
										id={contextWindowId}
										label={t("codexGlobalContext")}
										hint={t("codexGlobalContextHint")}
										value={contextWindow}
										placeholder={t("codexContextDefault")}
										showError={budgetSubmitted && contextInvalid}
										onChange={(value) => {
											setContextWindow(value);
											setContextDirty(true);
										}}
										t={t}
									/>
									<BudgetField
										id={outputReserveId}
										label={t("codexOutputReserve")}
										hint={t("codexOutputReserveHint")}
										value={outputReserve}
										placeholder={t("codexBudgetDefault", {
											value: CODEX_DEFAULT_MAX_TOKENS.toLocaleString(),
										})}
										showError={budgetSubmitted && reserveInvalid}
										onChange={(value) => {
											setOutputReserve(value);
											setReserveDirty(true);
										}}
										t={t}
									/>
								</div>
							</section>
						)}
					</fieldset>
				)}
				<ProviderModelEditor
					ref={editor}
					provider={provider}
					rpc={rpc}
					t={t}
					disabled={saving}
					globalContextWindow={parseBudget(contextWindow)}
					onDirtyChange={setModelsDirty}
				/>
				<DialogFooter
					saveError={saveError}
					saving={saving}
					disabled={loading || saving || !pending}
					onClose={onClose}
					onSave={() => {
						void save();
					}}
					t={t}
				/>
			</div>
		</dialog>
	);
}
