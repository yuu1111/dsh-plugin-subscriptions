/**
 * Shapes of a provider usage report: windows, reset credits and credit balances.
 */

/** One rate-limit window reported by a provider's usage endpoint. */
export interface UsageWindow {
  /** Window kind: `session` for the short rolling window, `weekly` for the 7-day one. */
  kind: 'session' | 'weekly' | 'other'
  /** Model scope for model-specific windows (e.g. `Opus`), when the provider names one. */
  scope?: string
  /** Percent of the window already consumed (0–100). */
  usedPercent: number
  /** Total window length when known from provider telemetry (not time left until reset). */
  durationMs?: number
  /** Epoch milliseconds at which the window resets, when the provider discloses it. */
  resetsAt?: number
}

/** One banked Codex reset credit, returned by the private ChatGPT backend API. */
export interface ResetCredit {
  id?: string
  grantedAt?: number
  expiresAt?: number
}

/**
 * Purchased Codex credit balance from `wham/usage`. Distinct from
 * {@link ResetCredit}: this is spendable balance, not a window-reset card.
 */
export interface CreditBalance {
  /** Backend flag that a spendable balance exists. */
  hasCredits: boolean
  /** True when the backend reports an uncapped credit balance. */
  unlimited: boolean
  /** Remaining balance as reported (decimal string). Absent when undisclosed. */
  balance?: string
  /** True when the backend says credit spending itself is blocked. */
  overageLimitReached?: boolean
}

/** Subscription usage of one provider, as served by the `usage` RPC endpoint. */
export interface ProviderUsage {
  /** Display-only telemetry; does not affect routing or cooldown decisions. */
  fetchedAt?: number
  staleAt?: number
  stale?: boolean
  refreshFailed?: boolean
  retryAt?: number

  /** False when the provider has no usage endpoint (grok); windows are absent then. */
  supported: boolean
  /** Usage windows in display order. */
  windows?: UsageWindow[]
  /** Plan name the usage endpoint reported, when present. */
  plan?: string
  /** Remaining purchased Codex credits, when `wham/usage` discloses them. */
  credits?: CreditBalance
  /** Available banked Codex full resets, when the backend discloses them. */
  resetCredits?: ResetCredit[]
  /** Optional reset lookup failure; ordinary usage remains usable. */
  resetCreditsError?: string
}
