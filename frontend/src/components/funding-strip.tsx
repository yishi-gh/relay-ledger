import { Card, CardContent } from "@/components/ui/card"
import { cn } from "@/lib/utils"
import { formatCurrency } from "@/lib/formatters"
import { FreshnessCard } from "@/components/freshness-card"
import { getServerSettings } from "@/lib/settings"
import type { CapitalPayload } from "@/lib/api"

interface UpstreamLike {
  name?: string
  last_sync?: number | null
}

interface FundingStripProps {
  capital?: CapitalPayload | null
  accounts?: UpstreamLike[]
  now?: number
  className?: string
  compactFreshness?: boolean
  summaryOnly?: boolean
  onNavigateFreshness?: () => void
}

function Metric({
  label,
  value,
  hint,
  hintTitle,
  tone,
  secondaryValue,
  secondaryTitle,
  compact = false,
}: {
  label: string
  value: string
  hint?: string
  hintTitle?: string
  tone?: "warn" | "bad"
  secondaryValue?: string
  secondaryTitle?: string
  compact?: boolean
}) {
  return (
    <div className={cn("flex flex-col min-w-0", compact ? "gap-0.5" : "gap-1")}>
      <span className="text-[12px] leading-[16px] text-muted-foreground truncate">
        {label}
      </span>
      <div className="flex min-w-0 items-baseline gap-1.5">
        <span
          className={cn(
            "shrink-0 font-semibold font-mono tabular-nums whitespace-nowrap",
            compact ? "text-[17px] leading-[22px]" : "text-[20px] leading-[24px]",
            tone === "bad"
              ? "text-destructive"
              : tone === "warn"
                ? "text-[var(--chart-3)]"
                : "text-foreground"
          )}
        >
          {value}
        </span>
        {secondaryValue ? (
          <span
            className={cn(
              "min-w-0 truncate font-medium text-foreground/80",
              compact ? "text-[12px] leading-[16px]" : "text-[14px] leading-[20px]"
            )}
            title={secondaryTitle ?? secondaryValue}
          >
            {secondaryValue}
          </span>
        ) : null}
      </div>
      {hint ? (
        <span
          className="text-[11px] leading-[14px] text-muted-foreground truncate"
          title={hintTitle ?? hint}
        >
          {hint}
        </span>
      ) : null}
    </div>
  )
}

export function FundingStrip({
  capital,
  accounts = [],
  now,
  className,
  compactFreshness = false,
  summaryOnly = false,
  onNavigateFreshness,
}: FundingStripProps) {
  const total = capital?.total
  // 续航看最短：哪个上游账户最先耗尽，就报它——平均值会掩盖单点风险。
  // 防御性过滤：channels_live === 0 的账户不参与最短续航计算。
  const shortest = (capital?.accounts ?? []).reduce<{
    name: string
    group: string | null
    days: number
  } | null>((acc, a) => {
    if (a.channels_live === 0) return acc
    if (a.runway_days == null || !Number.isFinite(a.runway_days)) return acc
    if (acc && a.runway_days >= acc.days) return acc
    return { name: a.name, group: a.top_group ?? null, days: a.runway_days }
  }, null)
  const runway = shortest?.days ?? null
  const runwayThresholds = getServerSettings().monitoring.runway
  const runwayTone =
    runway != null && runway < runwayThresholds.dangerDays
      ? "bad"
      : runway != null && runway < runwayThresholds.warnDays
      ? "warn"
      : undefined

  const metricsCard = (
    <Card className={cn("gap-0 py-0 shadow-xs flex flex-col justify-center", summaryOnly && className)}>
      <CardContent
        className={cn(
          "grid grid-cols-2 items-start",
          summaryOnly ? "p-3 gap-2.5 sm:grid-cols-4" : "p-3.5 gap-3 xl:grid-cols-4"
        )}
      >
        <Metric
          label="上游总余额"
          value={formatCurrency(total?.balance ?? null)}
          compact={summaryOnly}
        />
        <Metric
          label="7 日日均成本"
          value={formatCurrency(total?.daily_avg_7d ?? null)}
          compact={summaryOnly}
        />
        <Metric
          label="最早预计耗尽"
          value={runway == null ? "—" : `${runway.toFixed(1)} 天`}
          hint={runway == null ? "缺余额或成本" : undefined}
          secondaryValue={shortest?.name}
          secondaryTitle={shortest ? `${shortest.name}：最先耗尽，余额 ÷ 日均成本` : undefined}
          tone={runwayTone}
          compact={summaryOnly}
        />
        <Metric
          label="区间充值"
          value={formatCurrency(total?.credits_range ?? null)}
          compact={summaryOnly}
        />
      </CardContent>
    </Card>
  )

  if (summaryOnly) {
    return metricsCard
  }

  return (
    <section className={cn("grid grid-cols-1 xl:grid-cols-[2fr_1fr] gap-4 shrink-0", className)}>
      {metricsCard}

      <FreshnessCard
        accounts={accounts}
        now={now}
        compact={compactFreshness}
        onSelect={onNavigateFreshness}
      />
    </section>
  )
}
