import { useMemo, useState } from "react"
import { FundingStrip } from "@/components/funding-strip"
import { computeStaleAccounts } from "@/lib/freshness"
import { KpiCard } from "@/components/kpi-card"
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
  ChevronRight,
} from "lucide-react"
import { cn } from "@/lib/utils"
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
  const [clockMs] = useState(() => Date.now())
  const staleAccounts = useMemo(
    () => computeStaleAccounts(accounts ?? [], clockMs),
    [accounts, clockMs]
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
    <div className="dashboard-view dashboard-overview flex-1 min-h-0 min-w-0 flex flex-col gap-3 md:h-full md:overflow-hidden">
      {/* 1. KPI 分层：主卡 + 3 张辅卡 (紧凑行, shrink-0) */}
      <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 items-stretch shrink-0">
        {/* 主卡：本站售出 */}
        <Card className="col-span-1 sm:col-span-2 lg:col-span-2 h-auto lg:h-full gap-0 p-3 shadow-xs flex flex-col justify-between">
          <div className="flex items-center justify-between gap-2 text-muted-foreground leading-none">
            <span className="text-[12px] md:text-[13px] font-medium text-muted-foreground">
              本站售出
            </span>
            <DollarSign className="size-4 text-muted-foreground" />
          </div>
          <div className="mt-1.5 text-[22px] leading-[28px] font-semibold font-mono tracking-tight text-foreground tabular-nums whitespace-nowrap">
            {formatCurrency(kpiData.revenue)}
          </div>

          {/* 下方一行 3 个次级指标 */}
          <div className="pt-1.5 mt-1.5 border-t border-border/60 grid grid-cols-3 gap-2">
            <div className="min-w-0">
              <div className="text-[11px] leading-[14px] text-muted-foreground truncate">上游成本</div>
              <div className="flex items-center gap-1 flex-wrap mt-0.5">
                <span className="text-[14px] leading-[18px] font-semibold font-mono tabular-nums text-foreground whitespace-nowrap">
                  {formatCurrency(kpiData.upstreamCost)}
                </span>
                {kpiData.upstreamCost == null && (
                  <Badge
                    variant="outline"
                    className="text-[11px] leading-[14px] h-4 px-1 py-0 font-medium text-muted-foreground inline-flex items-center shrink-0"
                  >
                    缺快照
                  </Badge>
                )}
              </div>
            </div>

            <div className="min-w-0">
              <div className="text-[11px] leading-[14px] text-muted-foreground truncate">经营利润</div>
              <div className="flex items-center gap-1 flex-wrap mt-0.5">
                <span className="text-[14px] leading-[18px] font-semibold font-mono tabular-nums text-foreground whitespace-nowrap">
                  {formatCurrency(kpiData.profit)}
                </span>
                {kpiData.profit == null && (
                  <Badge
                    variant="outline"
                    className="text-[11px] leading-[14px] h-4 px-1 py-0 font-medium text-muted-foreground inline-flex items-center shrink-0"
                  >
                    缺快照
                  </Badge>
                )}
              </div>
            </div>

            <div className="min-w-0">
              <div
                className="text-[11px] leading-[14px] text-muted-foreground truncate cursor-help"
                title="按可核算售出计算，不含缺快照或外部账户"
              >
                毛利率
              </div>
              <div className="flex items-center gap-1 flex-wrap mt-0.5">
                <span
                  className="text-[14px] leading-[18px] font-semibold font-mono tabular-nums text-foreground cursor-help whitespace-nowrap"
                  title="按可核算售出计算，不含缺快照或外部账户"
                >
                  {formatPercent(kpiData.margin)}
                </span>
                {kpiData.margin == null && (
                  <Badge
                    variant="outline"
                    className="text-[11px] leading-[14px] h-4 px-1 py-0 font-medium text-muted-foreground inline-flex items-center shrink-0"
                  >
                    缺快照
                  </Badge>
                )}
              </div>
            </div>
          </div>
        </Card>

        {/* 辅卡 1: 请求数 */}
        <KpiCard
          compact
          className="col-span-1 h-auto lg:h-full"
          label="请求数"
          value={formatNumber(kpiData.requests)}
          icon={<Activity className="size-4 text-muted-foreground" />}
          footer={
            <Sparkline
              values={trafficChartData.map((point) => point.requests)}
              width={180}
              height={22}
              stroke="var(--chart-1)"
              className="w-full h-5"
            />
          }
        />

        {/* 辅卡 2: Token */}
        <KpiCard
          compact
          className="col-span-1 h-auto lg:h-full"
          label="Token 消耗"
          value={formatTokens(kpiData.tokens)}
          icon={<Cpu className="size-4 text-muted-foreground" />}
          footer={
            <Sparkline
              values={trafficChartData.map((point) => point.tokens)}
              width={180}
              height={22}
              stroke="var(--chart-2)"
              className="w-full h-5"
            />
          }
        />

        {/* 辅卡 3: 缓存率 */}
        <KpiCard
          compact
          className="col-span-1 sm:col-span-2 lg:col-span-1 h-auto lg:h-full"
          label="缓存率"
          value={formatPercent(kpiData.cacheRate)}
          title={kpiData.isCache7d ? "24 小时窗口暂无独立缓存统计，当前引用近 7 天整体缓存率" : undefined}
          icon={
            <span className="inline-flex items-center gap-1">
              {kpiData.isCache7d && (
                <Tooltip>
                  <TooltipTrigger render={<HelpCircle className="size-3.5 text-muted-foreground cursor-pointer" />} />
                  <TooltipContent>24 小时窗口暂无独立缓存统计，当前引用近 7 天整体缓存率</TooltipContent>
                </Tooltip>
              )}
              <Percent className="size-4 text-muted-foreground" />
            </span>
          }
          footer={
            <>
              <Sparkline
                values={trafficChartData.map((point) => point.cacheRate)}
                width={180}
                height={22}
                stroke="var(--chart-3)"
                className="w-full h-5"
              />
              {kpiData.isCache7d && (
                <span className="block text-[11px] leading-[14px] text-muted-foreground mt-0.5">
                  近7天缓存率
                </span>
              )}
            </>
          }
        />
      </section>

      {/* 2. 趋势双卡：桌面并排 1.6 : 1 自适应伸缩，占据全部剩余高度 */}
      <section className="overview-charts grid shrink-0 grid-cols-1 gap-3 md:flex-1 md:min-h-0 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] lg:grid-rows-1">
        {/* 左卡：售出结构 (1.6fr) */}
        <Card className="dashboard-panel col-span-1 shadow-xs overflow-hidden flex flex-col min-w-0 p-3 gap-1.5 min-h-[220px] md:min-h-0">
          <CardHeader className="p-0 shrink-0">
            <CardTitle className="text-[15px] leading-[20px] font-medium text-foreground">
              售出结构
            </CardTitle>
          </CardHeader>

          <CardContent className="p-0 flex-1 min-h-[180px] md:min-h-0 flex flex-col w-full">
            <div className="w-full min-w-0 h-[190px] md:h-auto flex-1 min-h-[140px] md:min-h-0 flex flex-col">
              <ComposedSvgChart
                data={trendChartData}
                labelKey="label"
                minHeight={140}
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
        <Card className="dashboard-panel col-span-1 shadow-xs overflow-hidden flex flex-col min-w-0 p-3 gap-1.5 min-h-[220px] md:min-h-0">
          <CardHeader className="p-0 shrink-0">
            <CardTitle className="text-[15px] leading-[20px] font-medium text-foreground">
              调用流量
            </CardTitle>
          </CardHeader>

          <CardContent className="p-0 flex-1 min-h-[180px] md:min-h-0 flex flex-col w-full">
            <div className="w-full min-w-0 h-[190px] md:h-auto flex-1 min-h-[140px] md:min-h-0 flex flex-col">
              <ComposedSvgChart
                data={trafficChartData}
                labelKey="label"
                minHeight={140}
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

      {/* 3. 单行合并摘要条：资金续航 + 核算覆盖/同步新鲜度 + 渠道占比 */}
      <section className="grid shrink-0 grid-cols-1 gap-3 lg:grid-cols-12 items-stretch">
        <FundingStrip
          capital={capital}
          accounts={accounts}
          summaryOnly
          onNavigateFreshness={onNavigateQuality}
          className="lg:col-span-6"
        />
        <Card className="min-w-0 gap-1.5 p-3 shadow-xs justify-between lg:col-span-3">
          <CardHeader className="flex flex-row items-center justify-between gap-2 p-0">
            <CardTitle className="text-[14px] leading-[20px] font-medium">核算覆盖</CardTitle>
            <button
              type="button"
              onClick={onNavigateQuality}
              disabled={!onNavigateQuality}
              aria-label={`数据新鲜度：${staleAccounts.length === 0 ? "全部已同步" : `${staleAccounts.length} 个未同步`}`}
              className={cn(
                "inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium whitespace-nowrap",
                staleAccounts.length === 0
                  ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                  : "bg-destructive/10 text-destructive",
                onNavigateQuality && "cursor-pointer transition-opacity hover:opacity-80"
              )}
            >
              <span>{staleAccounts.length === 0 ? "全部已同步" : `${staleAccounts.length} 个未同步`}</span>
              {onNavigateQuality ? <ChevronRight className="size-3" /> : null}
            </button>
          </CardHeader>
          <CardContent className="flex flex-wrap items-baseline gap-x-3.5 gap-y-0.5 p-0 text-[12px] text-muted-foreground">
            <span>已核算 <strong className="text-[16px] font-semibold font-mono tabular-nums text-foreground">{coveredAccounts ?? "—"}<span className="text-[12px] font-normal text-muted-foreground">/{ledgerAccounts?.length ?? "—"}</span></strong></span>
            <span>缺快照 <strong className="font-mono tabular-nums text-foreground">{missingAccounts ?? "—"}</strong></span>
            <span title={collectionErrors?.map((error) => error.reason).join("；")}>采集异常 <strong className={cn("font-mono tabular-nums", collectionErrors?.length ? "text-destructive" : "text-foreground")}>{quality ? collectionErrors?.length ?? 0 : "—"}</strong></span>
          </CardContent>
        </Card>
        <Card className="min-w-0 gap-1.5 p-3 shadow-xs justify-between lg:col-span-3">
          <CardHeader className="flex flex-row items-center justify-between p-0">
            <CardTitle className="text-[14px] leading-[20px] font-medium">渠道占比</CardTitle>
            <span className="text-[11px] text-muted-foreground">在售渠道</span>
          </CardHeader>
          <CardContent className="flex min-w-0 flex-col gap-1.5 p-0">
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
                <div className="flex min-w-0 items-center justify-between gap-2 text-[12px] leading-[16px]">
                  <span className="min-w-0 truncate text-muted-foreground">
                    {leadingChannel?.channel_name || (leadingChannel ? `渠道 #${leadingChannel.channel_id}` : "暂无售出")}
                  </span>
                  <span className="shrink-0 font-mono font-semibold tabular-nums text-foreground">
                    最高 {formatPercent(leadingShare)}
                  </span>
                </div>
              </>
            ) : (
              <span className="text-[12px] text-muted-foreground">暂无售出</span>
            )}
          </CardContent>
        </Card>
      </section>
    </div>
  )
}
