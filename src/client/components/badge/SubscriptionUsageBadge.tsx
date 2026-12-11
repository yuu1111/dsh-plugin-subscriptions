/**
 * サブスクリプション使用量バッジ
 *
 * コンポーザーのドック
 * （`conversation.composer.dock`）に、ホストのトークン使用量表示に倣った
 * ピル型の統計表示を置く
 *
 * 閉じている間はセッションで現在選択中のモデルの
 * プロバイダーに対応するレート制限のウィンドウを表示する（GPT モデルなら Codex、Claude なら Claude）
 * クリックすると、トリガーに位置を合わせたダイアログに全プロバイダーの
 * ログイン済みアカウントを表示する
 *
 * 長いウィンドウ一覧はプレビューに折りたたみ、
 * 現在のプロバイダー、各プロバイダーの既定アカウント（星印付き）をそれぞれ先頭に置く
 * モデル単位の Antigravity 使用状況は、現在選択中のモデルに合わせる
 *
 * 使用状況は `subscriptions-auth` の `status` と `usage` エンドポイントを長めの間隔で
 * ポーリングして取得する（サーバーは画面間でキャッシュを共有する）
 *
 * モデル切り替えは
 * ホストから通知されないため、現在のモデルは ui-model-selection の `modelDirectories`
 * サービスを短めの間隔でポーリングして取得する
 *
 * 選択中のプロバイダーにログイン済み
 * アカウントがなければ何も描画しない
 *
 * 不明なクォータは不明と表示する
 *
 * 閉じた状態のピルはログイン済みアカウントの使用状況を要約し、プール全体の
 * 合算比率は表示しない
 *
 * 1 アカウント分の表示はプロバイダー名と割合だけに絞る
 * コンポーザーの統計行は横幅に余裕がないため、既定か一覧掲載かの区別、
 * ウィンドウのラベル、データの鮮度、プレビューから省略した件数は、
 * ピルを開いた先のダイアログで表示する
 * すべての色に `--dsw-*` デザイントークンを使う
 * ユーザーに表示する文言はすべて、'settings.subscriptions' 名前空間の
 * ロケールに対応した `t` で取得する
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
 * DSH 0.1.7 でデータアイコンが改名されたため、サポート対象の旧ホストにも対応する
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

/** トリガーの上端とダイアログの下端の間隔（ホストの統計ダイアログと同じ） */
const PANEL_GAP = 8;

/** ダイアログとビューポートの各端の間に確保する余白 */
const PANEL_MARGIN = 12;

/**
 * スロットの描画側から渡されるプロパティ
 *
 * 注入された依存関係とロケール情報を含む
 */
export type SubscriptionUsageBadgeProps =
	PropsRuntime<"conversation.composer.dock"> &
		Partial<SubscriptionUsageBadgeInjected> &
		Partial<PropsLocale<"settings.subscriptions">>;

/**
 * コンポーザーのサブスクリプション使用量バッジ
 *
 * 現在のモデルのプロバイダーについて、
 * `Codex · 13% used / 25% used` のように表示する
 *
 * 開くと全プロバイダーの
 * アカウントとそのウィンドウが並び、テレメトリを取得できないものも表示する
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
