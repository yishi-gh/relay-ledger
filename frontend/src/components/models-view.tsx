import * as React from "react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { Cpu, DollarSign, Activity, Coins, Inbox } from "lucide-react"
import {
  formatCurrency,
  formatNumber,
  formatPercent,
} from "@/lib/formatters"
import { formatTokenCn, numericToneClass } from "@/components/table-utils"
import {
  type SortState,
  type AccessorMap,
  nextSort,
  sortRows,
  getSortHeaderAttrs,
} from "@/lib/table-sort"
import { ColPicker, type ColumnItem } from "@/components/col-picker"
import { KpiCard } from "@/components/kpi-card"
import { ViewState } from "@/components/view-state"
import {
  fetchModels,
  type ModelItem,
  type ModelsPayload,
  type DateRange,
  type RangeType,
} from "@/lib/api"
import { cn } from "@/lib/utils"

const STORAGE_KEY = "relay-ledger-preview-cols-models"

const ALL_COLUMNS: ColumnItem[] = [
  { key: "model", label: "模型", locked: true },
  { key: "revenue", label: "售出 ($)" },
  { key: "share", label: "占比" },
  { key: "requests", label: "请求数" },
  { key: "tokens", label: "Token" },
  { key: "per_1e8", label: "亿Token 均价 ($)" },
  { key: "upstream", label: "上游账户" },
]

function getInitialVisibleKeys(): string[] {
  if (typeof window === "undefined") {
    return ALL_COLUMNS.map((c) => c.key)
  }
  try {
    const saved = localStorage.getItem(STORAGE_KEY)
    if (saved) {
      const parsed = JSON.parse(saved)
      if (Array.isArray(parsed) && parsed.length > 0) {
        const valid = parsed.filter((k) => ALL_COLUMNS.some((c) => c.key === k))
        if (!valid.includes("model")) {
          valid.unshift("model")
        }
        return valid
      }
    }
  } catch {
    // fallback
  }
  return ALL_COLUMNS.map((c) => c.key)
}

const COL_PIXELS: Record<string, number> = {
  model: 260,
  revenue: 120,
  share: 88,
  requests: 112,
  tokens: 124,
  per_1e8: 152,
  upstream: 148,
}

const MODEL_ACCESSORS: AccessorMap<ModelItem> = {
  model: (r) => r.model || "",
  revenue: (r) => r.revenue ?? null,
  share: (r) => r.share ?? null,
  requests: (r) => r.requests ?? null,
  tokens: (r) => r.tokens ?? null,
  per_1e8: (r) => r.per_1e8 ?? null,
  upstream: (r) => (r.upstream_accounts || []).join(", "),
}

interface ModelsViewProps {
  timeRange: RangeType
  dateRange: DateRange | null
  previewMode?: boolean
  modelsData?: ModelsPayload | null
  loading?: boolean
  error?: string | null
  onRetry?: () => void
}

export function ModelsView({
  timeRange,
  dateRange,
  previewMode = false,
  modelsData,
  loading: externalLoading = false,
  error: externalError = null,
  onRetry,
}: ModelsViewProps) {
  const [localData, setLocalData] = React.useState<ModelsPayload | null>(null)
  const [localNotReady, setLocalNotReady] = React.useState(false)
  const [localFetchError, setLocalFetchError] = React.useState<string | null>(null)
  const [visibleKeys, setVisibleKeys] = React.useState<string[]>(getInitialVisibleKeys)
  const [sortState, setSortState] = React.useState<SortState | null>(null)

  // 窗口改变时重置排序口径
  const [prevTimeRange, setPrevTimeRange] = React.useState(timeRange)
  if (prevTimeRange !== timeRange) {
    setPrevTimeRange(timeRange)
    setSortState(null)
  }

  // 数据请求（外部 /api/view 已提供时跳过自拉请求）
  React.useEffect(() => {
    if (modelsData !== undefined || !dateRange) return
    const controller = new AbortController()

    void fetchModels(dateRange, { signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return
        setLocalData(res)
        setLocalNotReady(false)
        setLocalFetchError(null)
      })
      .catch((error) => {
        if (controller.signal.aborted) return
        setLocalNotReady(true)
        setLocalData(null)
        setLocalFetchError(error instanceof Error ? error.message : String(error))
      })

    return () => {
      controller.abort()
    }
  }, [dateRange, previewMode, modelsData])

  const data = modelsData !== undefined ? modelsData : localData
  const isLoading = modelsData !== undefined
    ? Boolean(externalLoading && !data)
    : (!localNotReady && !localData && Boolean(dateRange))
  const notReady = modelsData !== undefined ? Boolean(externalError && !data) : localNotReady
  const fetchError = modelsData !== undefined ? externalError : localFetchError

  const handleSort = React.useCallback((key: string) => {
    setSortState((prev) => nextSort(prev, key))
  }, [])

  const toggleColumn = React.useCallback((key: string) => {
    if (key === "model") return // 第一列锁定
    setVisibleKeys((prev) => {
      const next = prev.includes(key)
        ? prev.filter((k) => k !== key)
        : [...prev, key]
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
      } catch {
        // ignore
      }
      return next
    })
  }, [])

  const rows = React.useMemo(() => data?.models ?? [], [data])

  const sortedRows = React.useMemo(() => {
    return sortRows(rows, sortState, MODEL_ACCESSORS)
  }, [rows, sortState])

  const totals = React.useMemo(() => {
    const totalRev = data?.total_revenue ?? rows.reduce((sum, r) => sum + (r.revenue ?? 0), 0)
    const totalTok = rows.reduce((sum, r) => sum + (r.tokens ?? 0), 0)
    const avgPer1e8 =
      totalTok > 0 ? (totalRev / (totalTok / 1e8)) : null
    return {
      modelCount: rows.length,
      revenue: totalRev,
      tokens: totalTok,
      avgPer1e8,
    }
  }, [data, rows])

  const visibleCols = ALL_COLUMNS.filter((c) => visibleKeys.includes(c.key))
  const tableMinWidth = visibleCols.reduce((sum, column) => sum + COL_PIXELS[column.key], 0)

  return (
    <div className="dashboard-view flex-1 min-h-0 min-w-0 flex flex-col gap-4 md:overflow-hidden">
      {/* 1. 顶部 4 张 KPI 卡片 */}
      <section className="grid grid-cols-2 md:grid-cols-4 gap-3.5 shrink-0">
        <KpiCard
          label="模型数"
          value={data ? totals.modelCount : "—"}
          unit="个"
          icon={<Cpu className="size-4 text-emerald-600 dark:text-emerald-400" />}
        />
        <KpiCard
          label="售出合计"
          value={formatCurrency(data ? totals.revenue : null)}
          icon={<DollarSign className="size-4" />}
        />
        <KpiCard
          label="Token 合计"
          value={formatTokenCn(data ? totals.tokens : null)}
          title={data ? totals.tokens.toLocaleString("zh-CN") : undefined}
          icon={<Activity className="size-4 text-indigo-500" />}
        />
        <KpiCard
          label="每亿 Token 均价"
          value={formatCurrency(totals.avgPer1e8)}
          icon={<Coins className="size-4 text-amber-500" />}
        />
      </section>

      {/* 2. 下方整幅表 */}
      <Card
        data-slot="detail-card"
        className="dashboard-panel shadow-xs overflow-hidden flex flex-col min-w-0 p-4 md:flex-1 md:min-h-0"
      >
        <CardHeader className="p-0 pb-2.5 flex flex-row items-center justify-between space-y-0 shrink-0">
          <div className="flex items-center gap-2">
            <CardTitle className="text-[16px] leading-[24px] font-medium text-foreground">
              模型明细
            </CardTitle>
            <Badge variant="secondary" className="text-[12px] leading-[16px] h-5 px-1.5 font-medium tabular-nums">
              {sortedRows.length} 个模型
            </Badge>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <ColPicker
              columns={ALL_COLUMNS}
              visibleKeys={visibleKeys}
              onToggleColumn={toggleColumn}
            />
          </div>
        </CardHeader>

        <CardContent className="p-0 flex flex-col md:flex-1 md:min-h-0">
          {isLoading ? (
            <ViewState mode="loading" title="正在加载模型明细…" />
          ) : notReady ? (
            <ViewState
              mode="error"
              title="模型数据暂不可用"
              description={fetchError}
              onRetry={onRetry}
            />
          ) : (
            <div
              className="dashboard-table rounded-lg border border-border bg-card overflow-hidden md:flex-1 md:min-h-0"
            >
              <Table className="table-fixed text-sm [--name-column-width:144px] sm:[--name-column-width:260px]" style={{ minWidth: `calc(${tableMinWidth - COL_PIXELS.model}px + var(--name-column-width))` }}>
                <colgroup>
                  {visibleCols.map((col) => (
                    <col key={col.key} style={col.key === "model" ? undefined : { width: `${COL_PIXELS[col.key]}px` }} />
                  ))}
                </colgroup>
                <TableHeader className="bg-muted/50 sticky top-0 z-20 backdrop-blur-xs">
                  <TableRow className="hover:bg-transparent border-b border-border">
                    {visibleCols.map((col) => {
                      const isLocked = col.key === "model"
                      const isNum = [
                        "revenue",
                        "share",
                        "requests",
                        "tokens",
                        "per_1e8",
                      ].includes(col.key)
                      const sortAttrs = getSortHeaderAttrs(sortState, col.key)

                      return (
                        <TableHead
                          key={col.key}
                          aria-sort={sortAttrs.ariaSort}
                          onClick={() => handleSort(col.key)}
                          className={cn(
                            "h-9 px-3 text-[12px] leading-[16px] font-medium text-muted-foreground whitespace-nowrap select-none cursor-pointer transition-colors group/th hover:bg-muted/80",
                            isNum ? "text-right" : "text-left",
                            isLocked && "sticky left-0 bg-muted z-30 border-r border-border",
                            sortAttrs.isActive && "text-foreground font-semibold"
                          )}
                          title={
                            col.key === "per_1e8"
                              ? "该模型每 1 亿 Token 售出额"
                              : undefined
                          }
                        >
                          <div
                            className={cn(
                              "relative inline-flex items-center"
                            )}
                          >
                            <span>{col.label}</span>
                            <span
                              className={cn(
                                "absolute text-[12px] leading-[16px] tabular-nums transition-opacity",
                                isNum ? "right-[calc(100%+4px)]" : "left-[calc(100%+4px)]",
                                sortAttrs.isActive
                                  ? "text-primary font-semibold opacity-100"
                                  : "text-muted-foreground/40 opacity-0 group-hover/th:opacity-100"
                              )}
                            >
                              {sortAttrs.symbol}
                            </span>
                          </div>
                        </TableHead>
                      )
                    })}
                  </TableRow>
                </TableHeader>

                <TableBody>
                  {sortedRows.length === 0 ? (
                    <TableRow>
                      <TableCell
                        colSpan={visibleCols.length}
                        className="h-32 text-center text-muted-foreground"
                      >
                        <div className="flex flex-col items-center justify-center gap-1.5 py-6">
                          <Inbox className="size-8 text-muted-foreground/40" />
                          <span className="text-[14px] leading-[20px] font-medium">
                            所选时间窗口内暂无模型记录
                          </span>
                        </div>
                      </TableCell>
                    </TableRow>
                  ) : (
                    sortedRows.map((row) => (
                      <TableRow
                        key={`model-${row.model}`}
                        className="h-[40px] hover:bg-muted/40 transition-colors border-b border-border/60"
                      >
                        {visibleCols.map((col) => {
                          switch (col.key) {
                            case "model":
                              return (
                                <TableCell
                                  key={col.key}
                                  className="sticky left-0 bg-card z-10 border-r border-border/50 px-3 py-1 whitespace-nowrap"
                                >
                                  <span
                                    className="font-medium text-foreground text-[14px] leading-[20px] truncate block"
                                    title={row.model}
                                  >
                                    {row.model}
                                  </span>
                                </TableCell>
                              )

                            case "revenue":
                              return (
                                <TableCell
                                  key={col.key}
                                  className={cn(
                                    "text-right font-mono tabular-nums text-[14px] leading-[20px] px-3 py-1 whitespace-nowrap",
                                    numericToneClass(row.revenue, "font-semibold text-foreground")
                                  )}
                                >
                                  {formatCurrency(row.revenue)}
                                </TableCell>
                              )

                            case "share":
                              return (
                                <TableCell
                                  key={col.key}
                                  className={cn(
                                    "text-right font-mono tabular-nums text-[14px] leading-[20px] px-3 py-1 whitespace-nowrap",
                                    numericToneClass(row.share, "text-muted-foreground")
                                  )}
                                >
                                  {formatPercent(row.share)}
                                </TableCell>
                              )

                            case "requests":
                              return (
                                <TableCell
                                  key={col.key}
                                  className={cn(
                                    "text-right font-mono tabular-nums text-[14px] leading-[20px] px-3 py-1 whitespace-nowrap",
                                    numericToneClass(row.requests, "text-foreground")
                                  )}
                                >
                                  {formatNumber(row.requests)}
                                </TableCell>
                              )

                            case "tokens":
                              return (
                                <TableCell
                                  key={col.key}
                                  className={cn(
                                    "text-right font-mono tabular-nums text-[14px] leading-[20px] px-3 py-1 whitespace-nowrap",
                                    numericToneClass(row.tokens, "text-foreground")
                                  )}
                                  title={row.tokens == null ? "—" : formatNumber(row.tokens)}
                                >
                                  {formatTokenCn(row.tokens)}
                                </TableCell>
                              )

                            case "per_1e8":
                              return (
                                <TableCell
                                  key={col.key}
                                  className={cn(
                                    "text-right font-mono tabular-nums text-[14px] leading-[20px] px-3 py-1 whitespace-nowrap",
                                    numericToneClass(row.per_1e8, "text-foreground")
                                  )}
                                >
                                  {formatCurrency(row.per_1e8)}
                                </TableCell>
                              )

                            case "upstream":
                              return (
                                <TableCell
                                  key={col.key}
                                  className="px-3 py-1 whitespace-nowrap"
                                >
                                  {row.upstream_accounts && row.upstream_accounts.length > 0 ? (
                                    <span className="block truncate text-[13px] text-foreground" title={row.upstream_accounts.join("、")}>
                                      {row.upstream_accounts.join("、")}
                                    </span>
                                  ) : (
                                    <span className="text-muted-foreground text-[14px] leading-[20px]">
                                      —
                                    </span>
                                  )}
                                </TableCell>
                              )

                            default:
                              return null
                          }
                        })}
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
