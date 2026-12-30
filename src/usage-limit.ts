import type { Rpc } from "@opencode/plugin/rpc"

/**
 * Quota state for the prompt footer. When a subscription hits its 5-hour or
 * weekly limit mid-task, Anthropic keeps serving requests for a short grace
 * window paid from the weekly allowance and reports it in the
 * `anthropic-ratelimit-unified-grace-*` response headers. Claude Code then
 * tells the model to stop. This plugin does not, so that work continues until
 * the account is used up or another one takes over.
 */

export type UsageLimitWindow = "five_hour" | "seven_day"

export type UsageLimitStatus =
  | { readonly state: "ok" }
  | {
      readonly state: "exhausted"
      readonly window: UsageLimitWindow | null
      readonly resetsAt: number | null
    }
  | {
      readonly state: "approaching"
      readonly utilization: number
      readonly resetsAt: number
    }
  | {
      readonly state: "grace"
      readonly window: UsageLimitWindow
      readonly resetsAt: number | null
      /** Extra usage (overage) pays for requests past the limit. */
      readonly covered: boolean
    }

/** Quota belongs to an account, so every call names the credential it is for. */
export interface UsageLimitTracker {
  /** Records an Anthropic response's quota headers. Returns true when status(account) changed. */
  observe(account: string, headers: Headers): boolean
  status(account: string): UsageLimitStatus
}

// Claude Code picks this per plan tier (0.99 on Max 5x, 0.9975 on Max 20x).
// Responses do not carry the tier, so use its default, which applies to Pro.
export const NEAR_LIMIT_THRESHOLD = 0.95

const RESETS_AT = { type: "integer" } as const
const STATUS_SCHEMA = {
  type: "object",
  oneOf: [
    {
      type: "object",
      properties: {
        state: { const: "exhausted" },
        window: { enum: ["five_hour", "seven_day", null] },
        resetsAt: { anyOf: [RESETS_AT, { type: "null" }] },
      },
      required: ["state", "window", "resetsAt"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: { state: { const: "ok" } },
      required: ["state"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        state: { const: "approaching" },
        utilization: { type: "number" },
        resetsAt: RESETS_AT,
      },
      required: ["state", "utilization", "resetsAt"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        state: { const: "grace" },
        window: { enum: ["five_hour", "seven_day"] },
        resetsAt: { anyOf: [RESETS_AT, { type: "null" }] },
        covered: { type: "boolean" },
      },
      required: ["state", "window", "resetsAt", "covered"],
      additionalProperties: false,
    },
  ],
} as const

/**
 * Carries quota status to the TUI status line. `status` answers for the
 * account `sessionID` uses, or the active account without one. `changed` says
 * some account's status changed, so clients ask again.
 */
export const UsageLimitRpc = {
  id: "opencode-claude-auth.usage-limit",
  methods: {
    status: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
      },
      output: STATUS_SCHEMA,
    },
  },
  events: {
    changed: { schema: { type: "object" } },
  },
} as const satisfies Rpc.PortableDefinition

const HEADER = "anthropic-ratelimit-unified-"
const OK: UsageLimitStatus = { state: "ok" }

export function createUsageLimitTracker(
  now: () => number = Date.now,
): UsageLimitTracker {
  const accounts = new Map<string, UsageLimitStatus>()

  const status = (account: string): UsageLimitStatus => {
    const current = accounts.get(account) ?? OK
    if (
      current.state !== "ok" &&
      current.resetsAt !== null &&
      now() / 1000 >= current.resetsAt
    ) {
      accounts.delete(account)
      return OK
    }
    return current
  }

  return {
    observe(account, headers) {
      if (headers.get(`${HEADER}status`) === null) return false
      const before = JSON.stringify(status(account))
      const next = readStatus(headers, now() / 1000)
      if (next.state === "ok") accounts.delete(account)
      else accounts.set(account, next)
      return JSON.stringify(status(account)) !== before
    },

    status,
  }
}

function readStatus(headers: Headers, nowSeconds: number): UsageLimitStatus {
  const reset5h = readReset(headers.get(`${HEADER}5h-reset`), nowSeconds)
  const reset7d = readReset(headers.get(`${HEADER}7d-reset`), nowSeconds)
  // A window whose reset time has passed has no grace left to report.
  const grace5h =
    reset5h === "elapsed"
      ? 0
      : fraction(headers.get(`${HEADER}grace-5h-utilization`))
  const grace7d =
    reset7d === "elapsed"
      ? 0
      : fraction(headers.get(`${HEADER}grace-7d-utilization`))
  const resets5h = typeof reset5h === "number" ? reset5h : undefined
  const resets7d = typeof reset7d === "number" ? reset7d : undefined
  const overage = headers.get(`${HEADER}overage-status`)
  const covered =
    overage === "allowed" ||
    overage === "allowed_warning" ||
    headers.get(`${HEADER}overage-in-use`) === "true"

  if (headers.get(`${HEADER}status`) === "rejected" && !covered) {
    const claim = headers.get(`${HEADER}representative-claim`)
    const window = claim === "five_hour" || claim === "seven_day" ? claim : null
    const reset = readReset(headers.get(`${HEADER}reset`), nowSeconds)
    const windowReset =
      window === "five_hour"
        ? reset5h
        : window === "seven_day"
          ? reset7d
          : undefined
    if (
      reset === "elapsed" ||
      (reset === undefined && windowReset === "elapsed")
    )
      return OK
    return {
      state: "exhausted",
      window,
      resetsAt: reset ?? (typeof windowReset === "number" ? windowReset : null),
    }
  }

  if (grace5h > 0 || grace7d > 0) {
    // Same choice as Claude Code: the weekly window wins unless the 5-hour
    // window is also in grace and resets after it.
    const window: UsageLimitWindow =
      grace7d > 0 &&
      !(
        grace5h > 0 &&
        resets5h !== undefined &&
        (resets7d === undefined || resets5h > resets7d)
      )
        ? "seven_day"
        : "five_hour"
    const resetsAt = window === "seven_day" ? resets7d : resets5h
    return { state: "grace", window, resetsAt: resetsAt ?? null, covered }
  }

  const used5h = fraction(headers.get(`${HEADER}5h-utilization`))
  const used7d = fraction(headers.get(`${HEADER}7d-utilization`))
  if (!covered) {
    if (resets7d !== undefined && used7d >= 1) {
      return { state: "exhausted", window: "seven_day", resetsAt: resets7d }
    }
    if (resets5h !== undefined && used5h >= 1) {
      return { state: "exhausted", window: "five_hour", resetsAt: resets5h }
    }
  }
  if (resets5h !== undefined && used5h >= NEAR_LIMIT_THRESHOLD && !covered) {
    return { state: "approaching", utilization: used5h, resetsAt: resets5h }
  }
  return OK
}

function fraction(value: string | null): number {
  const parsed = Number(value ?? NaN)
  return Number.isFinite(parsed) ? Math.min(1, Math.max(0, parsed)) : 0
}

function readReset(
  value: string | null,
  nowSeconds: number,
): number | "elapsed" | undefined {
  const parsed = Number(value ?? NaN)
  if (!Number.isFinite(parsed)) return undefined
  return parsed > nowSeconds ? Math.round(parsed) : "elapsed"
}
