import { describe, expect, it } from "vitest"
import { createElement } from "preact"
import { groupsOf, safeNodes, sample, speedHistory, type Node } from "./api"
import { normalizeConfig } from "./config"
import { memo } from "./memo"
import {
  baseOf,
  bytes,
  compactBytes,
  convertCurrency,
  cpuName,
  cycle,
  cycleMonths,
  deployed,
  fleetBilling,
  fleetParts,
  isInMaintenance,
  money,
  monthUsage,
  monthlyCost,
  muteRemainingText,
  osName,
  pair,
  percent,
  powerHoursText,
  remainingValue,
  shortMoney,
  sinceSeen,
  splitRemarks,
  uptime,
} from "./format"
import {
  axisBytes,
  axisTop,
  despike,
  quarters,
  RATE_FLOOR,
  rateAxis,
  timeTicks,
  windows,
  withGaps,
} from "./chartMath"

describe("byte & rate formatting", () => {
  it("formats bytes across binary and decimal bases without sub-byte underflow", () => {
    expect(bytes(0)).toBe("0 B")
    expect(bytes(0.5)).toBe("0 B")
    expect(bytes(-10)).toBe("0 B")
    expect(bytes(1023)).toBe("1023 B")
    expect(bytes(1024)).toBe("1.00 KB")
    expect(bytes(10 * 1024)).toBe("10.0 KB")
    expect(bytes(100 * 1024)).toBe("100 KB")
    expect(bytes(1e12, undefined, 1000)).toBe("1.00 TB")
    expect(compactBytes(1536)).toBe("1.5K")
    expect(baseOf({ traffic_base: 1000 })).toBe(1000)
    expect(baseOf({})).toBe(1024)
  })

  it("shares unit on pair() when magnitudes match", () => {
    expect(pair(300 * 1024 ** 2, 900 * 1024 ** 2)).toBe("300.00 / 900.00 MB")
    expect(pair(300 * 1024 ** 2, 3 * 1024 ** 3)).toBe("300 MB / 3.00 GB")
  })

  it("computes plan traffic usage across modes", () => {
    expect(monthUsage({ month_rx: 100, month_tx: 250, traffic_mode: "sum" })).toBe(350)
    expect(monthUsage({ month_rx: 100, month_tx: 250, traffic_mode: "max" })).toBe(250)
    expect(monthUsage({ month_rx: 100, month_tx: 250, traffic_mode: "up" })).toBe(250)
    expect(monthUsage({ month_rx: 100, month_tx: 250, traffic_mode: "down" })).toBe(100)
    expect(monthUsage({ month_used: 999, month_rx: 100, month_tx: 250, traffic_mode: "sum" })).toBe(999)
  })
})

describe("public_remark capsule tags & hardware strings", () => {
  it("splits public_remark on pipe and middle-dot delimiters", () => {
    expect(splitRemarks("CN2 GIA | DMIT · 三网直连")).toEqual(["CN2 GIA", "DMIT", "三网直连"])
    expect(splitRemarks("  BGP 优化 |  | 10Gbps  ")).toEqual(["BGP 优化", "10Gbps"])
    expect(splitRemarks("")).toEqual([])
    expect(splitRemarks(undefined)).toEqual([])
  })

  it("cleans vendor boilerplate from OS and CPU names", () => {
    expect(osName("Debian GNU/Linux 13 (trixie)")).toBe("Debian 13")
    expect(cpuName("Intel(R) Xeon(R) CPU E5-2680 8-Core Processor")).toBe("Intel Xeon E5-2680")
    expect(uptime(2 * 86400 + 5 * 3600)).toBe("2 天 5 时")
    expect(percent(150, 100)).toBe(150)
  })
})

describe("currency conversion, monthly cost & remaining value", () => {
  it("converts between major currencies and formats compactly", () => {
    expect(convertCurrency(100, "CNY", "CNY")).toBe(100)
    const usdToCny = convertCurrency(10, "USD", "CNY")
    expect(usdToCny).toBeCloseTo(72.4, 1)
    const usdToHkd = convertCurrency(10, "USD", "HKD")
    expect(usdToHkd).toBeGreaterThan(75)
    expect(money(100, "CNY")).toBe("¥100.00")
    expect(shortMoney(128.5, "CNY")).toBe("¥128.5")
    expect(shortMoney(1200, "JPY")).toBe("JP¥1,200")
  })

  it("calculates remaining value and monthly cost accurately", () => {
    expect(cycle("yearly")).toBe("年付")
    expect(cycle("60m")).toBe("5 年付")
    expect(cycle("once")).toBe("一次性")
    expect(cycleMonths("quarterly")).toBe(3)

    // Yearly $36.50 with 182.5 days left -> exactly $18.25 USD
    const halfYearLeft = remainingValue(
      { price: 36.5, currency: "USD", billing_cycle: "yearly", expires_at: "2027-06-01", expires_in: 182.5 },
      "USD",
    )
    expect(halfYearLeft).toBeCloseTo(18.25, 2)

    // Expired node -> 0 remaining value
    expect(
      remainingValue(
        { price: 49.99, currency: "USD", billing_cycle: "yearly", expires_at: "2026-01-01", expires_in: -3 },
        "CNY",
      ),
    ).toBe(0)

    // One-time / free -> null remaining value, 0 monthly cost
    expect(
      remainingValue(
        { price: 120, currency: "USD", billing_cycle: "once", expires_at: null, expires_in: null },
        "CNY",
      ),
    ).toBeNull()
    expect(monthlyCost({ price: 120, currency: "CNY", billing_cycle: "yearly" }, "CNY")).toBe(10)

    const summary = fleetBilling(
      [
        { price: 120, currency: "CNY", billing_cycle: "yearly", expires_at: "2027-06-01", expires_in: 182.5 } as Node,
        { price: 30, currency: "CNY", billing_cycle: "monthly", expires_at: "2026-12-05", expires_in: 5 } as Node,
      ],
      "CNY",
    )
    expect(summary.paidCount).toBe(2)
    expect(summary.monthly).toBeCloseTo(40, 2)
    expect(summary.remaining).toBeCloseTo(60 + 5, 2)
    expect(summary.expiringSoon).toBe(1)
  })
})

describe("chart axes, gap detection & Hampel despike filter", () => {
  it("breaks series across offline stretches (> 2x median interval)", () => {
    const gapped = withGaps([0, 60, 120, 180, 600, 660].map((ts) => ({ ts, v: 1 })))
    expect(gapped.some((r) => "gap" in r && r.gap)).toBe(true)
    expect(withGaps([0, 60, 180, 240].map((ts) => ({ ts, v: 1 }))).every((r) => !("gap" in r))).toBe(true)
  })

  it("builds round logarithmic rate axes and quarter grids", () => {
    expect(RATE_FLOOR).toBe(1024)
    expect(axisTop(63, 4, 100)).toBe(80)
    expect(quarters(32 * 1024 ** 2).map(axisBytes)).toEqual(["0 B", "8 MB", "16 MB", "24 MB", "32 MB"])
    const r = rateAxis(209, 70 * 1024 ** 2)
    expect(r.domain.map(axisBytes)).toEqual(["1 KB", "100 MB"])
    expect(windows(365).at(-1)).toEqual({ hours: 8760, label: "1 年" })
    expect(timeTicks(Date.now() - 86_400_000, Date.now()).length).toBeLessThanOrEqual(8)
  })

  it("removes isolated spikes with Hampel filter while preserving sustained congestion and null timeouts", () => {
    const flat = [20, 21, 20, 22, 21, 20, 21]
    expect(despike(flat)).toEqual(flat)
    expect(despike([20, 21, 20, 900, 21, 20, 21])[3]).toBe(21)
    expect(despike([20, 21, 300, 310, 305, 300, 21, 20]).slice(2, 6)).toEqual([300, 310, 305, 300])
    expect(despike([20, null, 900, null, 21])).toEqual([20, null, 21, null, 21])
    expect(despike([180, 180, 181, 180, 2000, 180, 180, 181, 180])[4]).toBe(180)
  })
})

describe("api safety, fleet status & theme config validation", () => {
  it("isolates malformed node metrics and tracks per-group speed history", () => {
    const valid = {
      id: 1,
      group: "亚太",
      online: true,
      cpu_cores: 2,
      mem_total: 1024,
      last_seen: 10,
      last_seen_ago: 90,
      metrics: {
        uptime: 100, cpu: 12, load: [0.1, 0.2, 0.3],
        mem_total: 1024, mem_used: 512, swap_total: 0, swap_used: 0,
        disk_total: 2048, disk_used: 1024, net_rx: 500, net_tx: 200,
        total_rx: 1000, total_tx: 2000, month_rx: 500, month_tx: 200,
        tcp: 5, udp: 2, procs: 40,
      },
    } as Node
    const broken = { ...valid, id: 2, metrics: { ...valid.metrics!, cpu: Number.NaN } } as Node
    const res = safeNodes([broken, valid])
    expect(res[0].metrics).toBeNull()
    expect(res[1].metrics).not.toBeNull()
    expect(groupsOf([valid, { group: "" }])).toEqual(["亚太"])
    sample([valid])
    expect(speedHistory.get("亚太")?.at(-1)?.rx).toBe(500)
    expect(sinceSeen(valid)).toBe(90)
    expect(deployed(valid)).toBe(true)
    expect(fleetParts([valid])).toEqual(["全部在线"])
  })

  it("validates theme.json config values against select options", () => {
    const cfg = normalizeConfig({
      show_summary: false,
      default_view: "matrix",
      show_billing: true,
      target_currency: "USD",
      notice: "  系统升级维护中  ",
    })
    expect(cfg).toEqual({
      show_summary: false,
      default_view: "matrix",
      show_billing: true,
      target_currency: "USD",
      notice: "系统升级维护中",
    })
    const fallback = normalizeConfig({ default_view: "invalid", target_currency: "BTC" })
    expect(fallback.default_view).toBe("grid")
    expect(fallback.target_currency).toBe("CNY")
  })

  it("wraps memoized components as separate child VNodes so inner hooks remain independent", () => {
    const Inner = ({ label }: { label: string }) => createElement("span", null, label)
    const Wrapped = memo(Inner)
    const vnode = createElement(Wrapped, { label: "ok" })
    expect(typeof vnode.type).toBe("function")
    expect((vnode.type as { displayName?: string }).displayName).toBe("Memo(Inner)")
  })

  it("formats v3.0 SMART power_hours, maintenance windows, and map view config", () => {
    expect(powerHoursText(undefined)).toBe("—")
    expect(powerHoursText(18)).toBe("18h")
    expect(powerHoursText(4280)).toBe("4,280h (178天)")
    expect(powerHoursText(19500)).toBe("19,500h (2.2年)")

    const now = 1_700_000_000
    expect(isInMaintenance({ mute_until: now + 3600 }, now)).toBe(true)
    expect(isInMaintenance({ mute_until: now - 10 }, now)).toBe(false)
    expect(isInMaintenance({ mute_until: 0 }, now)).toBe(false)
    expect(muteRemainingText(now + 7500, now)).toContain("计划维护中")

    const parts = fleetParts(
      [
        { online: true, cpu_cores: 4, mem_total: 1024 },
        { online: false, cpu_cores: 4, mem_total: 1024, mute_until: now + 1800 },
        { online: false, cpu_cores: 2, mem_total: 1024, mute_until: 0 },
      ],
      now,
    )
    expect(parts).toEqual(["1 维护中", "1 离线"])
    expect(normalizeConfig({ default_view: "map" }).default_view).toBe("map")
  })
})
