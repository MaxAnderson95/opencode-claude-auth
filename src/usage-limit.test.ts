import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { createUsageLimitTracker } from "./usage-limit.ts"

const NOW = 1_800_000_000_000
const ACCOUNT = "cred_a"
const IN_ONE_HOUR = NOW / 1000 + 3600
const IN_ONE_DAY = NOW / 1000 + 86_400

function quota(fields: Record<string, string | number>): Headers {
  const headers = new Headers({
    "anthropic-ratelimit-unified-status": "allowed",
  })
  for (const [name, value] of Object.entries(fields)) {
    headers.set(`anthropic-ratelimit-unified-${name}`, String(value))
  }
  return headers
}

describe("usage limit status", () => {
  it("reports reached rather than approaching at 100% without grace", () => {
    const tracker = createUsageLimitTracker(() => NOW)
    tracker.observe(
      ACCOUNT,
      quota({ "5h-utilization": 1, "5h-reset": IN_ONE_HOUR }),
    )
    assert.deepEqual(tracker.status(ACCOUNT), {
      state: "exhausted",
      window: "five_hour",
      resetsAt: IN_ONE_HOUR,
    })
  })

  it("reports a rejected limit without requiring utilization headers", () => {
    const tracker = createUsageLimitTracker(() => NOW)
    tracker.observe(
      ACCOUNT,
      quota({
        status: "rejected",
        "representative-claim": "seven_day",
        reset: IN_ONE_DAY,
      }),
    )
    assert.deepEqual(tracker.status(ACCOUNT), {
      state: "exhausted",
      window: "seven_day",
      resetsAt: IN_ONE_DAY,
    })
  })

  it("stops reporting grace when the server rejects further usage", () => {
    const tracker = createUsageLimitTracker(() => NOW)
    tracker.observe(
      ACCOUNT,
      quota({
        status: "rejected",
        "grace-5h-utilization": 1,
        "representative-claim": "five_hour",
        "5h-reset": IN_ONE_HOUR,
      }),
    )
    assert.equal(tracker.status(ACCOUNT).state, "exhausted")
  })

  it("keeps granted grace distinct from a fully used base window", () => {
    const tracker = createUsageLimitTracker(() => NOW)
    tracker.observe(
      ACCOUNT,
      quota({
        "5h-utilization": 1,
        "grace-5h-utilization": 0.1,
        "5h-reset": IN_ONE_HOUR,
      }),
    )
    assert.equal(tracker.status(ACCOUNT).state, "grace")
  })

  it("does not report exhaustion when extra usage covers the full window", () => {
    const tracker = createUsageLimitTracker(() => NOW)
    tracker.observe(
      ACCOUNT,
      quota({
        "5h-utilization": 1,
        "5h-reset": IN_ONE_HOUR,
        "overage-in-use": "true",
      }),
    )
    assert.deepEqual(tracker.status(ACCOUNT), { state: "ok" })
  })

  it("reports 5-hour grace from response headers", () => {
    const tracker = createUsageLimitTracker(() => NOW)
    const headers = quota({
      "grace-5h-utilization": 0.2,
      "5h-reset": IN_ONE_HOUR,
      "7d-reset": IN_ONE_DAY,
    })

    assert.equal(tracker.observe(ACCOUNT, headers), true)
    assert.deepEqual(tracker.status(ACCOUNT), {
      state: "grace",
      window: "five_hour",
      resetsAt: IN_ONE_HOUR,
      covered: false,
    })
    assert.equal(tracker.observe(ACCOUNT, headers), false)
  })

  it("prefers the weekly window unless the 5-hour grace resets later", () => {
    const tracker = createUsageLimitTracker(() => NOW)
    tracker.observe(
      ACCOUNT,
      quota({
        "grace-5h-utilization": 0.1,
        "grace-7d-utilization": 0.1,
        "5h-reset": IN_ONE_HOUR,
        "7d-reset": IN_ONE_DAY,
      }),
    )
    assert.deepEqual(tracker.status(ACCOUNT), {
      state: "grace",
      window: "seven_day",
      resetsAt: IN_ONE_DAY,
      covered: false,
    })
  })

  it("marks grace covered when extra usage pays for it", () => {
    const tracker = createUsageLimitTracker(() => NOW)
    tracker.observe(
      ACCOUNT,
      quota({
        "grace-5h-utilization": 0.1,
        "5h-reset": IN_ONE_HOUR,
        "overage-status": "allowed",
      }),
    )
    assert.deepEqual(tracker.status(ACCOUNT), {
      state: "grace",
      window: "five_hour",
      resetsAt: IN_ONE_HOUR,
      covered: true,
    })
  })

  it("reports approaching at 95% of the 5-hour window", () => {
    const tracker = createUsageLimitTracker(() => NOW)
    tracker.observe(
      ACCOUNT,
      quota({ "5h-utilization": 0.94, "5h-reset": IN_ONE_HOUR }),
    )
    assert.deepEqual(tracker.status(ACCOUNT), { state: "ok" })

    tracker.observe(
      ACCOUNT,
      quota({ "5h-utilization": 0.96, "5h-reset": IN_ONE_HOUR }),
    )
    assert.deepEqual(tracker.status(ACCOUNT), {
      state: "approaching",
      utilization: 0.96,
      resetsAt: IN_ONE_HOUR,
    })
  })

  it("ignores responses without unified quota headers", () => {
    const tracker = createUsageLimitTracker(() => NOW)
    tracker.observe(
      ACCOUNT,
      quota({ "grace-5h-utilization": 0.1, "5h-reset": IN_ONE_HOUR }),
    )
    assert.equal(
      tracker.observe(
        ACCOUNT,
        new Headers({
          "anthropic-ratelimit-unified-grace-5h-utilization": "0",
        }),
      ),
      false,
    )
    assert.equal(tracker.status(ACCOUNT).state, "grace")
  })

  it("ignores grace reported for a window that already reset", () => {
    const tracker = createUsageLimitTracker(() => NOW)
    tracker.observe(
      ACCOUNT,
      quota({ "grace-5h-utilization": 0.1, "5h-reset": NOW / 1000 - 5 }),
    )
    assert.deepEqual(tracker.status(ACCOUNT), { state: "ok" })
  })

  it("keeps quota separate per account", () => {
    const tracker = createUsageLimitTracker(() => NOW)
    tracker.observe(
      ACCOUNT,
      quota({ "grace-5h-utilization": 0.1, "5h-reset": IN_ONE_HOUR }),
    )
    assert.equal(tracker.status(ACCOUNT).state, "grace")
    assert.deepEqual(tracker.status("cred_b"), { state: "ok" })
  })

  it("clears once the window resets", () => {
    let now = NOW
    const tracker = createUsageLimitTracker(() => now)
    tracker.observe(
      ACCOUNT,
      quota({ "grace-5h-utilization": 0.1, "5h-reset": IN_ONE_HOUR }),
    )
    now = (IN_ONE_HOUR + 1) * 1000
    assert.deepEqual(tracker.status(ACCOUNT), { state: "ok" })
  })
})
