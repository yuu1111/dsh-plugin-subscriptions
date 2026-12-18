/**
 * グラフ行と分布バーのスタイル
 */
export const usageDashboardChartsCss = `/* Charts Row */
.dsh-usage-charts-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.45fr) minmax(0, 1fr);
  gap: 16px;
}
.dsh-usage-legend {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-usage-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.dsh-usage-legend-swatch {
  width: 8px;
  height: 8px;
  border-radius: 2px;
  flex-shrink: 0;
}
.dsh-usage-chart-wrap {
  position: relative;
  width: 100%;
  min-width: 0;
}
.dsh-usage-chart-svg {
  display: block;
  width: 100%;
  height: auto;
  overflow: visible;
}
.dsh-usage-tooltip {
  position: absolute;
  top: 6px;
  z-index: 10;
  pointer-events: none;
  min-width: 175px;
  max-width: 240px;
  padding: 9px 11px;
  border-radius: var(--dsw-radius-md, 10px);
  background: var(--dsw-alias-tooltip-bg, var(--dsw-alias-toast-bg, #2c2c2e));
  color: var(--dsw-alias-tooltip-label, var(--dsw-alias-toast-label, #fff));
  border: 0.5px solid var(--dsw-alias-border-l2);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
}
.dsh-usage-tooltip-row {
  display: flex;
  justify-content: space-between;
  gap: 10px;
}

/* Distribution Bars */
.dsh-usage-dist-list {
  display: flex;
  flex-direction: column;
  gap: 11px;
  min-width: 0;
}
.dsh-usage-dist-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.dsh-usage-dist-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}
.dsh-usage-dist-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  overflow-wrap: anywhere;
  font-size: 12px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh-usage-dist-val {
  flex-shrink: 0;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary);
}
.dsh-usage-dist-track {
  height: 7px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  overflow: hidden;
  display: flex;
}
.dsh-usage-dist-sub {
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
}

`;
