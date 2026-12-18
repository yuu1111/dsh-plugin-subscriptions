import type { SubscriptionProvider } from "../../types.js";
import { ProviderActionIcon } from "../common/ProviderActionIcon.js";
import { SettingHelp } from "../common/SettingHelp.js";
import { SubscriptionLoginInput } from "./SubscriptionLoginInput.js";
import type { SectionTranslate } from "./translate.js";

interface ProviderActionsProps {
	defaultGlmStation: "bigmodel" | "zai";
	id: SubscriptionProvider;
	providerDisabled: boolean;
	busy: boolean;
	accountCount: number;
	toggleBusy: boolean;
	t: SectionTranslate;
	onEnable: () => void;
	onLogin: (method?: "oauth" | "keychain", input?: string) => void;
	onManage: () => void;
	onDisable: () => void;
	onCancel: () => void;
}

/**
 * ログイン処理が進行中でないプロバイダーのログインボタン
 *
 * @param props - プロバイダー、アカウント数、ログインのコールバック
 * @returns ログインまたはアカウント追加の操作欄
 */
function AddAccountButtons(props: ProviderActionsProps) {
	const { id, t, onLogin } = props;
	if (id === "qwen" || id === "glm") {
		return (
			<SubscriptionLoginInput
				provider={id}
				defaultGlmStation={props.defaultGlmStation}
				t={t}
				onLogin={(input) => onLogin(undefined, input)}
			/>
		);
	}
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
 * プロバイダーカードの見出しに並ぶ操作ボタン
 *
 * @param props - プロバイダーの状態と各操作のコールバック
 * @returns 見出しの操作ボタンを並べた行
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
