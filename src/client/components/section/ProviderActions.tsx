import type { SubscriptionProvider } from "../../types.js";
import { ProviderActionIcon } from "../common/ProviderActionIcon.js";
import { SettingHelp } from "../common/SettingHelp.js";
import type { SectionTranslate } from "./translate.js";

interface ProviderActionsProps {
	id: SubscriptionProvider;
	providerDisabled: boolean;
	busy: boolean;
	accountCount: number;
	toggleBusy: boolean;
	t: SectionTranslate;
	onEnable: () => void;
	onLogin: (method?: "oauth" | "keychain") => void;
	onManage: () => void;
	onDisable: () => void;
	onCancel: () => void;
}

/**
 * The login buttons of a provider that is not mid-login.
 *
 * @param props - the provider, its account count, and the login callback.
 * @returns the login or add-account controls.
 */
function AddAccountButtons(props: ProviderActionsProps) {
	const { id, t, onLogin } = props;
	if (props.accountCount === 0) {
		return (
			<button
				type="button"
				onClick={() => {
					onLogin();
				}}
			>
				{t("login")}
			</button>
		);
	}
	if (id === "claude") {
		return (
			<>
				<div className="dsh-subscription-add-account">
					<SettingHelp
						title={t("addAccountOAuth")}
						hint={t("addAccountHint")}
						t={t}
					/>
					<button
						type="button"
						onClick={() => {
							onLogin("oauth");
						}}
					>
						<ProviderActionIcon icon="add" />
						{t("addAccountOAuth")}
					</button>
				</div>
				<button
					type="button"
					onClick={() => {
						onLogin("keychain");
					}}
				>
					{t("addAccountKeychain")}
				</button>
			</>
		);
	}
	return (
		<div className="dsh-subscription-add-account">
			<SettingHelp title={t("addAccount")} hint={t("addAccountHint")} t={t} />
			<button
				type="button"
				onClick={() => {
					onLogin();
				}}
			>
				<ProviderActionIcon icon="add" />
				{t("addAccount")}
			</button>
		</div>
	);
}

/**
 * The action buttons in a provider card header.
 *
 * @param props - the provider state and action callbacks.
 * @returns the header action row.
 */
export function ProviderActions(props: ProviderActionsProps) {
	const { id, providerDisabled, busy, toggleBusy, t } = props;
	if (providerDisabled) {
		return (
			<div className="dsh-subscription-provider-actions">
				<button
					type="button"
					disabled={toggleBusy}
					aria-haspopup="dialog"
					onClick={props.onEnable}
				>
					{t("antigravityEnable")}
				</button>
			</div>
		);
	}
	return (
		<div className="dsh-subscription-provider-actions">
			{!busy && <AddAccountButtons {...props} />}
			{/* 与同排其它按钮一致：登录/取消进行中不开第二个写配置的弹窗. */}
			{!busy && (
				<button type="button" aria-haspopup="dialog" onClick={props.onManage}>
					<ProviderActionIcon icon="manage" />
					{t("accountsManage")}
				</button>
			)}
			{!busy && id === "antigravity" && (
				<button type="button" disabled={toggleBusy} onClick={props.onDisable}>
					{t("antigravityDisable")}
				</button>
			)}
			{busy && (
				<button type="button" onClick={props.onCancel}>
					{t("cancel")}
				</button>
			)}
		</div>
	);
}
