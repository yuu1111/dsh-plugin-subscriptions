import type { compactQuotaRows } from "../../lib/badge/compact-quota.js";
import type { Translate } from "../../lib/badge/usage-badge-types.js";
import type { QuotaDisplayMode } from "../../state/usage-badge-preferences.js";
import { quotaPercent, quotaText } from "../common/quota-display.js";

type QuotaRow = ReturnType<typeof compactQuotaRows>[number];

export function compactQuotaLabel(
	row: QuotaRow,
	mode: QuotaDisplayMode,
	t: Translate,
): string {
	const duration = t(
		row.kind === "session" ? "quotaShortSession" : "quotaShortWeekly",
	);
	const value = quotaText(row.usedPercent, mode, t);
	if (row.target === undefined) {
		return `${duration} ${value}`;
	}
	const percent = Math.round(mode === "used" ? 100 - row.target : row.target);
	return `${duration} ${value} · ${t("quotaTargetValue", { percent })}`;
}

export function CompactQuotaBars({
	rows,
	mode,
	t,
}: {
	rows: readonly QuotaRow[];
	mode: QuotaDisplayMode;
	t: Translate;
}) {
	return (
		<span aria-hidden style={{ display: "inline-grid", gap: 2 }}>
			{rows.map((row) => {
				const fill = quotaPercent(row.usedPercent, mode) ?? 0;
				const target =
					row.target === undefined || mode === "remaining"
						? row.target
						: 100 - row.target;
				const over =
					row.target !== undefined && 100 - row.usedPercent < row.target;
				return (
					<span
						key={row.kind}
						title={compactQuotaLabel(row, mode, t)}
						style={{
							display: "flex",
							alignItems: "center",
							gap: 4,
							fontSize: 9,
							lineHeight: "10px",
						}}
					>
						<span>
							{t(
								row.kind === "session"
									? "quotaShortSession"
									: "quotaShortWeekly",
							)}
						</span>
						<span
							style={{
								position: "relative",
								width: 32,
								height: 5,
								background: "var(--dsw-alias-bg-layer-3, #8884)",
								borderRadius: 3,
							}}
						>
							<span
								style={{
									display: "block",
									width: `${fill}%`,
									height: "100%",
									borderRadius: 3,
									background:
										"var(--dsw-alias-state-business-primary, #4674c4)",
								}}
							/>
							{target !== undefined && (
								<span
									style={{
										position: "absolute",
										left: `${target}%`,
										top: -1,
										bottom: -1,
										width: 2,
										transform: "translateX(-50%)",
										background: over
											? "var(--dsw-alias-state-error-primary, #ba2739)"
											: "var(--dsw-alias-label-primary, #222)",
									}}
								/>
							)}
						</span>
					</span>
				);
			})}
		</span>
	);
}
