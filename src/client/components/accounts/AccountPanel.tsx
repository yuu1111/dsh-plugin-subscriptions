import type { AccountPreferences } from "../../../settings/provider-settings.js";
import type { AccountCatalogRow } from "../../lib/account-preferences.js";
import {
	accountModelRows,
	accountPoolSelection,
} from "../../lib/account-preferences.js";
import type { Translate } from "../../lib/usage-format.js";
import { dialogLayout } from "../../styles/provider-settings-styles.js";
import type { SubscriptionProvider } from "../../types.js";

const { border, stack, actions } = dialogLayout;

/**
 * アカウント一件分の設定パネル
 *
 * @param props - 対象アカウント、設定、表示状態、編集時の処理
 * @returns アカウントのタブパネル
 */
export function AccountPanel(props: {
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
