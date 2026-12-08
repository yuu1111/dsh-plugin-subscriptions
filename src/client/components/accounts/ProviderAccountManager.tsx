import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import { useId, useRef, useState } from "react";
import { CODEX_DEFAULT_MAX_TOKENS } from "../../../settings/codex-budget-defaults.js";
import type { AccountPreferences } from "../../../settings/provider-settings.js";
import { useAccountCatalog } from "../../hooks/use-account-catalog.js";
import { useAccountDrafts } from "../../hooks/use-account-drafts.js";
import { useManagerDialog } from "../../hooks/use-manager-dialog.js";
import type { SubscriptionsKey } from "../../i18n/locales.js";
import {
	accountId,
	accountTabs,
	budgetBlocksSave,
	hasPendingChanges,
	parseBudget,
	resolveActiveAccount,
} from "../../lib/account-manager-state.js";
import { submitSettings } from "../../lib/account-settings-save.js";
import {
	dialogLayout,
	providerSettingsCss,
} from "../../styles/provider-settings-styles.js";
import type { SubscriptionProvider } from "../../types.js";
import { SubscriptionTabs } from "../common/SubscriptionTabs.js";
import {
	BudgetField,
	CacheTtlSection,
	DialogFooter,
	DisplayNameSection,
} from "./AccountDialogSections.js";
import { AccountPanel } from "./AccountPanel.js";
import type { ProviderModelEditorHandle } from "./ProviderModelEditor.js";
import { ProviderModelEditor } from "./ProviderModelEditor.js";

interface Props {
	provider: SubscriptionProvider;
	name: string;
	// Changes when the connected account set changes while the dialog is open.
	accountsVersion?: string;
	rpc: ConnectionHandle["rpc"];
	t: (key: SubscriptionsKey, params?: Record<string, unknown>) => string;
	onClose: () => void;
}

const { stack, actions } = dialogLayout;

type CollectedModels = NonNullable<
	ReturnType<ProviderModelEditorHandle["collect"]>
>;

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
	const title = useId();
	const description = useId();
	const cacheTtlId = useId();
	const displayNameId = useId();
	const tabIdPrefix = useId();
	const contextWindowId = useId();
	const outputReserveId = useId();
	const [changes, setChanges] = useState<Record<string, AccountPreferences>>(
		{},
	);
	const [saving, setSaving] = useState(false);
	const [saveError, setSaveError] = useState("");
	const [modelsDirty, setModelsDirty] = useState(false);
	const drafts = useAccountDrafts();
	const {
		displayName,
		setDisplayName,
		nameDirty,
		setNameDirty,
		cacheTtl,
		setCacheTtl,
		cacheTtlDirty,
		setCacheTtlDirty,
		contextWindow,
		setContextWindow,
		outputReserve,
		setOutputReserve,
		contextDirty,
		setContextDirty,
		reserveDirty,
		setReserveDirty,
	} = drafts;
	const [budgetSubmitted, setBudgetSubmitted] = useState(false);
	const saveLock = useRef(false);
	const editor = useRef<ProviderModelEditorHandle>(null);
	const { dialog, alive } = useManagerDialog();
	const {
		catalog,
		selectedAccount,
		setSelectedAccount,
		tabRefs,
		loading,
		error,
		retry,
	} = useAccountCatalog({
		provider,
		rpc,
		accountsVersion,
		dialog,
		initialize: drafts.initialize,
		t,
	});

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
					<button type="button" onClick={() => retry()}>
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
