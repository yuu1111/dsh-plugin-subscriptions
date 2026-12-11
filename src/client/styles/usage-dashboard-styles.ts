import { usageDashboardCardsCss } from "./usage-dashboard-cards-styles.js";
import { usageDashboardChartsCss } from "./usage-dashboard-charts-styles.js";
import { usageDashboardControlsCss } from "./usage-dashboard-controls-styles.js";
import { usageDashboardCycleChartCss } from "./usage-dashboard-cycle-chart-styles.js";
import { usageDashboardCycleInspectorCss } from "./usage-dashboard-cycle-inspector-styles.js";
import { usageDashboardEmptyCss } from "./usage-dashboard-empty-styles.js";
import { usageDashboardHeatmapCss } from "./usage-dashboard-heatmap-styles.js";
import { usageDashboardResponsiveCss } from "./usage-dashboard-responsive-styles.js";
import { usageDashboardShellCss } from "./usage-dashboard-shell-styles.js";

/**
 * Usage Dashboard のサイドバーページ専用のスタイルシート
 * ホストはクライアント用の JS バンドルを 1 つだけ読み込むため、CSS はインラインで
 * `.dsh-usage-dashboard` に適用範囲を限定する
 *
 * 色は `@deepseek-ai/dsh-client-ui-theme` の
 * セマンティックトークンから取得し、`body[data-ds-dark-theme]` に応じて自動で切り替わる
 */
export const usageDashboardCss = `
${usageDashboardShellCss}${usageDashboardControlsCss}${usageDashboardCardsCss}${usageDashboardHeatmapCss}${usageDashboardChartsCss}${usageDashboardCycleChartCss}${usageDashboardCycleInspectorCss}${usageDashboardEmptyCss}${usageDashboardResponsiveCss}`;
