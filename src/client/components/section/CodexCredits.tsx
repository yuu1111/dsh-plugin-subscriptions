import { selectResetCredit } from "../../../core/codex-reset.js";
import { resetActionBlock } from "../../lib/section/reset-action.js";
import { sectionStyles } from "../../styles/section-styles.js";
import type { ProviderUsage } from "../../types.js";
import { creditBalanceText } from "../common/quota-display.js";
import type { SectionTranslate } from "./translate.js";

type ResetCredit = NonNullable<ProviderUsage["resetCredits"]>[number];

/**
 * リセットクレジット 1 件の行
 *
 * @param props - クレジットと使用ボタンの状態
 * @returns クレジットの行
 */
function ResetCreditRow(props: {
	credit: ResetCredit;
	isNext: boolean;
	resetBusy: boolean;
	checking: boolean;
	resetBlock: ReturnType<typeof resetActionBlock>;
	onPrepareReset: (() => void) | undefined;
	t: SectionTranslate;
}) {
	const { credit, isNext, resetBusy, checking, resetBlock, onPrepareReset, t } =
		props;
	const resetDisabled = resetBusy || resetBlock !== undefined;
	return (
		<div className="subscriptions-reset-row">
			<span>
				{credit.expiresAt === undefined
					? t("resetCreditExpiryUnknown")
					: t("resetCreditExpires", {
							date: new Date(credit.expiresAt).toLocaleString(),
						})}
			</span>
			{isNext && onPrepareReset !== undefined && (
				<button
					type="button"
					aria-disabled={resetDisabled}
					title={t(
						resetBusy ? "resetUseChecking" : (resetBlock ?? "resetUseReady"),
					)}
					style={{
						height: 22,
						minHeight: 22,
						padding: "0 7px",
						opacity: resetDisabled ? 0.35 : 1,
						cursor: resetDisabled ? "not-allowed" : "pointer",
					}}
					onClick={() => {
						if (!resetDisabled) {
							onPrepareReset();
						}
					}}
				>
					{checking ? t("resetUseChecking") : t("resetUseButton")}
				</button>
			)}
		</div>
	);
}

interface CodexCreditsProps {
	usage: ProviderUsage | undefined;
	accountKey: string;
	resetBusy: boolean;
	resetAccount: string | undefined;
	resetMessage: string;
	onPrepareReset: (() => void) | undefined;
	t: SectionTranslate;
}

/**
 * Codex アカウント 1 件で使えるリセットクレジットの折りたたみ式一覧
 *
 * @param props - クレジットの状態と使用時のコールバック
 * @returns details 要素
 */
function ResetCreditList(
	props: Omit<CodexCreditsProps, "resetMessage"> & {
		balance: string | undefined;
		resetCount: string;
	},
) {
	const {
		usage,
		accountKey,
		resetBusy,
		resetAccount,
		onPrepareReset,
		balance,
		resetCount,
		t,
	} = props;
	const sortedCredits = [...(usage?.resetCredits ?? [])].sort(
		(a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity),
	);
	const now = Date.now();
	const nextReset =
		selectResetCredit(sortedCredits, now) ??
		sortedCredits.find((c) => c.expiresAt === undefined || c.expiresAt > now);
	const resetBlock =
		usage && onPrepareReset ? resetActionBlock(usage) : "resetUseRefresh";
	return (
		<details className="subscriptions-reset-credits">
			<summary>
				{balance !== undefined && <span>{balance}</span>}
				<span className="subscriptions-reset-count">
					<span>{resetCount}</span>
					<span className="subscriptions-reset-disclosure">
						<span className="subscriptions-reset-expand">
							{t("modelsExpand")}
						</span>
						<span className="subscriptions-reset-collapse">
							{t("modelsCollapse")}
						</span>
						<svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16">
							<path
								d="m4 6 4 4 4-4"
								fill="none"
								stroke="currentColor"
								strokeWidth="1.5"
								strokeLinecap="round"
								strokeLinejoin="round"
							/>
						</svg>
					</span>
				</span>
			</summary>
			<div className="subscriptions-reset-list">
				{sortedCredits.map((credit, index) => (
					<ResetCreditRow
						key={credit.id ?? index}
						credit={credit}
						isNext={credit === nextReset}
						resetBusy={resetBusy}
						checking={resetBusy && resetAccount === accountKey}
						resetBlock={resetBlock}
						onPrepareReset={onPrepareReset}
						t={t}
					/>
				))}
			</div>
		</details>
	);
}

/**
 * Codex アカウント 1 件のクレジット残高とリセットクレジットの概要
 *
 * @param props - 使用状況のスナップショットとリセットの状態
 * @returns 概要欄
 *   表示する内容がなければ null
 */
export function CodexCredits(props: CodexCreditsProps) {
	const { usage, accountKey, resetAccount, resetMessage, t } = props;
	const balance = creditBalanceText(usage?.credits, t);
	const hasCreditInfo =
		balance !== undefined || usage?.resetCredits !== undefined;
	const showMessage =
		props.onPrepareReset !== undefined &&
		resetAccount === accountKey &&
		!!resetMessage;
	if (!hasCreditInfo && !showMessage) {
		return null;
	}
	const creditCount = usage?.resetCredits?.length ?? 0;
	const resetCount =
		creditCount === 1
			? t("resetCreditAvailable")
			: t("resetCreditsAvailable", { count: creditCount });
	return (
		<div
			className="subscriptions-credit-summary"
			style={sectionStyles.statusLine}
		>
			{creditCount > 0 ? (
				<ResetCreditList {...props} balance={balance} resetCount={resetCount} />
			) : (
				hasCreditInfo && (
					<div className="subscriptions-credit-line">
						{balance !== undefined && <span>{balance}</span>}
						{usage?.resetCredits !== undefined && (
							<span className="subscriptions-reset-count">{resetCount}</span>
						)}
					</div>
				)
			)}
			{showMessage && (
				<p role="status" style={sectionStyles.statusLine}>
					{resetMessage}
				</p>
			)}
		</div>
	);
}
