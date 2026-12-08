/**
 * ヒートマップと日別インスペクターのスタイル
 */
export const usageDashboardHeatmapCss = `/* Heatmap */
.dsh-usage-heatmap-body {
  display: grid;
  grid-template-columns: minmax(0, auto) minmax(260px, 1fr);
  gap: 18px 24px;
  align-items: start;
}
.dsh-usage-heatmap-scroll {
  overflow-x: auto;
  padding-bottom: 4px;
  max-width: 100%;
}
.dsh-usage-heatmap-inner {
  display: inline-flex;
  flex-direction: column;
  gap: 4px;
}
.dsh-usage-heatmap-months {
  display: grid;
  grid-auto-flow: column;
  gap: 3px;
  padding-left: 30px;
  height: 16px;
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-usage-heatmap-month-label {
  white-space: nowrap;
  overflow: visible;
}
.dsh-usage-heatmap-matrix {
  display: flex;
  gap: 6px;
  align-items: flex-start;
}
.dsh-usage-heatmap-weekdays {
  display: grid;
  grid-template-rows: repeat(7, 14px);
  gap: 3px;
  width: 24px;
  font-size: 10px;
  line-height: 14px;
  color: var(--dsw-alias-label-tertiary);
  text-align: right;
  user-select: none;
}
.dsh-usage-heatmap-weeks {
  display: flex;
  gap: 3px;
}
.dsh-usage-heatmap-col {
  display: grid;
  grid-template-rows: repeat(7, 14px);
  gap: 3px;
}
.dsh-usage-heat-cell {
  width: 14px;
  height: 14px;
  padding: 0;
  border: 0.5px solid rgba(128, 128, 128, 0.14);
  border-radius: 3px;
  cursor: pointer;
  transition: transform 90ms ease, outline-color 90ms ease;
}
.dsh-usage-heat-cell:hover {
  transform: scale(1.16);
}
.dsh-usage-heat-cell[data-empty="true"] {
  visibility: hidden;
  pointer-events: none;
}
.dsh-usage-heat-cell[data-level="0"] { background: var(--dsh-heat-0); }
.dsh-usage-heat-cell[data-level="1"] { background: var(--dsh-heat-1); }
.dsh-usage-heat-cell[data-level="2"] { background: var(--dsh-heat-2); }
.dsh-usage-heat-cell[data-level="3"] { background: var(--dsh-heat-3); }
.dsh-usage-heat-cell[data-level="4"] { background: var(--dsh-heat-4); }
.dsh-usage-heat-cell[aria-pressed="true"] {
  outline: 2px solid var(--dsw-alias-label-primary);
  outline-offset: 1px;
}
.dsh-usage-heat-legend {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-usage-heat-swatch {
  width: 11px;
  height: 11px;
  border-radius: 2.5px;
  border: 0.5px solid rgba(128, 128, 128, 0.14);
}
.dsh-usage-day-inspector {
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-lg, 12px);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-base));
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
.dsh-usage-day-inspector-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dsh-usage-day-models {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.dsh-usage-day-model-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  min-width: 0;
}
.dsh-usage-day-model-name {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  overflow-wrap: anywhere;
  color: var(--dsw-alias-label-primary);
}
.dsh-usage-day-model-val {
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
}

`;
