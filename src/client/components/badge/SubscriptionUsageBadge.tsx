import {
	IconDataOutlineRegular as UsageBadgeIcon,
	useDismissOnOutsidePointer,
} from "@deepseek-ai/dsh-client-ui-primitives/client";
import type {
	PropsLocale,
	PropsRuntime,
} from "@deepseek-ai/dsh-client-ui-slots";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { defined } from "../../../core/defined.js";
import { useBadgePosition } from "../../hooks/use-badge-position.js";
import { useComposerStatsRow } from "../../hooks/use-composer-stats-row.js";
import { useModelSelection } from "../../hooks/use-model-selection.js";
import { useUsageDisplays } from "../../hooks/use-usage-displays.js";
import { compactQuotaRows } from "../../lib/badge/compact-quota.js";
import {
	collapsedDisplays,
	compactSegment,
	expandedDisplays,
	fallbackTranslate,
	retainSubscriptionSelection,
} from "../../lib/badge/usage-badge-display.js";
import type {
	ModelSelection,
	SubscriptionUsageBadgeInjected,
	Translate,
} from "../../lib/badge/usage-badge-types.js";
import {
	budgetTargetLine,
	usageBadgeStyle,
} from "../../state/compact-quota-preferences.js";
import {
	useQuotaDisplayMode,
	useUsageBadgeMode,
} from "../../state/usage-badge-preferences.js";
import { subscriptionChromeCss } from "../../styles/provider-settings-styles.js";
import {
	MEASURE_STYLE,
	usageBadgeStyles as styles,
} from "../../styles/usage-badge-styles.js";
import {
	creditBalanceText,
	UsageFreshness,
	useQuotaClock,
} from "../common/quota-display.js";
import { AccountMeta } from "./AccountMeta.js";
import { AccountWindows } from "./AccountWindows.js";
import { CodexExhaustionNotice } from "./CodexExhaustionNotice.js";
import { CompactQuotaBars, compactQuotaLabel } from "./CompactQuotaBars.js";

/**
 * トリガーの上端とダイアログの下端の間隔（ホストの統計ダイアログと同じ）
 */
const PANEL_GAP = 8;

/**
 * ダイアログとビューポートの各端の間に確保する余白
 */
const PANEL_MARGIN = 12;

/**
 * スロットの描画側から渡されるプロパティ
 */
type BadgeViewProps = Partial<SubscriptionUsageBadgeInjected> &
	Partial<PropsLocale<"settings.subscriptions">> & {
		header?: boolean;
		selectedModel?: ModelSelection | undefined;
	};

export type SubscriptionUsageBadgeProps =
	PropsRuntime<"conversation.composer.dock"> & BadgeViewProps;

/**
 * コンポーザーのサブスクリプション使用量バッジ
 */
export function SubscriptionUsageBadge({
	rpc,
	currentModel,
	header = false,
	selectedModel,
	t,
}: BadgeViewProps) {
	const translate: Translate = t ?? fallbackTranslate;
	const displayMode = useUsageBadgeMode();
	const quotaMode = useQuotaDisplayMode();
	const now = useQuotaClock();
	const pillStyle = usageBadgeStyle.useValue();
	const showTarget = budgetTargetLine.useValue() === "on";
	const { displays, refresh, refreshing, failure } = useUsageDisplays(
		rpc,
		displayMode,
	);
	const model = useModelSelection(header ? undefined : currentModel);
	const selection = header ? selectedModel : model.selection;
	const current = selection?.provider;
	const badgeSelection = retainSubscriptionSelection(
		header ? undefined : model.lastSubscription,
		selection,
	);
	const [open, setOpen] = useState(false);
	const [hover, setHover] = useState(false);
	const rootRef = useRef<HTMLSpanElement | null>(null);
	const panelRef = useRef<HTMLDivElement | null>(null);
	const seatRef = useRef<HTMLSpanElement | null>(null);

	const pos = useBadgePosition(
		open,
		rootRef,
		panelRef,
		PANEL_GAP,
		PANEL_MARGIN,
	);
	useDismissOnOutsidePointer(rootRef, open, setOpen, panelRef);
	useEffect(() => {
		if (!open) {
			return;
		}
		const onKeyDown = (event: KeyboardEvent): void => {
			if (event.key === "Escape") {
				setOpen(false);
			}
		};
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("keydown", onKeyDown);
		};
	}, [open]);

	const statsRow = useComposerStatsRow(seatRef);

	const seat = header ? null : (
		<span ref={seatRef} style={styles.seat} aria-hidden />
	);
	const [collapsed] = collapsedDisplays(displays, badgeSelection?.provider);
	const visible =
		displayMode !== "hidden" &&
		badgeSelection !== undefined &&
		collapsed !== undefined;

	useEffect(() => {
		if (!visible) {
			setOpen(false);
		}
	}, [visible]);

	if (!visible) {
		return seat;
	}

	const label = compactSegment(
		collapsed,
		badgeSelection.model,
		translate,
		quotaMode,
	);
	const expanded = expandedDisplays(displays, badgeSelection.provider);
	const bars =
		pillStyle === "compact" ? compactQuotaRows(collapsed, now, showTarget) : [];
	const badgeLabel = bars.length
		? [
				collapsed.name,
				...bars.map((row) => compactQuotaLabel(row, quotaMode, translate)),
			].join(" · ")
		: label;
	const title = translate("usageBadgeTitle");
	const refreshNote = refreshing
		? translate("usageBadgeRefreshing")
		: failure === undefined
			? undefined
			: translate("usageBadgeRefreshFailed", {
					message: failure || translate("usageBadgeRefreshUnavailable"),
				});

	const toggle = (): void => {
		setOpen((previous) => !previous);
		void refresh();
	};

	const pill = (
		<span ref={rootRef} style={styles.anchor}>
			<style>{subscriptionChromeCss}</style>
			<button
				type="button"
				className="dsh-subscription-usage-pill"
				style={{ ...styles.pill, ...(hover || open ? styles.pillActive : {}) }}
				aria-haspopup="dialog"
				aria-expanded={open}
				aria-busy={refreshing || undefined}
				aria-label={[title, badgeLabel, refreshNote]
					.filter(Boolean)
					.join(" · ")}
				title={refreshNote ?? (bars.length ? badgeLabel : title)}
				onMouseEnter={() => {
					setHover(true);
				}}
				onMouseLeave={() => {
					setHover(false);
				}}
				onClick={toggle}
			>
				<UsageBadgeIcon />
				{bars.length ? (
					<CompactQuotaBars rows={bars} mode={quotaMode} t={translate} />
				) : (
					<span style={styles.label}>{label}</span>
				)}
			</button>
			{open &&
				createPortal(
					<div
						ref={panelRef}
						role="dialog"
						aria-label={title}
						className="dsh-subscription-usage-panel"
						style={{ ...styles.panel, ...(pos ?? MEASURE_STYLE) }}
					>
						<div style={styles.title}>
							<span style={styles.titleLabel}>
								<UsageBadgeIcon />
								{title}
							</span>
						</div>
						<div style={styles.titleRule} aria-hidden />
						{refreshNote !== undefined && <p role="status">{refreshNote}</p>}
						{expanded.map((d, index) => (
							<section
								key={d.provider}
								style={index === 0 ? undefined : styles.section}
							>
								<div style={styles.providerRow}>
									<span style={styles.providerName}>
										{d.name}
										{d.provider === current && (
											<span style={styles.currentTag}>
												{translate("usageBadgeCurrent")}
											</span>
										)}
									</span>
									{d.accounts.length === 1 && (
										<AccountMeta
											account={defined(
												d.accounts[0],
												"d.accounts[0] is missing",
											)}
											translate={translate}
										/>
									)}
								</div>
								<p
									style={{
										...styles.providerMeta,
										whiteSpace: "normal",
										overflow: "visible",
									}}
								>
									{translate("quotaAccountsHint")}
								</p>
								<CodexExhaustionNotice display={d} translate={translate} />
								{d.accounts.map((account, accountIndex) => (
									<div
										key={account.key}
										style={accountIndex === 0 ? undefined : styles.accountBlock}
									>
										{d.accounts.length > 1 && (
											<div style={styles.accountRow}>
												<AccountMeta account={account} translate={translate} />
											</div>
										)}
										<UsageFreshness
											usage={account.usage}
											failed={account.loadFailed === true}
											t={translate}
										/>
										{d.provider === "codex" &&
											creditBalanceText(account.usage?.credits, translate) !==
												undefined && (
												<p style={styles.providerMeta}>
													{creditBalanceText(account.usage?.credits, translate)}
												</p>
											)}
										{!!account.usage?.windows?.length && (
											<AccountWindows
												key={`${d.provider}:${badgeSelection.model}`}
												windows={account.windows}
												model={
													d.provider === badgeSelection.provider
														? badgeSelection.model
														: undefined
												}
												provider={d.provider}
												translate={translate}
												mode={quotaMode}
											/>
										)}
									</div>
								))}
							</section>
						))}
					</div>,
					document.body,
				)}
		</span>
	);

	return (
		<>
			{seat}
			{statsRow?.isConnected ? createPortal(pill, statsRow) : pill}
		</>
	);
}
