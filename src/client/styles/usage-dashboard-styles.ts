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
 * Scoped stylesheet for the Usage Dashboard sidebar page.
 * The host loads a single client JS bundle, so keep CSS inline and scoped
 * to `.dsh-usage-dashboard`, deriving colors from `@deepseek-ai/dsh-client-ui-theme`
 * semantic tokens (which flip automatically under `body[data-ds-dark-theme]`).
 */
export const usageDashboardCss = `
${usageDashboardShellCss}${usageDashboardControlsCss}${usageDashboardCardsCss}${usageDashboardHeatmapCss}${usageDashboardChartsCss}${usageDashboardCycleChartCss}${usageDashboardCycleInspectorCss}${usageDashboardEmptyCss}${usageDashboardResponsiveCss}`;
