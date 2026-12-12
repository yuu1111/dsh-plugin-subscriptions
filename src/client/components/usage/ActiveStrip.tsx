import type { DashboardActiveWindow } from "../../../usage/dashboard/dashboard-types.js";
import {
	cycleKey,
	finitePercent,
	quotaTone,
	shortKindTag,
} from "../../lib/dashboard/active-window-cycle.js";
import {
	formatCompactTokens,
	providerAccentColor,
	providerDisplayName,
	type Translate,
} from "../../lib/usage/usage-format.js";

/**
 * 進行中の周期を並べた要約ストリップを描く
 *
 * @param props - 進行中の周期、選択中のキー、選択の切り替え、翻訳関数
 * @returns ストリップの要素
 */ export function ActiveStrip(props: {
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
