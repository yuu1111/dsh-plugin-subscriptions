import type { TokenTotals } from "../../../usage/dashboard/dashboard-types.js";

/**
 * トークン内訳を最大値に対する割合の積み上げバーで表示する
 *
 * @returns 積み上げバーの要素
 */
export function TokenProgressBar({
	totals,
	maxTokens,
}: {
	totals: TokenTotals;
	maxTokens: number;
}) {
	if (maxTokens <= 0 || totals.totalTokens <= 0) {
		return <div className="dsh-usage-dist-track" aria-hidden="true" />;
	}
	const widthPct = (value: number) => `${(value / maxTokens) * 100}%`;
	return (
		<div className="dsh-usage-dist-track" aria-hidden="true">
			{totals.inputTokens > 0 && (
				<div
					style={{
						width: widthPct(totals.inputTokens),
						background: "var(--dsh-tok-input)",
					}}
				/>
			)}
			{totals.outputTokens > 0 && (
				<div
					style={{
						width: widthPct(totals.outputTokens),
						background: "var(--dsh-tok-output)",
					}}
				/>
			)}
			{totals.cacheReadTokens > 0 && (
				<div
					style={{
						width: widthPct(totals.cacheReadTokens),
						background: "var(--dsh-tok-cache-read)",
					}}
				/>
			)}
			{totals.cacheWriteTokens > 0 && (
				<div
					style={{
						width: widthPct(totals.cacheWriteTokens),
						background: "var(--dsh-tok-cache-write)",
					}}
				/>
			)}
		</div>
	);
}
