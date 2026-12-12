import type { PromptCacheTtlSetting } from "../../../settings/preferences-types.js";
import type { Translate } from "../../lib/usage/usage-format.js";
import { dialogLayout } from "../../styles/provider-settings-styles.js";
import { SettingHelp } from "../common/SettingHelp.js";

const { border, stack, actions } = dialogLayout;

const PROMPT_CACHE_TTLS: readonly PromptCacheTtlSetting[] = ["5m", "1h"];

/**
 * 保存とキャンセルのボタンを持つダイアログの下部
 *
 * @param props - 保存エラー、保存中か、保存の可否、各操作の処理
 * @returns ダイアログのフッター
 */
export function DialogFooter(props: {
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
export function DisplayNameSection(props: {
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
export function CacheTtlSection(props: {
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
export function BudgetField(props: {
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
