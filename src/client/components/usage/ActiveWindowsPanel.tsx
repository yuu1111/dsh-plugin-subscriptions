import { useMemo, useState } from "react";
import type { DashboardActiveWindow } from "../../../usage/usage-dashboard.js";
import {
	computeNiceTicks,
	formatCompactTokens,
	formatCycleAxisLabel,
	formatCycleTimeRange,
	formatPercent,
	formatRelativeDuration,
	formatTokens,
	kindLabel,
	MARKER_KEYS,
	providerAccentColor,
	providerDisplayName,
	quotaProgressTone,
	type Translate,
} from "../../lib/usage-format.js";

/**
 * アクティブウィンドウ一覧の周期種別フィルター
 */
export type CycleKindFilter = "all" | "5h" | "weekly";

interface Props {
	windows: readonly DashboardActiveWindow[];
	now?: number;
	initialKind?: CycleKindFilter;
	initialSelectedId?: string;
	t: Translate;
}

const MAX_CHART_CYCLES = 24;
const CHART_W = 980;
const CHART_H = 290;
const PAD_LEFT = 58;
const PAD_RIGHT = 48;
const PAD_TOP = 26;
const PAD_BOTTOM = 44;
const PLOT_W = CHART_W - PAD_LEFT - PAD_RIGHT;
const PLOT_H = CHART_H - PAD_TOP - PAD_BOTTOM;
const QUOTA_TICKS = [0, 25, 50, 75, 100] as const;

function clampPercent(value: number): number {
	return Math.max(0, Math.min(100, Math.round(value)));
}

function toneStrokeColor(tone: "ok" | "warn" | "danger"): string {
	switch (tone) {
		case "ok":
			return "var(--dsw-alias-state-success-primary, #10b981)";
		case "warn":
			return "var(--dsw-alias-state-warn-primary, #f59e0b)";
		case "danger":
			return "var(--dsw-alias-state-error-primary, #ef4444)";
	}
}

function statusBadge(
	win: DashboardActiveWindow,
	now: number,
	t: Translate,
): { text: string; className: string } {
	switch (win.status) {
		case "open": {
			const countdown =
				win.resetAt !== undefined && win.resetAt > now
					? ` · ${t("usageCycleResetsIn", { time: formatRelativeDuration(win.resetAt - now) })}`
					: "";
			return {
				text: `${t("usageWindowStatusOpen")}${countdown}`,
				className: "dsh-usage-badge dsh-usage-badge-open",
			};
		}
		case "ended-early":
			return {
				text: t("usageWindowStatusEndedEarly"),
				className: "dsh-usage-badge dsh-usage-badge-warn",
			};
		case "closed":
			return {
				text: t("usageWindowStatusClosed"),
				className: "dsh-usage-badge",
			};
	}
}

function cycleKey(win: DashboardActiveWindow, fallbackIndex: number): string {
	return (
		win.id ||
		`${win.provider}:${win.account}:${win.kind}:${win.scope ?? ""}:${fallbackIndex}`
	);
}

function cycleAriaLabel(win: DashboardActiveWindow, t: Translate): string {
	return `${providerDisplayName(win.provider)} · ${win.accountLabel ?? win.account} · ${shortKindTag(win, t)}`;
}

function shortKindTag(win: DashboardActiveWindow, t: Translate): string {
	if (win.kind === "5h") {
		return win.scope ? `5h · ${win.scope}` : "5h";
	}
	if (win.kind === "weekly") {
		return win.scope ? `${t("usageWeekly")} · ${win.scope}` : t("usageWeekly");
	}
	return kindLabel(
		t,
		win.scope === undefined
			? { kind: win.kind }
			: { kind: win.kind, scope: win.scope },
	);
}

/**
 * 有限な割合を 0 から 100 の整数へ丸める
 *
 * @param value - 割合(未定義または非有限なら対象外)
 * @returns 丸めた割合(対象外なら undefined)
 */
function finitePercent(value: number | undefined): number | undefined {
	return value !== undefined && Number.isFinite(value)
		? clampPercent(value)
		: undefined;
}

/**
 * 割合から進捗の色調を決める
 *
 * @param pct - 割合(未定義なら na)
 * @returns 色調
 */
function quotaTone(pct: number | undefined): "ok" | "warn" | "danger" | "na" {
	return pct === undefined ? "na" : quotaProgressTone(pct);
}

/**
 * 割合から線や文字の色を決める
 *
 * @param pct - 割合(未定義なら色を指定しない)
 * @returns CSS の色(未指定なら undefined)
 */
function quotaColor(pct: number | undefined): string | undefined {
	return pct === undefined
		? undefined
		: toneStrokeColor(quotaProgressTone(pct));
}

/**
 * 周期の種別ラベルを返す
 *
 * @param win - 対象の周期
 * @param t - 翻訳関数
 * @returns 種別ラベル
 */
function cycleKindLabel(win: DashboardActiveWindow, t: Translate): string {
	return kindLabel(
		t,
		win.scope === undefined
			? { kind: win.kind }
			: { kind: win.kind, scope: win.scope },
	);
}

/**
 * 周期のアカウント表示を返す(ログアウト済みなら注記を付ける)
 *
 * @param win - 対象の周期
 * @param t - 翻訳関数
 * @returns アカウント表示
 */
function cycleAccountText(win: DashboardActiveWindow, t: Translate): string {
	const label = win.accountLabel ?? win.account;
	return win.loggedIn ? label : t("usageAccountLoggedOut", { account: label });
}

/**
 * 周期の期間表示を返す
 *
 * @param win - 対象の周期
 * @param t - 翻訳関数
 * @returns 期間表示
 */
function cycleTimeRange(win: DashboardActiveWindow, t: Translate): string {
	return formatCycleTimeRange(t, {
		...(win.startsAt === undefined ? {} : { startsAt: win.startsAt }),
		countedFrom: win.countedFrom,
		...(win.endsAt === undefined ? {} : { endsAt: win.endsAt }),
	});
}

/**
 * X 軸ラベルの寄せ方向を決める
 *
 * @param idx - ラベルの周期の位置
 * @param count - 周期の総数
 * @returns SVG の text-anchor 値
 */
function xTickAnchor(idx: number, count: number): "start" | "end" | "middle" {
	if (count <= 4) {
		return "middle";
	}
	if (idx === 0) {
		return "start";
	}
	return idx === count - 1 ? "end" : "middle";
}

/**
 * X 軸に出すラベルの位置を重ならない数に間引く
 *
 * @param n - 周期の総数
 * @returns ラベルを出す周期の位置
 */
function pickXTickIndices(n: number): number[] {
	const indices: number[] = [];
	if (n === 0) {
		return indices;
	}
	const maxLabels = Math.min(n, 8);
	for (let i = 0; i < maxLabels; i++) {
		const idx =
			maxLabels === n ? i : Math.round((i * (n - 1)) / (maxLabels - 1));
		if (indices[indices.length - 1] !== idx) {
			indices.push(idx);
		}
	}
	return indices;
}

/**
 * 割合が定義された周期だけをつなぐ折れ線の区間を作る
 *
 * @param cycles - 時系列順の周期
 * @returns 2 点以上の連続区間
 */
function buildLineSegments(
	cycles: readonly DashboardActiveWindow[],
): { points: string }[] {
	const stepVal = cycles.length > 0 ? PLOT_W / cycles.length : PLOT_W;
	const segments: { points: string }[] = [];
	let currentPts: string[] = [];
	for (const [i, cycle] of cycles.entries()) {
		const pct = cycle.quotaUsedPercent;
		if (pct !== undefined && Number.isFinite(pct)) {
			const cx = PAD_LEFT + i * stepVal + stepVal / 2;
			const cy = PAD_TOP + PLOT_H - (clampPercent(pct) / 100) * PLOT_H;
			currentPts.push(`${cx.toFixed(1)},${cy.toFixed(1)}`);
		} else {
			if (currentPts.length >= 2) {
				segments.push({ points: currentPts.join(" ") });
			}
			currentPts = [];
		}
	}
	if (currentPts.length >= 2) {
		segments.push({ points: currentPts.join(" ") });
	}
	return segments;
}

/**
 * グラフの軸目盛り、X 軸ラベル位置、折れ線区間を計算する
 *
 * @param cycles - 時系列順の周期
 * @returns グラフの描画に使うレイアウト
 */
function computeChartLayout(cycles: readonly DashboardActiveWindow[]): {
	tokenTicks: number[];
	maxTokens: number;
	xTickIndices: number[];
	lineSegments: { points: string }[];
} {
	let peakTok = 0;
	for (const win of cycles) {
		if (win.totalTokens > peakTok) {
			peakTok = win.totalTokens;
		}
	}
	const ticks = computeNiceTicks(peakTok, 4);
	return {
		tokenTicks: ticks,
		maxTokens: ticks[ticks.length - 1] ?? 1,
		xTickIndices: pickXTickIndices(cycles.length),
		lineSegments: buildLineSegments(cycles),
	};
}

/**
 * ホバーと選択の状態から周期の強調表示を決める
 *
 * @param index - 周期の位置
 * @param id - 周期のキー
 * @param hoveredIdx - ホバー中の位置
 * @param selectedId - 選択中のキー
 * @returns 強調と減光の判定
 */
function interactionState(
	index: number,
	id: string,
	hoveredIdx: number | undefined,
	selectedId: string | undefined,
): { isSelected: boolean; emphasized: boolean; dimmed: boolean } {
	const isHovered = hoveredIdx === index;
	const isSelected = selectedId === id;
	const hoverDimmed = hoveredIdx !== undefined && !isHovered;
	const selectDimmed =
		hoveredIdx === undefined && selectedId !== undefined && !isSelected;
	return {
		isSelected,
		emphasized: isHovered || isSelected,
		dimmed: hoverDimmed || selectDimmed,
	};
}

/**
 * 棒グラフの塗りの不透明度を決める
 *
 * @param emphasized - 強調中か
 * @param dimmed - 減光中か
 * @param isCurrent - 進行中の周期か
 * @returns 不透明度
 */
function barFillOpacity(
	emphasized: boolean,
	dimmed: boolean,
	isCurrent: boolean,
): number {
	if (emphasized) {
		return 0.96;
	}
	if (dimmed) {
		return 0.36;
	}
	return isCurrent ? 0.88 : 0.68;
}

interface CycleLayerProps {
	win: DashboardActiveWindow;
	index: number;
	id: string;
	step: number;
	hoveredIdx: number | undefined;
	selectedId: string | undefined;
}

interface CycleBarProps extends CycleLayerProps {
	barWidth: number;
	maxTokens: number;
}

/**
 * 1 周期分の棒、進行中マーカー、プロバイダー色の点を描く
 *
 * @param props - 周期と描画に必要な寸法・状態
 * @returns SVG のグループ
 */
function CycleBar(props: CycleBarProps) {
	const { win, index, id, step, barWidth, maxTokens, hoveredIdx, selectedId } =
		props;
	const slotX = PAD_LEFT + index * step;
	const cx = slotX + step / 2;
	const barX = slotX + (step - barWidth) / 2;
	const barH =
		win.totalTokens > 0 && maxTokens > 0
			? Math.max(3, (win.totalTokens / maxTokens) * PLOT_H)
			: 0;
	const barY = PAD_TOP + PLOT_H - barH;
	const { isSelected, emphasized, dimmed } = interactionState(
		index,
		id,
		hoveredIdx,
		selectedId,
	);
	const providerColor = providerAccentColor(win.provider);

	return (
		<g>
			{emphasized && (
				<rect
					x={slotX + 1}
					y={PAD_TOP}
					width={Math.max(2, step - 2)}
					height={PLOT_H}
					rx={4}
					fill={
						isSelected
							? "var(--dsw-alias-interactive-bg-active, rgba(128,128,128,0.14))"
							: "var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.08))"
					}
				/>
			)}
			{/* Token usage bar */}
			{barH > 0 && (
				<rect
					x={barX}
					y={barY}
					width={barWidth}
					height={barH}
					rx={3.5}
					fill={providerColor}
					fillOpacity={barFillOpacity(emphasized, dimmed, win.isCurrent)}
					stroke={
						win.isCurrent || isSelected
							? "var(--dsw-alias-label-primary)"
							: "none"
					}
					strokeOpacity={win.isCurrent ? 0.6 : 0.85}
					strokeWidth={win.isCurrent || isSelected ? 1.25 : 0}
				/>
			)}

			{/* Active cycle top dot marker */}
			{win.isCurrent && (
				<circle
					cx={cx}
					cy={Math.max(PAD_TOP + 4, barY - 7)}
					r={3}
					fill="var(--dsw-alias-state-success-primary, #10b981)"
				/>
			)}

			{/* Provider color dot beneath baseline */}
			<circle
				cx={cx}
				cy={PAD_TOP + PLOT_H + 10}
				r={2.8}
				fill={providerColor}
				opacity={dimmed ? 0.4 : 0.95}
			/>
		</g>
	);
}

/**
 * 割合の最大値を示す破線と端の目印を描く
 *
 * @param props - 位置と色
 * @returns SVG の断片
 */
function PeakMarker(props: {
	cx: number;
	cy: number;
	peakY: number;
	color: string;
}) {
	const { cx, cy, peakY, color } = props;
	return (
		<>
			<line
				x1={cx}
				x2={cx}
				y1={cy - 4}
				y2={peakY}
				stroke={color}
				strokeWidth="1.25"
				strokeDasharray="2 1.5"
				opacity="0.8"
			/>
			<line
				x1={cx - 3.5}
				x2={cx + 3.5}
				y1={peakY}
				y2={peakY}
				stroke={color}
				strokeWidth="1.5"
				strokeLinecap="round"
			/>
		</>
	);
}

/**
 * 1 周期分のクォータ割合の点を描く(割合がなければ中空の点にする)
 *
 * @param props - 周期と描画に必要な寸法・状態
 * @returns SVG の要素
 */
function QuotaMarker(props: CycleLayerProps) {
	const { win, index, id, step, hoveredIdx, selectedId } = props;
	const cx = PAD_LEFT + index * step + step / 2;
	const { emphasized } = interactionState(index, id, hoveredIdx, selectedId);
	const pct = finitePercent(win.quotaUsedPercent);

	if (pct === undefined) {
		return (
			<circle
				data-quota-na="true"
				cx={cx}
				cy={PAD_TOP + PLOT_H - 4}
				r={emphasized ? 4.2 : 3.2}
				fill="var(--dsw-alias-card-fill, var(--dsw-alias-bg-layer-1))"
				stroke="var(--dsw-alias-label-tertiary)"
				strokeWidth="1.5"
				style={{ pointerEvents: "none" }}
			/>
		);
	}

	const cy = PAD_TOP + PLOT_H - (pct / 100) * PLOT_H;
	const tone = quotaProgressTone(pct);
	const dotColor = toneStrokeColor(tone);
	const peakPct = finitePercent(win.quotaPeakPercent);
	const peakY =
		peakPct !== undefined && peakPct > pct
			? PAD_TOP + PLOT_H - (peakPct / 100) * PLOT_H
			: undefined;

	return (
		<g style={{ pointerEvents: "none" }}>
			{peakY !== undefined && (
				<PeakMarker cx={cx} cy={cy} peakY={peakY} color={dotColor} />
			)}
			<circle
				cx={cx}
				cy={cy}
				r={emphasized ? 6.5 : 5.2}
				fill="var(--dsw-alias-card-fill, var(--dsw-alias-bg-layer-1))"
			/>
			<circle
				data-quota-point="true"
				data-tone={tone}
				cx={cx}
				cy={cy}
				r={emphasized ? 4.8 : 3.6}
				fill={dotColor}
			/>
		</g>
	);
}

/**
 * 進行中の周期を並べた要約ストリップを描く
 *
 * @param props - 進行中の周期、選択中のキー、選択の切り替え、翻訳関数
 * @returns ストリップの要素
 */
function ActiveStrip(props: {
	pills: readonly DashboardActiveWindow[];
	selectedId: string | undefined;
	onToggle: (id: string) => void;
	t: Translate;
}) {
	const { pills, selectedId, onToggle, t } = props;
	return (
		<fieldset
			className="dsh-usage-active-strip"
			style={{ margin: 0, padding: 0, border: 0, minInlineSize: 0 }}
			aria-label={t("usageCyclesActiveStripLabel")}
		>
			<span className="dsh-usage-active-strip-label">
				{t("usageCyclesActiveStripLabel")}
			</span>
			{pills.map((win, idx) => {
				const id = cycleKey(win, idx);
				const pct = finitePercent(win.quotaUsedPercent);
				const accountText = win.accountLabel ?? win.account;
				return (
					<button
						key={id}
						type="button"
						className="dsh-usage-active-pill"
						aria-pressed={selectedId === id}
						title={`${providerDisplayName(win.provider)} · ${accountText} · ${shortKindTag(win, t)}`}
						onClick={() => onToggle(id)}
					>
						<span
							className="dsh-usage-dot"
							style={{
								background: providerAccentColor(win.provider),
							}}
						/>
						<span>{providerDisplayName(win.provider)}</span>
						<span className="dsh-usage-active-pill-kind">
							{shortKindTag(win, t)}
						</span>
						<span className="dsh-usage-active-pill-tok">
							{formatCompactTokens(win.totalTokens)}
						</span>
						<span
							className="dsh-usage-active-pill-pct"
							data-tone={quotaTone(pct)}
						>
							{pct === undefined ? "n/a" : `${pct}%`}
						</span>
					</button>
				);
			})}
		</fieldset>
	);
}

/**
 * ツールチップに出すクォータ使用率の文言を作る
 *
 * @param pct - 使用率(未定義なら n/a)
 * @param peakPct - ピーク率
 * @param t - 翻訳関数
 * @returns 表示文言
 */
function quotaSummaryText(
	pct: number | undefined,
	peakPct: number | undefined,
	t: Translate,
): string {
	if (pct === undefined) {
		return t("usageCycleQuotaNa");
	}
	const used = t("usageCycleQuotaUsed", { percent: pct });
	if (peakPct === undefined || peakPct <= pct) {
		return used;
	}
	return `${used} (${t("usageCycleQuotaPeak", { percent: peakPct })})`;
}

/**
 * ホバー中の周期の詳細を出すツールチップを描く
 *
 * @param props - 周期、位置、総数、現在時刻、翻訳関数
 * @returns ツールチップの要素
 */
function CycleTooltip(props: {
	cycle: DashboardActiveWindow;
	index: number;
	total: number;
	now: number;
	t: Translate;
}) {
	const { cycle, index, total, now, t } = props;
	const badge = statusBadge(cycle, now, t);
	const pct = finitePercent(cycle.quotaUsedPercent);
	const peakPct = finitePercent(cycle.quotaPeakPercent);

	return (
		<div
			className="dsh-usage-tooltip"
			style={
				index > total * 0.54
					? { left: 66, maxWidth: 270 }
					: { right: 56, maxWidth: 270 }
			}
		>
			<div
				style={{
					display: "flex",
					alignItems: "center",
					gap: 6,
					fontWeight: 600,
					marginBottom: 2,
				}}
			>
				<span
					className="dsh-usage-dot"
					style={{
						background: providerAccentColor(cycle.provider),
					}}
				/>
				<span>{providerDisplayName(cycle.provider)}</span>
				<span style={{ opacity: 0.6, fontWeight: 400 }}>·</span>
				<span
					style={{
						overflow: "hidden",
						textOverflow: "ellipsis",
						whiteSpace: "nowrap",
						fontWeight: 500,
					}}
				>
					{cycleAccountText(cycle, t)}
				</span>
			</div>
			<div style={{ opacity: 0.8, marginBottom: 4 }}>
				{cycleKindLabel(cycle, t)} · {badge.text}
			</div>
			<div style={{ opacity: 0.72, marginBottom: 6 }}>
				{cycleTimeRange(cycle, t)}
			</div>
			<div className="dsh-usage-tooltip-row" style={{ fontWeight: 600 }}>
				<span>{t("usageCycleTokensLabel")}</span>
				<span>{formatCompactTokens(cycle.totalTokens)}</span>
			</div>
			<div
				className="dsh-usage-tooltip-row"
				style={{ fontWeight: 600, marginBottom: 4 }}
			>
				<span>{t("usageCycleQuotaLabel")}</span>
				<span style={{ color: quotaColor(pct) }}>
					{quotaSummaryText(pct, peakPct, t)}
				</span>
			</div>
			<div
				style={{
					opacity: 0.78,
					marginBottom: cycle.models.length > 0 ? 4 : 0,
				}}
			>
				{t("usageKpiInputShort")} {formatCompactTokens(cycle.inputTokens)}
				{" · "}
				{t("usageKpiOutputShort")} {formatCompactTokens(cycle.outputTokens)}
				{" · "}
				{t("usageKpiCacheReadShort")}{" "}
				{formatCompactTokens(cycle.cacheReadTokens)}
			</div>
			{cycle.models.slice(0, 2).map((m) => (
				<div
					key={m.model}
					className="dsh-usage-tooltip-row"
					style={{ opacity: 0.85 }}
				>
					<span
						style={{
							overflow: "hidden",
							textOverflow: "ellipsis",
							whiteSpace: "nowrap",
						}}
					>
						{m.model}
					</span>
					<span>
						{formatCompactTokens(m.totalTokens)} ({formatPercent(m.share)})
					</span>
				</div>
			))}
		</div>
	);
}

/**
 * インスペクターのプロバイダー、アカウント、状態、期間、選択解除ボタンを描く
 *
 * @param props - 周期、現在時刻、翻訳関数、選択解除の処理
 * @returns 見出し行の要素
 */
function InspectorTop(props: {
	cycle: DashboardActiveWindow;
	now: number;
	t: Translate;
	onClear: () => void;
}) {
	const { cycle, now, t, onClear } = props;
	const label = cycleKindLabel(cycle, t);
	const accountText = cycleAccountText(cycle, t);
	const badge = statusBadge(cycle, now, t);

	return (
		<div className="dsh-usage-window-top">
			<span className="dsh-usage-window-id">
				<span
					className="dsh-usage-dot"
					style={{
						background: providerAccentColor(cycle.provider),
					}}
				/>
				<span className="dsh-usage-window-provider">
					{providerDisplayName(cycle.provider)}
				</span>
				<span className="dsh-usage-window-sep" aria-hidden="true">
					·
				</span>
				<span className="dsh-usage-window-account" title={accountText}>
					{accountText}
				</span>
			</span>
			<div className="dsh-usage-window-meta">
				<span className="dsh-usage-badge" title={label}>
					{label}
				</span>
				<span className={badge.className}>{badge.text}</span>
				<span className="dsh-usage-dist-sub">{cycleTimeRange(cycle, t)}</span>
				<button
					type="button"
					className="dsh-usage-btn dsh-usage-btn-quiet"
					style={{ minHeight: 24, padding: "0 8px" }}
					onClick={onClear}
				>
					{t("usageCyclesClearSelection")}
				</button>
			</div>
		</div>
	);
}

/**
 * クォータの進捗バーを描く(割合がなければ非表示の枠だけを出す)
 *
 * @param props - 使用率、ピーク率、色調、翻訳関数
 * @returns 進捗バーの要素
 */
function QuotaTrack(props: {
	usedPct: number | undefined;
	peakPct: number | undefined;
	tone: string;
	t: Translate;
}) {
	const { usedPct, peakPct, tone, t } = props;
	const showPeak =
		usedPct !== undefined && peakPct !== undefined && peakPct > usedPct;
	const accessibility =
		usedPct === undefined
			? { "aria-hidden": true as const }
			: {
					role: "progressbar",
					"aria-valuenow": usedPct,
					"aria-valuemin": 0,
					"aria-valuemax": 100,
					"aria-label": t("usageCycleQuotaUsed", { percent: usedPct }),
				};

	return (
		<div
			className="dsh-usage-quota-track"
			data-na={usedPct === undefined ? "true" : "false"}
			{...accessibility}
		>
			{usedPct !== undefined && (
				<div
					className="dsh-usage-quota-fill"
					data-tone={tone}
					style={{ width: `${usedPct}%` }}
				/>
			)}
			{showPeak && (
				<div
					className="dsh-usage-quota-peak-mark"
					style={{ left: `calc(${peakPct}% - 1px)` }}
					title={t("usageCycleQuotaPeak", { percent: peakPct })}
				/>
			)}
		</div>
	);
}

/**
 * インスペクターのトークン内訳を 1 行の文言で描く
 *
 * @param props - 周期と翻訳関数
 * @returns 内訳の要素
 */
function InspectorBreakdown(props: {
	cycle: DashboardActiveWindow;
	t: Translate;
}) {
	const { cycle, t } = props;
	return (
		<div className="dsh-usage-dist-sub">
			{t("usageKpiInputShort")} {formatCompactTokens(cycle.inputTokens)}
			{" · "}
			{t("usageKpiOutputShort")} {formatCompactTokens(cycle.outputTokens)}
			{" · "}
			{t("usageKpiCacheReadShort")} {formatCompactTokens(cycle.cacheReadTokens)}
			{cycle.cacheWriteTokens > 0 &&
				` · ${t("usageKpiCacheWriteShort")} ${formatCompactTokens(cycle.cacheWriteTokens)}`}
			{cycle.reasoningTokens > 0 &&
				` · ${t("usageKpiReasoning", { count: formatCompactTokens(cycle.reasoningTokens) })}`}
		</div>
	);
}

/**
 * インスペクター左列のトークン量、クォータ率、進捗バー、内訳を描く
 *
 * @param props - 周期と翻訳関数
 * @returns 左列の要素
 */
function InspectorMetrics(props: {
	cycle: DashboardActiveWindow;
	t: Translate;
}) {
	const { cycle, t } = props;
	const usedPct = finitePercent(cycle.quotaUsedPercent);
	const peakPct = finitePercent(cycle.quotaPeakPercent);
	const tone = quotaTone(usedPct);
	const showPeak =
		usedPct !== undefined && peakPct !== undefined && peakPct > usedPct;

	return (
		<div className="dsh-usage-cycle-inspector-col">
			<div className="dsh-usage-cycle-metrics">
				<div>
					<div className="dsh-usage-cycle-metric-label">
						{t("usageCycleTokensLabel")}
					</div>
					<span
						className="dsh-usage-window-total"
						title={t("usageTokens", {
							count: formatTokens(cycle.totalTokens),
						})}
					>
						{formatCompactTokens(cycle.totalTokens)}
					</span>
				</div>
				<div className="dsh-usage-cycle-quota-col">
					<div className="dsh-usage-cycle-metric-label">
						{t("usageCycleQuotaLabel")}
					</div>
					<span className="dsh-usage-cycle-quota-val" data-tone={tone}>
						{usedPct === undefined
							? t("usageCycleQuotaNa")
							: t("usageCycleQuotaUsed", { percent: usedPct })}
					</span>
					{showPeak && (
						<span className="dsh-usage-dist-sub">
							{t("usageCycleQuotaPeak", { percent: peakPct })}
						</span>
					)}
				</div>
			</div>

			<QuotaTrack usedPct={usedPct} peakPct={peakPct} tone={tone} t={t} />
			<InspectorBreakdown cycle={cycle} t={t} />
		</div>
	);
}

/**
 * インスペクター右列のモデル内訳とマーカー一覧を描く
 *
 * @param props - 周期と翻訳関数
 * @returns 右列の要素
 */
function InspectorDetails(props: {
	cycle: DashboardActiveWindow;
	t: Translate;
}) {
	const { cycle, t } = props;
	return (
		<div className="dsh-usage-cycle-inspector-col">
			{cycle.models.length > 0 && (
				<div className="dsh-usage-window-models">
					{cycle.models.slice(0, 5).map((entry) => (
						<span
							key={entry.model}
							className="dsh-usage-model-chip"
							title={formatTokens(entry.totalTokens)}
						>
							<span>{entry.model}</span>
							<strong>{formatCompactTokens(entry.totalTokens)}</strong>
							{entry.share > 0 && <span>({formatPercent(entry.share)})</span>}
						</span>
					))}
					{cycle.models.length > 5 && (
						<span className="dsh-usage-model-chip">
							+{cycle.models.length - 5}
						</span>
					)}
				</div>
			)}
			{cycle.markers.length > 0 && (
				<ul className="dsh-usage-markers">
					{cycle.markers.map((marker) => (
						<li key={marker}>{t(MARKER_KEYS[marker])}</li>
					))}
				</ul>
			)}
		</div>
	);
}

/**
 * 選択した周期の詳細を出すインスペクターを描く
 *
 * @param props - 周期、現在時刻、翻訳関数、選択解除の処理
 * @returns インスペクターの要素
 */
function CycleInspector(props: {
	cycle: DashboardActiveWindow;
	now: number;
	t: Translate;
	onClear: () => void;
}) {
	const { cycle, now, t, onClear } = props;
	return (
		<aside className="dsh-usage-cycle-inspector" aria-live="polite">
			<InspectorTop cycle={cycle} now={now} t={t} onClear={onClear} />
			<div className="dsh-usage-cycle-inspector-grid">
				<InspectorMetrics cycle={cycle} t={t} />
				<InspectorDetails cycle={cycle} t={t} />
			</div>
		</aside>
	);
}

/**
 * Pure-SVG Dual-Axis Combo Chart for Quota Cycles:
 * - Left Y-axis + rounded bars: Cycle Token Usage (`totalTokens`), colored by provider
 * - Right Y-axis (0–100%) + line & semantic dots: Quota Utilization % (`quotaUsedPercent`), breaking cleanly across missing gaps
 * - Top clickable strip for active (`isCurrent`) cycles + click-to-pin inline Cycle Inspector strip below
 */
export function ActiveWindowsPanel({
	windows,
	now = Date.now(),
	initialKind = "all",
	initialSelectedId,
	t,
}: Props) {
	const [kindFilter, setKindFilter] = useState<CycleKindFilter>(initialKind);
	const [hoveredIdx, setHoveredIdx] = useState<number | undefined>(undefined);
	const [selectedId, setSelectedId] = useState<string | undefined>(
		initialSelectedId,
	);

	const kindCounts = useMemo(() => {
		let count5h = 0;
		let countWeekly = 0;
		for (const win of windows) {
			if (win.kind === "5h") {
				count5h += 1;
			} else if (win.kind === "weekly") {
				countWeekly += 1;
			}
		}
		return { all: windows.length, "5h": count5h, weekly: countWeekly };
	}, [windows]);

	// Keep up to MAX_CHART_CYCLES most recent cycles, ordered chronologically oldest -> newest (left -> right).
	const chartCycles = useMemo(() => {
		const matching = windows.filter((win) => {
			if (kindFilter === "5h") {
				return win.kind === "5h";
			}
			if (kindFilter === "weekly") {
				return win.kind === "weekly";
			}
			return true;
		});
		const recent = matching.slice(0, MAX_CHART_CYCLES);
		return [...recent].sort((a, b) => {
			const ta = a.startsAt ?? a.countedFrom;
			const tb = b.startsAt ?? b.countedFrom;
			if (ta !== tb) {
				return ta - tb;
			}
			if (a.isCurrent !== b.isCurrent) {
				return Number(a.isCurrent) - Number(b.isCurrent);
			}
			return a.id.localeCompare(b.id);
		});
	}, [windows, kindFilter]);

	const activePills = useMemo(() => {
		return chartCycles
			.filter((win) => win.isCurrent)
			.sort(
				(a, b) =>
					(b.quotaUsedPercent ?? -1) - (a.quotaUsedPercent ?? -1) ||
					b.totalTokens - a.totalTokens,
			);
	}, [chartCycles]);

	const { tokenTicks, maxTokens, xTickIndices, lineSegments } = useMemo(
		() => computeChartLayout(chartCycles),
		[chartCycles],
	);

	const selectedCycle = useMemo(() => {
		if (selectedId === undefined) {
			return undefined;
		}
		return chartCycles.find((win, idx) => cycleKey(win, idx) === selectedId);
	}, [chartCycles, selectedId]);

	const hoveredCycle =
		hoveredIdx !== undefined ? chartCycles[hoveredIdx] : undefined;
	const step = chartCycles.length > 0 ? PLOT_W / chartCycles.length : PLOT_W;
	const barWidth = Math.max(10, Math.min(34, step * 0.56));

	const toggleSelect = (id: string) => {
		setSelectedId((current) => (current === id ? undefined : id));
	};

	return (
		<section
			className="dsh-usage-card"
			aria-label={t("usageActiveWindowsTitle")}
		>
			<div className="dsh-usage-card-header">
				<div>
					<h2 className="dsh-usage-card-title">
						{t("usageActiveWindowsTitle")}
					</h2>
					<p className="dsh-usage-card-subtitle">
						{t("usageActiveWindowsNote")}
					</p>
				</div>

				{windows.length > 0 && (
					<div className="dsh-usage-cycle-controls">
						<fieldset
							className="dsh-usage-segmented"
							style={{ margin: 0, minInlineSize: 0 }}
							aria-label={t("usageKind")}
						>
							<button
								type="button"
								className="dsh-usage-pill"
								aria-pressed={kindFilter === "all"}
								onClick={() => setKindFilter("all")}
							>
								{t("usageCyclesKindAll", { count: kindCounts.all })}
							</button>
							<button
								type="button"
								className="dsh-usage-pill"
								aria-pressed={kindFilter === "5h"}
								disabled={kindCounts["5h"] === 0}
								onClick={() => setKindFilter("5h")}
							>
								{t("usageCyclesKind5h", { count: kindCounts["5h"] })}
							</button>
							<button
								type="button"
								className="dsh-usage-pill"
								aria-pressed={kindFilter === "weekly"}
								disabled={kindCounts.weekly === 0}
								onClick={() => setKindFilter("weekly")}
							>
								{t("usageCyclesKindWeekly", { count: kindCounts.weekly })}
							</button>
						</fieldset>
					</div>
				)}
			</div>

			{chartCycles.length === 0 ? (
				<p
					className="dsh-usage-card-subtitle"
					style={{ margin: "12px 0", textAlign: "center" }}
				>
					{t("usageActiveWindowsEmpty")}
				</p>
			) : (
				<>
					{/* Compact Active Cycles Summary Strip + Chart Legend */}
					<div className="dsh-usage-cycles-legend-row">
						{activePills.length > 0 ? (
							<ActiveStrip
								pills={activePills}
								selectedId={selectedId}
								onToggle={toggleSelect}
								t={t}
							/>
						) : (
							<span />
						)}

						<div className="dsh-usage-legend" aria-hidden="true">
							<span className="dsh-usage-legend-item">
								<span
									className="dsh-usage-legend-swatch"
									style={{ background: "var(--dsh-tok-input)" }}
								/>
								{t("usageCyclesLegendTokens")}
							</span>
							<span className="dsh-usage-legend-item">
								<span className="dsh-usage-legend-active-bar" />
								{t("usageCyclesLegendActive")}
							</span>
							<span className="dsh-usage-legend-item">
								<span className="dsh-usage-legend-line" />
								{t("usageCyclesLegendQuota")}
							</span>
							<span className="dsh-usage-legend-item">
								<span className="dsh-usage-legend-hollow" />
								{t("usageCyclesLegendNa")}
							</span>
						</div>
					</div>

					{/* Pure-SVG Dual-Axis Combo Chart */}
					<div className="dsh-usage-combo-wrap">
						<svg
							className="dsh-usage-combo-svg"
							viewBox={`0 0 ${CHART_W} ${CHART_H}`}
							role="img"
							aria-label={t("usageActiveWindowsTitle")}
						>
							{/* Axis titles */}
							<text
								x={PAD_LEFT - 10}
								y={13}
								textAnchor="end"
								fontSize="10"
								fontWeight="500"
								fill="var(--dsw-alias-label-tertiary)"
							>
								{t("usageCyclesAxisTokens")}
							</text>
							<text
								x={CHART_W - PAD_RIGHT + 8}
								y={13}
								textAnchor="start"
								fontSize="10"
								fontWeight="500"
								fill="var(--dsw-alias-label-tertiary)"
							>
								{t("usageCyclesAxisQuota")}
							</text>

							{/* Horizontal gridlines + Right Y-axis (0%..100%) */}
							{QUOTA_TICKS.map((pct) => {
								const y = PAD_TOP + PLOT_H - (pct / 100) * PLOT_H;
								return (
									<g key={`q-${pct}`}>
										<line
											x1={PAD_LEFT}
											x2={CHART_W - PAD_RIGHT}
											y1={y}
											y2={y}
											stroke="var(--dsw-alias-border-l2)"
											strokeWidth="0.75"
											strokeDasharray={pct === 0 ? undefined : "3 3"}
										/>
										<text
											x={CHART_W - PAD_RIGHT + 8}
											y={y + 3.5}
											textAnchor="start"
											fontSize="10.5"
											fill="var(--dsw-alias-label-tertiary)"
											style={{ fontVariantNumeric: "tabular-nums" }}
										>
											{pct}%
										</text>
									</g>
								);
							})}

							{/* Subtle 80% quota warning guide */}
							<line
								x1={PAD_LEFT}
								x2={CHART_W - PAD_RIGHT}
								y1={PAD_TOP + PLOT_H - 0.8 * PLOT_H}
								y2={PAD_TOP + PLOT_H - 0.8 * PLOT_H}
								stroke="var(--dsw-alias-state-warn-primary, #f59e0b)"
								strokeOpacity="0.28"
								strokeWidth="1"
								strokeDasharray="4 4"
							/>

							{/* Left Y-axis ticks (Token Usage) */}
							{tokenTicks.map((tick) => {
								const ratio = maxTokens > 0 ? tick / maxTokens : 0;
								const y = PAD_TOP + PLOT_H - ratio * PLOT_H;
								return (
									<text
										key={`t-${tick}`}
										x={PAD_LEFT - 10}
										y={y + 3.5}
										textAnchor="end"
										fontSize="10.5"
										fill="var(--dsw-alias-label-tertiary)"
										style={{ fontVariantNumeric: "tabular-nums" }}
									>
										{formatCompactTokens(tick)}
									</text>
								);
							})}

							{/* Cycle Bars + Provider Dots + Hit Targets */}
							{chartCycles.map((win, index) => {
								const id = cycleKey(win, index);
								return (
									<CycleBar
										key={id}
										win={win}
										index={index}
										id={id}
										step={step}
										barWidth={barWidth}
										maxTokens={maxTokens}
										hoveredIdx={hoveredIdx}
										selectedId={selectedId}
									/>
								);
							})}

							{/* Quota % Polyline (contiguous segments only — never bridging undefined as 0%) */}
							{lineSegments.map((seg) => (
								<g key={seg.points} style={{ pointerEvents: "none" }}>
									<polyline
										points={seg.points}
										fill="none"
										stroke="var(--dsw-alias-card-fill, var(--dsw-alias-bg-layer-1))"
										strokeWidth="4.5"
										strokeLinecap="round"
										strokeLinejoin="round"
										opacity="0.85"
									/>
									<polyline
										points={seg.points}
										fill="none"
										stroke="var(--dsw-alias-label-primary)"
										strokeWidth="2"
										strokeLinecap="round"
										strokeLinejoin="round"
										opacity="0.82"
									/>
								</g>
							))}

							{/* Quota % Semantic Dots + Peak Ticks + Hollow N/A Markers */}
							{chartCycles.map((win, index) => {
								const id = cycleKey(win, index);
								return (
									<QuotaMarker
										key={`dot-${id}`}
										win={win}
										index={index}
										id={id}
										step={step}
										hoveredIdx={hoveredIdx}
										selectedId={selectedId}
									/>
								);
							})}

							{/* X-axis chronological cycle labels (thinned to guarantee zero overlap) */}
							{xTickIndices.map((idx) => {
								const win = chartCycles[idx];
								if (win === undefined) {
									return null;
								}
								const x = PAD_LEFT + idx * step + step / 2;
								const anchor = xTickAnchor(idx, chartCycles.length);
								return (
									<text
										key={`x-${idx}`}
										x={x}
										y={CHART_H - 10}
										textAnchor={anchor}
										fontSize="10.5"
										fill="var(--dsw-alias-label-tertiary)"
										style={{ fontVariantNumeric: "tabular-nums" }}
									>
										{formatCycleAxisLabel(win)}
									</text>
								);
							})}
						</svg>

						{chartCycles.map((win, index) => {
							const id = cycleKey(win, index);
							return (
								<button
									key={id}
									type="button"
									aria-pressed={selectedId === id}
									aria-label={cycleAriaLabel(win, t)}
									style={{
										position: "absolute",
										left: `${((PAD_LEFT + index * step) / CHART_W) * 100}%`,
										top: `${(PAD_TOP / CHART_H) * 100}%`,
										width: `${(step / CHART_W) * 100}%`,
										height: `${((PLOT_H + 22) / CHART_H) * 100}%`,
										padding: 0,
										border: 0,
										background: "transparent",
										cursor: "pointer",
									}}
									onMouseEnter={() => setHoveredIdx(index)}
									onMouseLeave={() =>
										setHoveredIdx((current) =>
											current === index ? undefined : current,
										)
									}
									onFocus={() => setHoveredIdx(index)}
									onBlur={() =>
										setHoveredIdx((current) =>
											current === index ? undefined : current,
										)
									}
									onClick={() => toggleSelect(id)}
								/>
							);
						})}

						{/* Interactive Auto-Flipping Hover Tooltip */}
						{hoveredCycle !== undefined && hoveredIdx !== undefined && (
							<CycleTooltip
								cycle={hoveredCycle}
								index={hoveredIdx}
								total={chartCycles.length}
								now={now}
								t={t}
							/>
						)}
					</div>

					{/* Click-to-Pin Inline Cycle Inspector Strip */}
					{selectedCycle !== undefined ? (
						<CycleInspector
							cycle={selectedCycle}
							now={now}
							t={t}
							onClear={() => setSelectedId(undefined)}
						/>
					) : (
						<p className="dsh-usage-card-subtitle" style={{ margin: 0 }}>
							{t("usageCyclesInspectorHint")}
						</p>
					)}
				</>
			)}
		</section>
	);
}
