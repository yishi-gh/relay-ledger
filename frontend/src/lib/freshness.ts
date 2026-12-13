import { getServerSettings } from "@/lib/settings"

export interface UpstreamLike {
  id?: string
  name?: string
  last_sync?: number | null
}

export interface StaleAccountInfo {
  id?: string
  name: string
  last: number | null
  minutes: number | null
}

/** 分钟后按陈旧程度分档：warnMinutes 内正常，dangerMinutes 内告警，超过或缺失即失效/未同步 */
export function freshnessTone(
  minutes: number | null | undefined,
  thresholds = getServerSettings().monitoring.freshness
): "muted" | "warn" | "bad" {
  if (minutes == null || !Number.isFinite(minutes)) return "bad"
  if (minutes <= thresholds.warnMinutes) return "muted"
  if (minutes <= thresholds.dangerMinutes) return "warn"
  return "bad"
}

/** 计算超过新鲜度阈值或从未同步的账户列表，供新鲜度卡片与总览摘要条复用。 */
export function computeStaleAccounts(
  accounts: UpstreamLike[] = [],
  clock: number = Date.now(),
  thresholds = getServerSettings().monitoring.freshness
): StaleAccountInfo[] {
  return accounts
    .map((a) => {
      const last = typeof a.last_sync === "number" ? a.last_sync : null
      const diffMs = last ? clock - last : null
      const minutes = diffMs != null ? Math.max(0, Math.floor(diffMs / 60000)) : null
      return { id: a.id, name: a.name || a.id || "未知账户", last, minutes }
    })
    .filter((a) => a.last == null || (a.minutes != null && a.minutes > thresholds.warnMinutes))
    .sort((a, b) => {
      if (a.last == null && b.last == null) return 0
      if (a.last == null) return -1
      if (b.last == null) return 1
      return (b.minutes ?? 0) - (a.minutes ?? 0)
    })
}
