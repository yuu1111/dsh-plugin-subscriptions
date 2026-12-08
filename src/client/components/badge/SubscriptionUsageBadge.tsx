/**
 * Subscription usage badge: a stats pill in the composer's dock
 * (`conversation.composer.dock`), modelled on the host's own token-usage
 * pill. Collapsed, it shows the rate-limit windows of the provider behind the
 * session's CURRENT model (a GPT model → Codex usage, a Claude model → Claude
 * usage); clicking it opens a trigger-anchored dialog listing every logged-in
 * account of every provider, with long window lists collapsed into previews,
 * the current provider first and the default account (starred) first within
 * a provider. Model-scoped Antigravity usage follows the current model.
 *
 * Usage rides the `subscriptions-auth` `status` + `usage` endpoints on a slow
 * poll (the server shares its cache across UI surfaces); the current model
 * comes from ui-model-selection's `modelDirectories` service on a quicker
 * poll, since the host pushes nothing on a model switch. Renders nothing when
 * the selected provider has no logged-in accounts. Unknown quotas stay explicit.
 *
 * The collapsed pill summarizes signed-in accounts, never an aggregate pool
 * percentage. A single account readout stays down to the provider name and its
 * percentages: the default/listed source, the window labels, the freshness note
 * and the overflow count all live in the dialog the pill opens, because the
 * composer stats row leaves very little horizontal room.
 * Every color resolves through a `--dsw-*` design token and every
 * user-visible string goes through the locale `t` of the
 * 'settings.subscriptions' namespace.
 */

import * as primitives from "@deepseek-ai/dsh-client-ui-primitives/client";
import { useDismissOnOutsidePointer } from "@deepseek-ai/dsh-client-ui-primitives/client";
import type {
	PropsLocale,
	PropsRuntime,
} from "@deepseek-ai/dsh-client-ui-slots";
import type { ComponentType } from "react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { defined } from "../../../core/defined.js";
import { useBadgePosition } from "../../hooks/use-badge-position.js";
import { useComposerStatsRow } from "../../hooks/use-composer-stats-row.js";
import { useModelSelection } from "../../hooks/use-model-selection.js";
import { useUsageDisplays } from "../../hooks/use-usage-displays.js";
import { hostIcon } from "../../lib/host-icons.js";
import {
	collapsedDisplays,
	compactSegment,
	expandedDisplays,
	fallbackTranslate,
	retainSubscriptionSelection,
} from "../../lib/usage-badge-display.js";
import type {
	SubscriptionUsageBadgeInjected,
	Translate,
} from "../../lib/usage-badge-types.js";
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

/**
 * DSH renamed the data icon in 0.1.7; retain older supported hosts too.
 *
 * @param icons - ホストが提供するアイコン群
 * @returns データアイコンのコンポーネント
 */
export function usageBadgeIcon(icons: {
	IconDataOutlineRegular?: ComponentType;
	IconDataOutline16?: ComponentType;
}): ComponentType {
	return hostIcon(icons, "DataOutline");
}

const UsageBadgeIcon = usageBadgeIcon(primitives);

/** Distance between the trigger's top edge and the dialog's bottom (host stat dialogs use the same). */
const PANEL_GAP = 8;

/** Distance kept between the dialog and each viewport edge. */
const PANEL_MARGIN = 12;

/**
 * Props delivered by the slot outlet + inject + the locale seat.
 */
export type SubscriptionUsageBadgeProps =
	PropsRuntime<"conversation.composer.dock"> &
		Partial<SubscriptionUsageBadgeInjected> &
		Partial<PropsLocale<"settings.subscriptions">>;

/**
 * The composer subscription-usage badge: a pill reading e.g. `Codex · 13% used / 25% used`
 * for the current model's provider, opening a dialog with every provider's
 * accounts and their windows, including unavailable telemetry.
 */
export function SubscriptionUsageBadge({
	rpc,
	currentModel,
	t,
}: SubscriptionUsageBadgeProps) {
	const translate: Translate = t ?? fallbackTranslate;
	const displayMode = useUsageBadgeMode();
	const quotaMode = useQuotaDisplayMode();
	useQuotaClock();
	const { displays, refresh } = useUsageDisplays(rpc, displayMode);
	const { selection, lastSubscription } = useModelSelection(currentModel);
	const current = selection?.provider;
	const badgeSelection = retainSubscriptionSelection(
		lastSubscription,
		selection,
	);
	const [open, setOpen] = useState(false);
	const [hover, setHover] = useState(false);
	const rootRef = useRef<HTMLSpanElement | null>(null);
	const panelRef = useRef<HTMLDivElement | null>(null);
	// Always-rendered, invisible marker in the dock: locates the composer bar
	// (and the host stats row inside it) even while the pill itself is portaled.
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

	const seat = <span ref={seatRef} style={styles.seat} aria-hidden />;
	const collapsed = collapsedDisplays(displays, badgeSelection?.provider);
	const visible = displayMode !== "hidden" && collapsed.length > 0;

	useEffect(() => {
		if (!visible) {
			setOpen(false);
		}
	}, [visible]);

	if (!visible) {
		return seat;
	}

	const label = compactSegment(
		defined(collapsed[0], "collapsed[0] is missing"),
		badgeSelection?.model,
		translate,
		quotaMode,
	);
	// The dialog opens from the badge, so it follows the provider and model the
	// badge shows (the subscription this view retained while the shell reports no
	// current model at all).
	const expanded = expandedDisplays(displays, badgeSelection?.provider);
	const title = translate("usageBadgeTitle");

	const toggle = (): void => {
		const next = !open;
		setOpen(next);
		if (next) {
			void refresh();
		}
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
				aria-label={`${title} · ${label}`}
				title={title}
				onMouseEnter={() => {
					setHover(true);
				}}
				onMouseLeave={() => {
					setHover(false);
				}}
				onClick={toggle}
			>
				<UsageBadgeIcon />
				<span style={styles.label}>{label}</span>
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
												key={`${d.provider}:${badgeSelection?.model ?? ""}`}
												windows={account.windows}
												model={
													d.provider === badgeSelection?.provider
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
