/**
 * ヘッダー・ボタン・フィルター・バナーのスタイル
 */
export const usageDashboardControlsCss = `.dsh-usage-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px 16px;
}
.dsh-usage-title-group {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.dsh-usage-title {
  margin: 0;
  font-size: 22px;
  line-height: 30px;
  font-weight: 600;
  letter-spacing: -0.015em;
  color: var(--dsw-alias-label-primary);
}
.dsh-usage-subtitle {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-usage-header-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.dsh-usage-updated {
  font-size: 12px;
  color: var(--dsw-alias-label-caption, var(--dsw-alias-label-tertiary));
  font-variant-numeric: tabular-nums;
  margin-right: 4px;
}
.dsh-usage-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 32px;
  padding: 0 12px;
  border: 0.5px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l2));
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-card-fill, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease, opacity 120ms ease;
}
.dsh-usage-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2));
}
.dsh-usage-btn:active:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-active, var(--dsw-alias-bg-layer-2));
}
.dsh-usage-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.dsh-usage-btn:focus-visible,
.dsh-usage-select:focus-visible,
.dsh-usage-pill:focus-visible,
.dsh-usage-heat-cell:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #3b82f6));
  outline-offset: 2px;
}
.dsh-usage-btn-danger {
  color: var(--dsw-alias-state-error-primary, #d92d20);
}
.dsh-usage-btn-quiet {
  border-color: transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
}

/* Filter Bar */
.dsh-usage-filters {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 12px;
  padding: 10px 12px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-xl, 16px);
  background: var(--dsw-alias-card-fill, var(--dsw-alias-bg-layer-1));
}
.dsh-usage-filter-right {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}
.dsh-usage-pill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 28px;
  padding: 0 11px;
  border: 0.5px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease, box-shadow 120ms ease;
}
.dsh-usage-pill:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2));
  color: var(--dsw-alias-label-primary);
}
.dsh-usage-pill[aria-pressed="true"] {
  background: var(--dsw-alias-card-fill, var(--dsw-alias-bg-layer-1));
  border-color: var(--dsw-alias-border-l3, var(--dsw-alias-border-l2));
  color: var(--dsw-alias-label-primary);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}
.dsh-usage-pill-badge {
  display: inline-flex;
  align-items: center;
  font-size: 11px;
  font-weight: 400;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-usage-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
  align-self: center;
}
.dsh-usage-segmented {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  min-height: 36px;
  padding: 3px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-base));
  gap: 2px;
}
.dsh-usage-segmented-compact {
  min-height: 30px;
  padding: 2px;
  border-radius: 8px;
}
.dsh-usage-segmented-compact .dsh-usage-pill {
  height: 24px;
  padding: 0 9px;
  border-radius: 6px;
}
.dsh-usage-select {
  min-width: 150px;
  max-width: 260px;
  height: 36px;
  padding: 0 28px 0 11px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-base));
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
}
.dsh-usage-select option,
.dsh-usage-select optgroup {
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-label-primary);
}

/* Banners */
.dsh-usage-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  padding: 10px 14px;
  border-radius: var(--dsw-radius-lg, 12px);
  border: 0.5px solid var(--dsw-alias-border-l2);
  font-size: 12px;
  line-height: 18px;
}
.dsh-usage-banner-error {
  background: rgba(217, 45, 32, 0.08);
  border-color: rgba(217, 45, 32, 0.3);
  color: var(--dsw-alias-state-error-primary, #d92d20);
}
.dsh-usage-banner-warn {
  background: var(--dsw-alias-state-warn-tertiary, rgba(245, 158, 11, 0.1));
  border-color: rgba(245, 158, 11, 0.3);
  color: var(--dsw-alias-label-primary);
}

`;
