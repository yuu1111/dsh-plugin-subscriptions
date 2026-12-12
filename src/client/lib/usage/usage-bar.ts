/**
 * 使用量バーの塗りの色
 *
 * @param usedPercent - 使用済みの割合
 * @returns CSS の色指定
 */
export function usageBarColor(usedPercent: number): string {
	if (!Number.isFinite(usedPercent)) {
		return "var(--dsw-alias-label-dimmed)";
	}
	if (usedPercent >= 95) {
		return "var(--dsw-alias-state-error-primary)";
	}
	if (usedPercent >= 80) {
		return "var(--dsw-alias-state-warn-label)";
	}
	return "var(--dsw-alias-state-success-primary)";
}
