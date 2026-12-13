import type { DateRange, RangeType, ViewName } from "./api"

export const FRESH_TTL_MS = 60_000
const MAX_CACHE_ENTRIES = 40

const STATIC_VIEWS = new Set<ViewName>(["routes", "quality", "settings"])

export interface ViewCacheEntry<T = unknown> {
  data: T
  fetchedAt: number
}

const cache = new Map<string, ViewCacheEntry>()

export function isStaticView(view: ViewName): boolean {
  return STATIC_VIEWS.has(view)
}

export function buildViewCacheKey(
  view: ViewName,
  rangeType: RangeType,
  customRange?: DateRange | null,
): string {
  if (isStaticView(view)) return `${view}:static`
  if (rangeType === "custom" && customRange) {
    return `${view}:custom:${customRange.from}:${customRange.to}`
  }
  return `${view}:${rangeType}`
}

export function getViewCache<T = unknown>(key: string): ViewCacheEntry<T> | null {
  const entry = cache.get(key)
  if (!entry) return null
  // LRU：命中时刷新插入顺序
  cache.delete(key)
  cache.set(key, entry)
  return entry as ViewCacheEntry<T>
}

export function setViewCache<T = unknown>(key: string, data: T, now = Date.now()): void {
  if (cache.has(key)) {
    cache.delete(key)
  } else if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value
    if (oldestKey !== undefined) cache.delete(oldestKey)
  }
  cache.set(key, { data, fetchedAt: now })
}

export function isViewCacheFresh(
  entry: { fetchedAt: number } | null | undefined,
  now = Date.now(),
): boolean {
  return Boolean(entry && now - entry.fetchedAt < FRESH_TTL_MS)
}

export function invalidateViewCache(prefixOrKey?: string): void {
  if (!prefixOrKey) {
    cache.clear()
    return
  }
  for (const key of Array.from(cache.keys())) {
    if (key === prefixOrKey || key.startsWith(`${prefixOrKey}:`)) {
      cache.delete(key)
    }
  }
}

export function clearViewCache(): void {
  cache.clear()
}
