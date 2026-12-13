import { useMemo } from "react"
import { FundingStrip } from "@/components/funding-strip"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { ComposedSvgChart, type ChartSeries } from "@/components/charts/composed-svg-chart"
import { Sparkline } from "@/components/charts/sparkline"
import {
  DollarSign,
  Activity,
  Cpu,
  Percent,
  HelpCircle,
} from "lucide-react"
import {
  formatCurrency,
  formatNumber,
  formatPercent,
  formatTokens,
  formatQuantity,
  formatRawNumber,
} from "@/lib/formatters"
import { formatTokenCn } from "@/components/table-utils"
import { getPreferences } from "@/lib/settings"
import type { ChannelRowData, QualityData, TrafficChartPoint } from "@/lib/api-types"
import type { ProfitData, RangeType } from "@/lib/api"

export type { TrafficChartPoint } from "@/lib/api-types"

export interface KpiData {
  revenue: number | null
  tokens: number | null
  requests: number | null
  cacheRate: number | null
  upstreamCost: number | null
  profit: number | null
  margin: number | null
  coveredBuckets: number
  bucketCount: number
  isCache7d: boolean
  accountableRevenue: number | null
}

export interface ActiveChannel {
  key: string
  channel_id: number
  name: string
  revenue: number
}

export type TrendChartItem = Record<string, string | number | null | undefined>

interface OverviewViewProps {
  timeRange: RangeType
  kpiData: KpiData
  activeChannels: ActiveChannel[]
  trendChartData: TrendChartItem[]
  trafficChartData: TrafficChartPoint[]
  getChannelColor: (channelId: number) => string
  capital?: import("@/lib/api").CapitalPayload | null
  accounts?: { name?: string; last_sync?: number | null }[]
  profitData?: ProfitData | null
  quality?: QualityData | null
  channels?: ChannelRowData[]
  onNavigateQuality?: () => void
}

export function OverviewView({
  kpiData,
  activeChannels,
  trendChartData,
  trafficChartData,
  getChannelColor,
  capital,
  accounts,
  profitData,
  quality,
  channels,
  onNavigateQuality,
}: OverviewViewProps) {
  const isRawUnit = getPreferences().display.unitSystem === "raw"
  // 为数字和单位预留完整刻度宽度，避免中文单位折行。
  const tokenAxisWidth = isRawUnit ? 108 : 76
  const trendSeries = useMemo<ChartSeries[]>(
    () =>
      activeChannels.map((channel) => ({
        key: channel.key,
        label: channel.name,
        type: "bar",
        axis: "left",
        stack: "revenue",
        color: getChannelColor(channel.channel_id),
      })),
    [activeChannels, getChannelColor]
  )
  const trafficSeries = useMemo<ChartSeries[]>(
    () => [
      { key: "tokens", label: "Token 消耗", type: "area", axis: "left", color: "var(--chart-2)" },
      { key: "cacheRate", label: "缓存命中率", type: "line", axis: "right", color: "var(--chart-3)", dashed: true },
    ],
    []
  )
  const ledgerAccounts = profitData?.sites.filter((site) => site.kind !== "external")
  const coveredAccounts = ledgerAccounts?.filter((site) => site.status === "complete").length
  const missingAccounts = profitData ? profitData.quality?.accounts_missing_balance?.length ?? 0 : undefined
  const collectionErrors = quality?.collect_errors?.filter((error) => error.reason !== "not_configured")
  const rankedChannels = channels?.filter((channel) => channel.revenue != null && Number.isFinite(channel.revenue) && channel.revenue > 0).sort((a, b) => b.revenue! - a.revenue!)
  const channelRevenue = rankedChannels?.reduce((sum, channel) => sum + channel.revenue!, 0) ?? 0
  const leadingChannel = rankedChannels?.[0]
  const leadingShare = leadingChannel && channelRevenue > 0 ? leadingChannel.revenue! / channelRevenue : null
  const channelSegments = channelRevenue > 0 && rankedChannels
    ? rankedChannels.map((channel) => ({
        key: String(channel.channel_id),
        label: channel.channel_name || `渠道 #${channel.channel_id}`,
        revenue: channel.revenue!,
        share: channel.revenue! / channelRevenue,
        color: getChannelColor(channel.channel_id),
      }))
    : []

  return (
    <div className="dashboard-view dashboard-overview dashboard-flow-fallback flex-1 min-h-0 min-w-0 flex flex-col gap-4 md:overflow-y-auto">
      {/* 1. KPI 分层：主卡 + 3 张辅卡 (紧凑行, shrink-0) */}
      <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4 items-stretch shrink-0">
        {/* 主卡：本站售出 */}
        <Card className="col-span-1 sm:col-span-2 lg:col-span-2 h-auto lg:h-full gap-0 py-0 shadow-xs flex flex-col">
          <CardHeader className="px-3.5 pt-3.5 pb-0 flex flex-row items-center justify-between space-y-0">
            <CardTitle className="text-[14px] leading-[20px] font-normal text-muted-foreground">
              本站售出
            </CardTitle>
            <DollarSign className="size-4 text-muted-foreground" />
          </CardHeader>
          <CardContent className="px-3.5 pb-3.5 pt-2 flex-1 flex flex-col">
            <div>
              <div className="text-[24px] leading-[36px] font-semibold font-mono tracking-tight text-foreground tabular-nums whitespace-nowrap">
                {formatCurrency(kpiData.revenue)}
              </div>
            </div>

            {/* 下方一行 3 个次级指标 */}
            <div className="pt-2 mt-2 border-t border-border/60">
              <div className="grid grid-cols-3 gap-2">
                <div className="space-y-0.5 min-w-0">
                  <div className="text-[12px] leading-[16px] text-muted-foreground truncate">上游成本</div>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[16px] leading-[24px] font-semibold font-mono tabular-nums text-foreground whitespace-nowrap">
                      {formatCurrency(kpiData.upstreamCost)}
                    </span>
                    {kpiData.upstreamCost == null && (
                      <Badge
                        variant="outline"
                        className="text-[12px] leading-[16px] h-5 px-1.5 py-0 font-medium text-muted-foreground inline-flex items-center shrink-0"
                      >
                        缺快照
                      </Badge>
                    )}
                  </div>
                </div>

                <div className="space-y-0.5 min-w-0">
                  <div className="text-[12px] leading-[16px] text-muted-foreground truncate">经营利润</div>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[16px] leading-[24px] font-semibold font-mono tabular-nums text-foreground whitespace-nowrap">
                      {formatCurrency(kpiData.profit)}
                    </span>
                    {kpiData.profit == null && (
                      <Badge
                        variant="outline"
                        className="text-[12px] leading-[16px] h-5 px-1.5 py-0 font-medium text-muted-foreground inline-flex items-center shrink-0"
                      >
                        缺快照
                      </Badge>
                    )}
                  </div>
                </div>

                <div className="space-y-0.5 min-w-0">
                  <div
                    className="text-[12px] leading-[16px] text-muted-foreground truncate cursor-help"
                    title="按可核算售出计算，不含缺快照或外部账户"
                  >
                    毛利率
                  </div>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span
                      className="text-[16px] leading-[24px] font-semibold font-mono tabular-nums text-foreground cursor-help whitespace-nowrap"
                      title="按可核算售出计算，不含缺快照或外部账户"
                    >
                      {formatPercent(kpiData.margin)}
                    </span>
                    {kpiData.margin == null && (
                      <Badge
                        variant="outline"
                        className="text-[12px] leading-[16px] h-5 px-1.5 py-0 font-medium text-muted-foreground inline-flex items-center shrink-0"
                      >
                        缺快照
                      </Badge>
                    )}
                  </div>
                </div>
              </div>

            </div>
          </CardContent>
        </Card>

        {/* 辅卡 1: 请求数 */}
        <Card data-slot="kpi-aux-card" className="col-span-1 sm:col-span-1 xl:col-span-1 h-auto xl:h-full gap-0 py-0 shadow-xs flex flex-col">
          <CardHeader className="px-3.5 pt-3.5 pb-0 flex flex-row items-center justify-between space-y-0">
            <CardTitle className="text-[14px] leading-[20px] font-normal text-muted-foreground">
              请求数
            </CardTitle>
            <Activity className="size-4 text-muted-foreground" />
          </CardHeader>
          <CardContent className="px-3.5 pb-3.5 pt-2 flex-1 flex flex-col gap-2">
            <div>
              <div className="text-[24px] leading-[36px] font-semibold font-mono tracking-tight text-foreground tabular-nums whitespace-nowrap">
                {formatNumber(kpiData.requests)}
              </div>
            </div>
            <Sparkline values={trafficChartData.map((point) => point.requests)} width={200} height={34} stroke="var(--chart-1)" className="mt-auto h-9 w-full" />
          </CardContent>
        </Card>

        {/* 辅卡 2: Token */}
        <Card data-slot="kpi-aux-card" className="col-span-1 sm:col-span-1 xl:col-span-1 h-auto xl:h-full gap-0 py-0 shadow-xs flex flex-col">
          <CardHeader className="px-3.5 pt-3.5 pb-0 flex flex-row items-center justify-between space-y-0">
            <CardTitle className="text-[14px] leading-[20px] font-normal text-muted-foreground">
              Token 消耗
            </CardTitle>
            <Cpu className="size-4 text-muted-foreground" />
          </CardHeader>
          <CardContent className="px-3.5 pb-3.5 pt-2 flex-1 flex flex-col gap-2">
            <div>
              <div className="text-[24px] leading-[36px] font-semibold font-mono tracking-tight text-foreground tabular-nums whitespace-nowrap">
                {formatTokens(kpiData.tokens)}
              </div>
            </div>
            <Sparkline values={trafficChartData.map((point) => point.tokens)} width={200} height={34} stroke="var(--chart-2)" className="mt-auto h-9 w-full" />
          </CardContent>
        </Card>

        {/* 辅卡 3: 缓存率 */}
        <Card data-slot="kpi-aux-card" className="col-span-1 sm:col-span-2 lg:col-span-1 h-auto lg:h-full gap-0 py-0 shadow-xs flex flex-col">
          <CardHeader className="px-3.5 pt-3.5 pb-0 flex flex-row items-center justify-between space-y-0">
            <div className="flex items-center gap-1">
              <CardTitle className="text-[14px] leading-[20px] font-normal text-muted-foreground">
                缓存率
              </CardTitle>
              {kpiData.isCache7d && (
                <Tooltip>
                  <TooltipTrigger render={<HelpCircle className="size-3.5 text-muted-foreground cursor-pointer" />} />
                  <TooltipContent>24 小时窗口暂无独立缓存统计，当前引用近 7 天整体缓存率</TooltipContent>
                </Tooltip>
              )}
            </div>
            <Percent className="size-4 text-muted-foreground" />
          </CardHeader>
          <CardContent className="px-3.5 pb-3.5 pt-2 flex-1 flex flex-col gap-2">
            <div>
              <div className="text-[24px] leading-[36px] font-semibold font-mono tracking-tight text-foreground tabular-nums whitespace-nowrap">
                {formatPercent(kpiData.cacheRate)}
              </div>
            </div>
            <Sparkline values={trafficChartData.map((point) => point.cacheRate)} width={200} height={34} stroke="var(--chart-3)" className="mt-auto h-9 w-full" />
            {kpiData.isCache7d && <span className="text-[12px] text-muted-foreground">近7天缓存率</span>}
          </CardContent>
        </Card>
      </section>

      {/* 2. 趋势双卡：桌面 xl 并排保留售出图更宽 (1.6 : 1)，小屏与窄视口自适应上下堆叠 */}
      <section className="overview-charts grid shrink-0 grid-cols-1 gap-4 md:grow md:basis-0 md:grid-rows-[repeat(2,minmax(260px,1fr))] lg:min-h-[280px] lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] lg:grid-rows-[minmax(280px,1fr)]">
        {/* 左卡：售出结构 (1.6fr) */}
        <Card className="dashboard-panel col-span-1 shadow-xs overflow-hidden flex flex-col min-w-0 p-4 gap-0 min-h-[350px] md:min-h-0">
          <CardHeader className="p-0 pb-2 shrink-0">
            <CardTitle className="text-[16px] leading-[24px] font-medium text-foreground">
              售出结构
            </CardTitle>
          </CardHeader>

          <CardContent className="p-0 pb-2 flex-1 min-h-[220px] md:min-h-0 flex flex-col w-full">
            <div className="w-full min-w-0 h-[220px] sm:h-[240px] md:h-auto flex-1 min-h-[200px] md:min-h-0 flex flex-col">
              <ComposedSvgChart
                data={trendChartData}
                labelKey="label"
                minHeight={180}
                className="flex-1 min-h-0"
                margin={{ top: 10, right: 10, left: 4, bottom: 0 }}
                leftAxis={{ width: 44, formatter: (val) => `$${val}` }}
                series={trendSeries}
                renderTooltip={(point) => {
                  const channelItems = activeChannels
                    .map((channel) => {
                      const raw = point[channel.key]
                      return {
                        channel,
                        value: typeof raw === "number" && Number.isFinite(raw) ? raw : 0,
                      }
                    })
                    .filter((item) => item.value > 0)
                    .sort((a, b) => b.value - a.value)
                  const totalRev = channelItems.reduce((sum, item) => sum + item.value, 0)

                  return (
                    <div className="space-y-1.5 min-w-[190px]">
                      <div className="font-medium text-foreground border-b border-border pb-1">
                        {typeof point.fullLabel === "string" ? point.fullLabel : String(point.label ?? "")}
                      </div>
                      <div className="space-y-1 max-h-[160px] overflow-y-auto">
                        {channelItems.map((item) => (
                          <div
                            key={item.channel.key}
                            className="flex items-center justify-between gap-3 text-muted-foreground text-[12px]"
                          >
                            <div className="flex items-center gap-2 truncate max-w-[140px]">
                              <span
                                className="size-2 rounded-full shrink-0"
                                style={{ backgroundColor: getChannelColor(item.channel.channel_id) }}
                              />
                              <span className="truncate">{item.channel.name}</span>
                            </div>
                            <span className="font-mono text-foreground tabular-nums font-semibold">
                              {formatCurrency(item.value)}
                            </span>
                          </div>
                        ))}
                      </div>
                      <div className="border-t border-border pt-1.5 flex justify-between font-medium text-[12px]">
                        <span className="text-muted-foreground">时段总额:</span>
                        <span className="font-mono tabular-nums text-foreground font-semibold">
                          {formatCurrency(totalRev)}
                        </span>
                      </div>
                    </div>
                  )
                }}
              />
            </div>
          </CardContent>
        </Card>

        {/* 右卡：调用流量 (1fr) */}
        <Card className="dashboard-panel col-span-1 shadow-xs overflow-hidden flex flex-col min-w-0 p-4 gap-0 min-h-[350px] md:min-h-0">
          <CardHeader className="p-0 pb-2 shrink-0">
            <CardTitle className="text-[16px] leading-[24px] font-medium text-foreground">
              调用流量
            </CardTitle>
          </CardHeader>

          <CardContent className="p-0 pb-2 flex-1 min-h-[220px] md:min-h-0 flex flex-col w-full">
            <div className="w-full min-w-0 h-[220px] sm:h-[240px] md:h-auto flex-1 min-h-[200px] md:min-h-0 flex flex-col">
              <ComposedSvgChart
                data={trafficChartData}
                labelKey="label"
                minHeight={180}
                className="flex-1 min-h-0"
                margin={{ top: 10, right: 6, left: 0, bottom: 0 }}
                leftAxis={{
                  width: tokenAxisWidth,
                  color: "var(--chart-2)",
                  formatter: (val) => formatQuantity(val),
                }}
                rightAxis={{
                  domain: [0, 1],
                  ticks: [0, 0.5, 1],
                  width: 34,
                  color: "var(--chart-3)",
                  formatter: (val) => `${Math.round(val * 100)}%`,
                }}
                series={trafficSeries}
                renderTooltip={(point) => {
                  const tokens = typeof point.tokens === "number" ? point.tokens : null
                  const cache = typeof point.cacheRate === "number" ? point.cacheRate : null

                  return (
                    <div className="space-y-1.5 min-w-[176px]">
                      <div className="font-medium text-foreground border-b border-border pb-1">
                        {typeof point.fullLabel === "string"
                          ? point.fullLabel
                          : typeof point.label === "string"
                            ? point.label
                            : ""}
                      </div>
                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-3 text-muted-foreground">
                          <span className="inline-flex items-center gap-1.5">
                            <span className="size-2 rounded-xs bg-[var(--chart-2)] shrink-0" />
                            <span>Token:</span>
                          </span>
                          <span
                            className="font-mono tabular-nums text-foreground font-semibold"
                            title={tokens != null ? `${formatRawNumber(tokens)} Tokens` : undefined}
                          >
                            {tokens != null ? formatTokenCn(tokens) : "—"}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-3 text-muted-foreground">
                          <span className="inline-flex items-center gap-1.5">
                            <span className="w-2 border-t-2 border-dashed border-[var(--chart-3)] shrink-0" />
                            <span>缓存率:</span>
                          </span>
                          <span className="font-mono tabular-nums text-foreground font-semibold">
                            {cache != null ? formatPercent(cache) : "—"}
                          </span>
                        </div>
                      </div>
                    </div>
                  )
                }}
              />
            </div>
          </CardContent>

        </Card>
      </section>

      <FundingStrip
        capital={capital}
        accounts={accounts}
        className="overview-funding"
        compactFreshness
        onNavigateFreshness={onNavigateQuality}
      />
      <section className="grid shrink-0 grid-cols-1 gap-4 md:grid-cols-2">
        <Card className="min-w-0 gap-2 p-4 shadow-xs">
          <CardHeader className="flex flex-row items-center justify-between p-0">
            <CardTitle className="text-[16px] leading-[24px] font-medium">核算覆盖</CardTitle>
            <span className="text-[12px] text-muted-foreground">当前区间</span>
          </CardHeader>
          <CardContent className="flex flex-wrap items-baseline gap-x-5 gap-y-1 p-0 text-[12px] text-muted-foreground">
            <span>已核算 <strong className="text-[20px] font-semibold tabular-nums text-foreground">{coveredAccounts ?? "—"}<span className="text-[13px] font-normal text-muted-foreground"> / {ledgerAccounts?.length ?? "—"}</span></strong></span>
            <span>缺快照 <strong className="tabular-nums text-foreground">{missingAccounts ?? "—"}</strong></span>
            <span title={collectionErrors?.map((error) => error.reason).join("；")}>采集异常 <strong className={collectionErrors?.length ? "text-destructive" : "text-foreground"}>{quality ? collectionErrors?.length ?? 0 : "—"}</strong></span>
          </CardContent>
        </Card>
        <Card className="min-w-0 gap-2 p-4 shadow-xs">
          <CardHeader className="flex flex-row items-center justify-between p-0">
            <CardTitle className="text-[16px] leading-[24px] font-medium">渠道占比</CardTitle>
            <span className="text-[12px] text-muted-foreground">在售渠道</span>
          </CardHeader>
          <CardContent className="flex min-w-0 flex-col gap-2 p-0">
            {channelSegments.length > 0 ? (
              <>
                <div
                  className="flex h-2.5 w-full overflow-hidden rounded-full bg-muted"
                  role="img"
                  aria-label={`渠道售出占比：${channelSegments.map((segment) => `${segment.label} ${formatPercent(segment.share)}`).join("，")}`}
                >
                  {channelSegments.map((segment) => (
                    <Tooltip key={segment.key}>
                      <TooltipTrigger
                        render={
                          <span
                            className="h-full min-w-px cursor-pointer transition-opacity first:rounded-l-full last:rounded-r-full hover:opacity-80"
                            style={{ width: `${segment.share * 100}%`, backgroundColor: segment.color }}
                          />
                        }
                      />
                      <TooltipContent side="top" sideOffset={4}>
                        <span className="font-semibold">{segment.label}</span>
                        <span className="font-mono font-semibold tabular-nums text-foreground">
                          {formatCurrency(segment.revenue)} · {formatPercent(segment.share)}
                        </span>
                      </TooltipContent>
                    </Tooltip>
                  ))}
                </div>
                <div className="flex min-w-0 items-center justify-between gap-3 text-[12px] leading-[16px]">
                  <span className="min-w-0 truncate text-muted-foreground">
                    {leadingChannel?.channel_name || (leadingChannel ? `渠道 #${leadingChannel.channel_id}` : "暂无售出")}
                  </span>
                  <span className="shrink-0 font-mono font-semibold tabular-nums text-foreground">
                    最高 {formatPercent(leadingShare)}
                  </span>
                </div>
              </>
            ) : (
              <span className="text-[13px] text-muted-foreground">暂无售出</span>
            )}
          </CardContent>
        </Card>
      </section>
    </div>
  )
}
