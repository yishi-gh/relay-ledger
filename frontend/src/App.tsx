import * as React from "react"
import { AlertTriangle, X } from "lucide-react"
import { TooltipProvider } from "@/components/ui/tooltip"
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { AppSidebar, type ViewKey } from "@/components/app-sidebar"
import { TopBar } from "@/components/top-bar"
import { OverviewView, type KpiData } from "@/components/overview-view"

const ProfitView = React.lazy(() =>
  import("@/components/profit-view").then((m) => ({ default: m.ProfitView }))
)
const DetailsView = React.lazy(() =>
  import("@/components/details-view").then((m) => ({ default: m.DetailsView }))
)
const RankView = React.lazy(() =>
  import("@/components/rank-view").then((m) => ({ default: m.RankView }))
)
const ModelsView = React.lazy(() =>
  import("@/components/models-view").then((m) => ({ default: m.ModelsView }))
)
const UpstreamsView = React.lazy(() =>
  import("@/components/upstreams-view").then((m) => ({ default: m.UpstreamsView }))
)
const ChannelRoutesView = React.lazy(() =>
  import("@/components/channel-routes-view").then((m) => ({ default: m.ChannelRoutesView }))
)
const QualityView = React.lazy(() =>
  import("@/components/quality-view").then((m) => ({ default: m.QualityView }))
)
const SystemView = React.lazy(() =>
  import("@/components/system-view").then((m) => ({ default: m.SystemView }))
)
const SettingsView = React.lazy(() =>
  import("@/components/settings-view").then((m) => ({ default: m.SettingsView }))
)
import {
  fetchView,
  type ChannelsDetailViewPayload,
  type DateRange,
  type GroupsDetailViewPayload,
  type Meta,
  type ModelsViewPayload,
  type OverviewViewPayload,
  type ProfitViewPayload,
  type QualityViewPayload,
  type RangeType,
  type RankViewPayload,
  type RoutesViewPayload,
  type SystemViewPayload,
  type UpstreamsViewPayload,
  type ViewName,
  type ViewPayloadMap,
} from "@/lib/api"
import {
  buildViewCacheKey,
  getViewCache,
  invalidateViewCache,
  isStaticView,
  isViewCacheFresh,
  setViewCache,
} from "@/lib/view-cache"
import { getInitialTimeRangeSelection, rememberTimeRange, useSettings } from "@/lib/settings"
import { startAutoRefresh } from "@/lib/refresh"
import { refreshCollection, type CollectionRefreshPayload } from "@/lib/collection-refresh"
import { formatTimestampShort } from "@/lib/formatters"
import { aggregateProfitBuckets, buildTrafficChartData } from "@/lib/dashboard-data"
import { bucketLabel, getTimeRangeKey, validateCustomRange } from "@/lib/time-range"

const CHANNEL_COLOR_MAP: Record<string, string> = {}

function registerChannelColors(channelIds: string[]) {
  const missing = [...new Set(channelIds)]
    .filter((id) => CHANNEL_COLOR_MAP[id] === undefined)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  for (const id of missing) {
    const index = Object.keys(CHANNEL_COLOR_MAP).length
    CHANNEL_COLOR_MAP[id] = `var(--chart-${(index % 12) + 1})`
  }
}

function getChannelColor(channelId: number): string {
  const key = String(channelId)
  if (CHANNEL_COLOR_MAP[key] === undefined) {
    registerChannelColors([key])
  }
  return CHANNEL_COLOR_MAP[key]
}

const VALID_VIEWS: ViewKey[] = [
  "overview",
  "profit",
  "rank",
  "models",
  "channels_detail",
  "groups_detail",
  "upstreams",
  "routes",
  "quality",
  "system",
  "settings",
]

const VIEW_TITLES: Record<ViewKey, string> = {
  overview: "总览",
  profit: "盈利",
  rank: "排行",
  models: "模型经营",
  channels_detail: "渠道明细",
  groups_detail: "分组明细",
  upstreams: "上游账户",
  routes: "渠道路由",
  quality: "数据质量",
  system: "系统状态",
  settings: "系统设置",
}

interface RouteState {
  view: ViewKey
}

/**
 * 纯函数：只读 URL，不写 history，渲染期可安全调用。
 * 规范化（把老别名写回规范 view）统一放在挂载后的 effect 里做。
 * 旧健康页与 availability 入口统一回到对应明细页。
 */
function parseRouteState(): RouteState {
  if (typeof window === "undefined") {
    return { view: "overview" }
  }

  const params = new URLSearchParams(window.location.search)
  const rawView = params.get("view")?.replace(/-/g, "_")
  const detailView = params.get("level") === "group" ? "groups_detail" : "channels_detail"

  if (!rawView) {
    return { view: "overview" }
  }

  if (rawView === "health" || rawView === "details") {
    return { view: detailView }
  }

  if (rawView === "quality") {
    return { view: "quality" }
  }

  if (rawView === "ops") {
    return { view: "system" }
  }

  if (rawView === "capital") {
    return { view: "upstreams" }
  }

  if (rawView === "channels_detail" || rawView === "channels_table") {
    return { view: "channels_detail" }
  }

  if (rawView === "groups_detail" || rawView === "groups_table") {
    return { view: "groups_detail" }
  }

  if (
    rawView === "rank" ||
    rawView === "channels_rank" ||
    rawView === "groups_rank"
  ) {
    return { view: "rank" }
  }

  if (VALID_VIEWS.includes(rawView as ViewKey)) {
    return { view: rawView as ViewKey }
  }

  return { view: "overview" }
}

/** 生成规范 URL：保留 preview 等既有参数，废弃的 level/tab 一律清除。 */
function buildViewUrl(
  href: string,
  view: ViewKey | "capital",
): string {
  const url = new URL(href)
  url.searchParams.set("view", view === "capital" ? "upstreams" : view)

  url.searchParams.delete("level")
  url.searchParams.delete("tab")

  return `${url.pathname}${url.search}${url.hash}`
}

function normalizeRouteUrl(route: RouteState) {
  if (typeof window === "undefined" || !new URLSearchParams(window.location.search).has("view")) return
  const canonical = buildViewUrl(window.location.href, route.view)
  const current = `${window.location.pathname}${window.location.search}${window.location.hash}`
  if (canonical !== current) window.history.replaceState(window.history.state, "", canonical)
}

function pushRoute(url: string) {
  if (typeof window === "undefined") return
  const current = `${window.location.pathname}${window.location.search}${window.location.hash}`
  if (url === current) return
  window.history.pushState({}, "", url)
}

interface ViewEntry {
  view: ViewKey
  cacheKey: string
  payload: ViewPayloadMap[ViewName]
}

export function App() {
  const { preferences, timeRangeError } = useSettings()
  const initialRoute = React.useMemo(() => parseRouteState(), [])
  const [selection, setSelection] = React.useState(getInitialTimeRangeSelection)
  const { type: timeRange, customRange } = selection
  const [currentView, setCurrentView] = React.useState<ViewKey>(initialRoute.view)
  const [lastLoadedAt, setLastLoadedAt] = React.useState<number>(0)
  const [viewRefreshKey, setViewRefreshKey] = React.useState(0)

  const initialCacheKey = buildViewCacheKey(initialRoute.view, selection.type, selection.customRange)
  const [viewEntry, setViewEntry] = React.useState<ViewEntry | null>(() => {
    const cached = getViewCache<ViewPayloadMap[ViewName]>(initialCacheKey)
    return cached ? { view: initialRoute.view, cacheKey: initialCacheKey, payload: cached.data } : null
  })
  const [meta, setMeta] = React.useState<Meta | null>(() => viewEntry?.payload?.meta ?? null)
  const [loading, setLoading] = React.useState(() => {
    const cached = getViewCache(initialCacheKey)
    return !cached || !isViewCacheFresh(cached)
  })
  const [loadFailure, setLoadFailure] = React.useState<string | null>(null)
  const [rangeFailure, setRangeFailure] = React.useState<string | null>(null)
  const [collecting, setCollecting] = React.useState(false)
  const [collection, setCollection] = React.useState<CollectionRefreshPayload | null>(null)
  const [collectionFailure, setCollectionFailure] = React.useState<string | null>(null)
  const [dismissedCollectionNotice, setDismissedCollectionNotice] = React.useState<string | null>(null)

  React.useEffect(() => {
    normalizeRouteUrl(initialRoute)
  }, [initialRoute])

  const selectionRef = React.useRef(selection)
  const currentViewRef = React.useRef(currentView)
  const loadingRef = React.useRef(false)
  const lastLoadedAtRef = React.useRef(0)
  const activeLoadRef = React.useRef<{ key: string; controller: AbortController; promise: Promise<void> } | null>(null)
  const collectionControllerRef = React.useRef<AbortController | null>(null)

  React.useEffect(() => {
    selectionRef.current = selection
  }, [selection])

  React.useEffect(() => {
    currentViewRef.current = currentView
  }, [currentView])

  const performLoad = React.useCallback(
    (
      view: ViewKey,
      range: RangeType,
      custom?: DateRange | null,
      options?: { bypassCache?: boolean },
    ) => {
      const cacheKey = buildViewCacheKey(view, range, custom)
      const cached = !options?.bypassCache ? getViewCache<ViewPayloadMap[ViewName]>(cacheKey) : null
      if (cached) {
        setViewEntry({ view, cacheKey, payload: cached.data })
        if (cached.data.meta) setMeta(cached.data.meta)
        setLoadFailure(null)
        if (isViewCacheFresh(cached)) {
          activeLoadRef.current?.controller.abort()
          activeLoadRef.current = null
          loadingRef.current = false
          setLoading(false)
          return Promise.resolve()
        }
      }

      const active = activeLoadRef.current
      if (active?.key === cacheKey && !options?.bypassCache && !active.controller.signal.aborted) {
        return active.promise
      }
      active?.controller.abort()
      const controller = new AbortController()
      loadingRef.current = true
      setLoading(true)

      const promise = fetchView(view, range, custom, { signal: controller.signal })
        .then((result) => {
          if (controller.signal.aborted) return
          setViewCache(cacheKey, result)
          setViewEntry({ view, cacheKey, payload: result })
          if (result.meta) setMeta(result.meta)
          setLoadFailure(null)
          setViewRefreshKey((value) => value + 1)
          const loadedAt = Date.now()
          lastLoadedAtRef.current = loadedAt
          setLastLoadedAt(loadedAt)
        })
        .catch((err) => {
          if (controller.signal.aborted) return
          setLoadFailure(err instanceof Error ? err.message : String(err))
        })
        .finally(() => {
          if (activeLoadRef.current?.controller === controller) {
            activeLoadRef.current = null
            loadingRef.current = false
            setLoading(false)
          }
        })
      activeLoadRef.current = { key: cacheKey, controller, promise }
      return promise
    },
    [],
  )

  const cacheKey = buildViewCacheKey(currentView, timeRange, customRange)

  // 视图或有效时间键变化时走 SWR 单请求：时间无关视图（routes/quality/settings）切时间窗不重发请求
  React.useEffect(() => {
    void performLoad(currentView, selectionRef.current.type, selectionRef.current.customRange)
  }, [currentView, cacheKey, performLoad])

  React.useEffect(() => {
    return () => {
      activeLoadRef.current?.controller.abort()
      collectionControllerRef.current?.abort()
    }
  }, [])

  // 只读刷新：绕过前端 SWR 缓存重读当前 /api/view，不触碰上游采集
  const handleRefresh = React.useCallback(() => {
    const current = selectionRef.current
    void performLoad(currentViewRef.current, current.type, current.customRange, { bypassCache: true })
  }, [performLoad])

  // 显式人工同步上游：唯一会发送 POST /api/refresh 的入口
  const handleSync = React.useCallback(async () => {
    const current = selectionRef.current
    const view = currentViewRef.current
    if (collecting || current.type === "custom" || view === "settings") return

    collectionControllerRef.current?.abort()
    const controller = new AbortController()
    collectionControllerRef.current = controller
    setCollectionFailure(null)
    setCollection(null)
    setCollecting(true)

    try {
      const result = await refreshCollection({
        view,
        force: true,
        signal: controller.signal,
        onProgress: (next) => {
          if (!controller.signal.aborted) setCollection(next)
        },
      })
      if (controller.signal.aborted) return
      setCollection(result)
      invalidateViewCache()
      await performLoad(view, current.type, current.customRange, { bypassCache: true })
    } catch (error) {
      if (!controller.signal.aborted) {
        setCollectionFailure(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (collectionControllerRef.current === controller) {
        setCollecting(false)
      }
    }
  }, [collecting, performLoad])

  const handleTimeRangeChange = React.useCallback((range: RangeType, custom?: DateRange) => {
    try {
      const next = { type: range, customRange: range === "custom" ? validateCustomRange(custom) : null }
      setRangeFailure(null)
      rememberTimeRange(range, next.customRange ?? undefined)
      if (getTimeRangeKey(next.type, next.customRange) === getTimeRangeKey(selectionRef.current.type, selectionRef.current.customRange)) return
      selectionRef.current = next
      setLoadFailure(null)
      if (!isStaticView(currentViewRef.current)) {
        activeLoadRef.current?.controller.abort()
        setLoading(true)
      }
      setSelection(next)
    } catch (error) {
      setRangeFailure(error instanceof Error ? error.message : String(error))
    }
  }, [])

  // 自动刷新只执行本地视图重读，不触发上游采集
  React.useEffect(() => {
    return startAutoRefresh({
      intervalMinutes: preferences.refresh.intervalMinutes,
      pauseWhenHidden: preferences.refresh.pauseWhenHidden,
    }, {
      isLoading: () => loadingRef.current,
      getLastLoadedAt: () => lastLoadedAtRef.current,
      refresh: () => {
        const current = selectionRef.current
        return performLoad(currentViewRef.current, current.type, current.customRange, { bypassCache: true })
      },
    })
  }, [preferences.refresh.intervalMinutes, preferences.refresh.pauseWhenHidden, performLoad])

  const navigate = React.useCallback(
    (view: ViewKey) => {
      if (view === currentView) return
      collectionControllerRef.current?.abort()
      setCollecting(false)
      setCurrentView(view)
      if (typeof window !== "undefined") {
        pushRoute(buildViewUrl(window.location.href, view))
      }
    },
    [currentView],
  )

  React.useEffect(() => {
    const onPopState = () => setCurrentView(parseRouteState().view)
    window.addEventListener("popstate", onPopState)
    return () => window.removeEventListener("popstate", onPopState)
  }, [])

  const activePayload = viewEntry?.view === currentView ? viewEntry.payload : null
  const overviewPayload = currentView === "overview" ? (activePayload as OverviewViewPayload | null) : null
  const profitPayload = currentView === "profit" ? (activePayload as ProfitViewPayload | null) : null
  const rankPayload = currentView === "rank" ? (activePayload as RankViewPayload | null) : null
  const modelsPayload = currentView === "models" ? (activePayload as ModelsViewPayload | null) : null
  const channelsPayload = currentView === "channels_detail" ? (activePayload as ChannelsDetailViewPayload | null) : null
  const groupsPayload = currentView === "groups_detail" ? (activePayload as GroupsDetailViewPayload | null) : null
  const upstreamsPayload = currentView === "upstreams" ? (activePayload as UpstreamsViewPayload | null) : null
  const routesPayload = currentView === "routes" ? (activePayload as RoutesViewPayload | null) : null
  const qualityPayload = currentView === "quality" ? (activePayload as QualityViewPayload | null) : null
  const systemPayload = currentView === "system" ? (activePayload as SystemViewPayload | null) : null

  const currentOverview = overviewPayload?.overview ?? null
  const currentTrend = overviewPayload?.trend ?? null
  const currentProfit = overviewPayload?.profit ?? profitPayload?.profit ?? null

  const partialSpend = collection?.groups.find((group) => group.state === "partial" && group.spend_result)
  const collectionNoticeKey = collectionFailure
    ? `failure:${collectionFailure}`
    : partialSpend?.spend_result
      ? `partial:${partialSpend.request_id}:${partialSpend.last_attempt_at ?? 0}`
      : null

  const profitAgg = React.useMemo(
    () => (currentProfit ? aggregateProfitBuckets(currentProfit) : null),
    [currentProfit],
  )

  const kpiData: KpiData = React.useMemo(() => {
    const agg = profitAgg
    const upstreamCost = agg?.totals?.cost ?? null
    const profit = agg?.totals?.profit ?? null
    const margin = agg?.totals?.margin ?? null
    const coveredBuckets = agg?.totals?.coveredBuckets ?? 0
    const bucketCount = agg?.totals?.bucketCount ?? agg?.rows.length ?? 0
    const accountableRevenue = agg?.totals?.revenue ?? null

    if (timeRange === "24h") {
      const revenue = currentProfit
        ? currentProfit.sites.reduce((sum, s) => sum + (s.revenue || 0), 0) +
          (currentProfit.unmapped?.revenue || 0)
        : null
      const requests =
        currentTrend?.points.reduce((sum, p) => sum + (p.requests || 0), 0) ?? null

      return {
        revenue,
        tokens: currentOverview?.tokens?.total ?? null,
        requests,
        cacheRate: currentOverview?.cache_rate ?? null,
        upstreamCost,
        profit,
        margin,
        coveredBuckets,
        bucketCount,
        isCache7d: false,
        accountableRevenue,
      }
    }

    return {
      revenue: currentOverview?.revenue ?? null,
      tokens: currentOverview?.tokens?.total ?? null,
      requests: currentOverview?.requests ?? null,
      cacheRate: currentOverview?.cache_rate ?? null,
      upstreamCost,
      profit,
      margin,
      coveredBuckets,
      bucketCount,
      isCache7d: false,
      accountableRevenue,
    }
  }, [timeRange, currentOverview, currentProfit, currentTrend, profitAgg])

  const activeChannels = React.useMemo(() => {
    const shareIds = (overviewPayload?.channel_shares?.rows ?? []).map((channel) =>
      String(channel.channel_id)
    )
    if (!currentProfit) {
      if (shareIds.length > 0) registerChannelColors(shareIds)
      return []
    }
    const list = (currentProfit.series.revenue_by_channel ?? [])
      .map((channel) => ({
        key: `channel:${channel.channel_id}`,
        channel_id: channel.channel_id,
        name: channel.channel_name || `渠道 #${channel.channel_id}`,
        revenue: channel.points.reduce<number>((sum, value) => sum + (value ?? 0), 0),
      }))
      .filter((channel) => channel.revenue > 0)
      .sort((a, b) => b.revenue - a.revenue || a.channel_id - b.channel_id)
    registerChannelColors([...list.map((c) => String(c.channel_id)), ...shareIds])
    return list
  }, [currentProfit, overviewPayload?.channel_shares])

  const trendChartData = React.useMemo(() => {
    if (!currentProfit || activeChannels.length === 0) return []
    return currentProfit.buckets.map((bucket, index) => {
      const label = bucketLabel(bucket.label, currentProfit.granularity)
      const pointData: Record<string, string | number> = {
        label,
        fullLabel: bucket.label,
      }
      for (const channel of currentProfit.series.revenue_by_channel ?? []) {
        const val = channel.points[index]
        if (val != null && val > 0) {
          pointData[`channel:${channel.channel_id}`] = val
        }
      }
      return pointData
    })
  }, [activeChannels, currentProfit])

  const trafficChartData = React.useMemo(
    () => buildTrafficChartData(currentTrend, overviewPayload?.range ?? null),
    [currentTrend, overviewPayload?.range],
  )

  const profitChartData = profitAgg?.rows ?? []

  const tableData = React.useMemo(() => {
    if (!currentProfit) return []
    return [...currentProfit.sites].sort((a, b) => (b.revenue ?? 0) - (a.revenue ?? 0))
  }, [currentProfit])

  const syncDisabled = timeRange === "custom" || currentView === "settings"
  const syncTitle = timeRange === "custom"
    ? "自定义时间窗口为历史固定区间，请切换到预设范围后同步上游"
    : currentView === "settings"
      ? "系统设置页无需同步业务数据"
      : "强制向控制台与上游拉取最新数据"

  return (
    <TooltipProvider>
      <SidebarProvider
        className="min-h-dvh md:h-dvh md:max-h-dvh md:overflow-hidden"
        style={
          {
            "--sidebar-width": "10rem",
            "--sidebar-width-icon": "3rem",
          } as React.CSSProperties
        }
      >
        <AppSidebar
          currentView={currentView}
          onSelectView={navigate}
          siteName={meta?.site_name}
        />

        <SidebarInset className="min-w-0 min-h-dvh md:h-dvh md:max-h-dvh md:overflow-hidden flex flex-col flex-1 [&>header]:shrink-0">
          <TopBar
            title={VIEW_TITLES[currentView] || "Relay Ledger"}
            maxT={meta?.max_t ?? undefined}
            rows={meta?.rows}
            timeRange={timeRange}
            customRange={customRange}
            onTimeRangeChange={handleTimeRangeChange}
            onRefresh={handleRefresh}
            refreshing={loading}
            onSync={() => { void handleSync() }}
            syncing={collecting}
            syncDisabled={syncDisabled}
            syncTitle={syncTitle}
            syncStatusText={collecting ? "正在同步上游…" : null}
          />

          {collectionNoticeKey && collectionNoticeKey !== dismissedCollectionNotice ? (
            <div className="pointer-events-none fixed bottom-4 right-4 z-50 w-[min(460px,calc(100vw-2rem))]">
              <Alert
                variant={collectionFailure ? "destructive" : "default"}
                data-floating="collection"
                className={`pointer-events-auto relative max-h-[45dvh] overflow-y-auto pr-10 shadow-xl backdrop-blur-md ${
                  collectionFailure
                    ? "border-destructive/50 bg-destructive/10 text-destructive"
                    : "border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400"
                }`}
              >
                <AlertTriangle className={collectionFailure ? undefined : "text-amber-600 dark:text-amber-400"} />
                <AlertTitle>{collectionFailure ? "本次采集未完成" : "余额与充值部分成功"}</AlertTitle>
                <AlertDescription className={collectionFailure ? undefined : "text-amber-700/90 dark:text-amber-300/90"}>
                  {collectionFailure ? (
                    `${collectionFailure}。当前保留已有数据。`
                  ) : partialSpend?.spend_result ? (
                    <>
                      <span title={partialSpend.spend_result.updated_accounts.join("、")}>
                        已更新 {partialSpend.spend_result.updated_accounts.length} 个账户余额
                        {partialSpend.last_attempt_at != null
                          ? `（${formatTimestampShort(partialSpend.last_attempt_at)}）`
                          : ""}。
                      </span>
                      {" "}异常：{partialSpend.spend_result.issues.map((issue) => `${issue.name}：${issue.reason}`).join("、")}
                    </>
                  ) : null}
                </AlertDescription>
                <button
                  type="button"
                  aria-label="关闭采集提示"
                  onClick={() => setDismissedCollectionNotice(collectionNoticeKey)}
                  className="absolute right-2 top-2 rounded-md p-1 text-current opacity-70 transition-opacity hover:bg-black/5 hover:opacity-100 dark:hover:bg-white/10"
                >
                  <X className="size-4" />
                </button>
              </Alert>
            </div>
          ) : null}

          <main className="dashboard-main flex-1 min-h-0 md:overflow-hidden flex flex-col p-3.5 md:p-4 xl:p-4.5 min-w-0">
            {activePayload && loadFailure && (
              <Alert variant="destructive" className="mb-4 shrink-0">
                <AlertTriangle />
                <AlertTitle>本次数据读取失败</AlertTitle>
                <AlertDescription>{loadFailure}。当前保留已有数据。</AlertDescription>
              </Alert>
            )}
            {(rangeFailure || timeRangeError) && (
              <Alert variant="destructive" className="mb-4 shrink-0">
                <AlertTriangle />
                <AlertTitle>时间范围异常</AlertTitle>
                <AlertDescription>{rangeFailure || timeRangeError}</AlertDescription>
              </Alert>
            )}

            <div className="dashboard-workspace flex-1 min-h-0 min-w-0 flex flex-col md:overflow-hidden">
            {!activePayload && loadFailure ? (
              <div className="flex-1 min-h-0 flex flex-col items-center justify-center gap-3 text-center">
                <AlertTriangle className="size-6 text-destructive" />
                <div className="text-[14px] leading-[20px] font-medium">数据读取失败</div>
                <div className="text-[12px] leading-[16px] text-muted-foreground max-w-md">{loadFailure}</div>
                <Button variant="outline" size="sm" onClick={handleRefresh} disabled={loading}>
                  重试
                </Button>
              </div>
            ) : !activePayload && loading ? (
              <div className="flex-1 min-h-0 flex flex-col gap-4">
                <div className="grid grid-cols-1 sm:grid-cols-3 xl:grid-cols-5 gap-4 shrink-0">
                  {Array.from({ length: 5 }).map((_, index) => (
                    <Skeleton key={index} className="h-24 rounded-xl" />
                  ))}
                </div>
                <Skeleton className="h-[260px] md:flex-1 rounded-xl" />
              </div>
            ) : (
              <>
                {currentView === "overview" && overviewPayload && (
                  <OverviewView
                    timeRange={timeRange}
                    kpiData={kpiData}
                    activeChannels={activeChannels}
                    trendChartData={trendChartData}
                    trafficChartData={trafficChartData}
                    getChannelColor={getChannelColor}
                    capital={overviewPayload.capital}
                    accounts={overviewPayload.accounts_sync}
                    profitData={overviewPayload.profit}
                    quality={overviewPayload.quality_summary}
                    channels={overviewPayload.channel_shares?.rows ?? []}
                    onNavigateQuality={() => navigate("quality")}
                  />
                )}

                <React.Suspense
                  fallback={
                    <div className="flex-1 min-h-0 flex flex-col gap-3">
                      <Skeleton className="h-24 rounded-xl" />
                      <Skeleton className="flex-1 min-h-[220px] rounded-xl" />
                    </div>
                  }
                >
                  {currentView === "profit" && profitPayload && (
                    <ProfitView
                      timeRange={timeRange}
                      profitChartData={profitChartData}
                      tableData={tableData}
                      quality={profitPayload.profit?.quality}
                      unmappedRevenue={profitPayload.profit?.unmapped?.revenue}
                    />
                  )}

                  {currentView === "rank" && rankPayload && (
                    <RankView
                      timeRange={timeRange}
                      channels={rankPayload.channels?.rows ?? []}
                      groups={rankPayload.groups?.groups ?? []}
                      users={rankPayload.users?.users ?? []}
                      profitSites={rankPayload.profit_sites ?? []}
                      modelsData={rankPayload.models}
                      statusChannel={rankPayload.status_channel}
                      loading={loading}
                      error={loadFailure}
                      dateRange={rankPayload.range}
                      refreshKey={viewRefreshKey}
                      onNavigateChannelsDetail={() => navigate("channels_detail")}
                      onNavigateGroupsDetail={() => navigate("groups_detail")}
                    />
                  )}

                  {currentView === "models" && modelsPayload && (
                    <ModelsView
                      timeRange={timeRange}
                      dateRange={modelsPayload.range}
                      modelsData={modelsPayload.models}
                      loading={loading}
                      error={loadFailure}
                      onRetry={handleRefresh}
                      previewMode={import.meta.env.DEV && Boolean(meta?.preview)}
                    />
                  )}

                  {currentView === "channels_detail" && channelsPayload && (
                    <DetailsView
                      key="channels_detail"
                      timeRange={timeRange}
                      dateRange={channelsPayload.range}
                      channels={channelsPayload.channels?.rows ?? []}
                      groups={[]}
                      statusData={channelsPayload.status}
                      fixedLevel="channel"
                    />
                  )}

                  {currentView === "groups_detail" && groupsPayload && (
                    <DetailsView
                      key="groups_detail"
                      timeRange={timeRange}
                      dateRange={groupsPayload.range}
                      channels={[]}
                      groups={groupsPayload.groups?.groups ?? []}
                      statusData={groupsPayload.status}
                      fixedLevel="group"
                    />
                  )}

                  {currentView === "upstreams" && upstreamsPayload && (
                    <UpstreamsView
                      timeRange={timeRange}
                      accounts={upstreamsPayload.upstreams?.accounts ?? []}
                      capital={upstreamsPayload.capital}
                      profitSites={upstreamsPayload.profit_sites ?? []}
                      quality={upstreamsPayload.profit_quality}
                      dateRange={upstreamsPayload.range}
                      refreshKey={viewRefreshKey}
                    />
                  )}

                  {currentView === "routes" && routesPayload && (
                    <ChannelRoutesView
                      refreshKey={viewRefreshKey}
                      routesData={routesPayload.routes}
                      loading={loading}
                      error={loadFailure}
                      onRefresh={handleRefresh}
                    />
                  )}

                  {currentView === "quality" && qualityPayload && (
                    <QualityView
                      quality={qualityPayload.quality ?? {}}
                      accounts={qualityPayload.accounts ?? []}
                      dateRange={null}
                      timeRange={timeRange}
                      previewMode={import.meta.env.DEV && Boolean(meta?.preview)}
                    />
                  )}

                  {currentView === "system" && systemPayload && (
                    <SystemView
                      quality={{}}
                      accounts={[]}
                      servicesData={systemPayload.services}
                      errorsData={systemPayload.errors}
                      healthzOk={systemPayload.healthz?.ok ?? null}
                      externalLoading={loading}
                      externalError={loadFailure}
                      dateRange={systemPayload.range}
                      timeRange={timeRange}
                      lastRefreshTime={lastLoadedAt}
                      refreshKey={viewRefreshKey}
                    />
                  )}

                  {currentView === "settings" && (
                    <SettingsView
                      meta={meta}
                      lastRefreshTime={lastLoadedAt}
                    />
                  )}
                </React.Suspense>
              </>
            )}
            </div>
          </main>
        </SidebarInset>
      </SidebarProvider>
    </TooltipProvider>
  )
}

export default App
