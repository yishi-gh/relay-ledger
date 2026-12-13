import * as React from "react"
import { ChartFrame, ChartTooltipOverlay } from "./chart-frame"
import { cn } from "@/lib/utils"

export type ChartDatum = object

function readField(row: object, key: string): unknown {
  return (row as Record<string, unknown>)[key]
}

export interface ChartSeries {
  key: string
  label: string
  type: "bar" | "line" | "area"
  axis?: "left" | "right"
  stack?: string
  color: string
  dashed?: boolean
  strokeWidth?: number
  fillOpacity?: number
}

export interface ChartAxis {
  width?: number
  domain?: [number, number]
  ticks?: number[]
  tickCount?: number
  color?: string
  formatter?: (value: number) => string
}

export interface ComposedSvgChartProps<T extends ChartDatum = ChartDatum> {
  data: T[]
  labelKey: keyof T & string
  series: ChartSeries[]
  leftAxis?: ChartAxis
  rightAxis?: ChartAxis
  minHeight?: number
  className?: string
  margin?: { top?: number; right?: number; bottom?: number; left?: number }
  renderTooltip?: (datum: T, index: number) => React.ReactNode
}

function niceStep(range: number, targetTicks: number): number {
  if (range <= 0 || !Number.isFinite(range)) return 1
  const rough = range / Math.max(1, targetTicks - 1)
  const pow = 10 ** Math.floor(Math.log10(rough))
  const norm = rough / pow
  const factor = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10
  return factor * pow
}

function resolveAxisScale(
  data: ChartDatum[],
  series: ChartSeries[],
  axis: ChartAxis | undefined,
  side: "left" | "right",
): { domain: [number, number]; ticks: number[] } {
  const axisSeries = series.filter((s) => (s.axis ?? "left") === side)
  if (axis?.domain && axis?.ticks) {
    return { domain: axis.domain, ticks: axis.ticks }
  }

  let min = 0
  let max = 0
  let hasData = false

  // 按 stack 累加柱状高度，其余单独取极值
  const stackIds = new Set(axisSeries.filter((s) => s.type === "bar" && s.stack).map((s) => s.stack!))
  for (const row of data) {
    for (const stackId of stackIds) {
      let posSum = 0
      let negSum = 0
      for (const s of axisSeries) {
        if (s.type !== "bar" || s.stack !== stackId) continue
        const v = readField(row, s.key)
        if (typeof v === "number" && Number.isFinite(v)) {
          hasData = true
          if (v >= 0) posSum += v
          else negSum += v
        }
      }
      if (posSum > max) max = posSum
      if (negSum < min) min = negSum
    }

    for (const s of axisSeries) {
      if (s.type === "bar" && s.stack) continue
      const v = readField(row, s.key)
      if (typeof v === "number" && Number.isFinite(v)) {
        hasData = true
        if (v > max) max = v
        if (v < min) min = v
      }
    }
  }

  if (axis?.domain) {
    const [dMin, dMax] = axis.domain
    const count = axis.tickCount ?? 5
    const step = (dMax - dMin) / Math.max(1, count - 1)
    const ticks = Array.from({ length: count }, (_, i) => dMin + i * step)
    return { domain: [dMin, dMax], ticks }
  }

  if (!hasData || (min === 0 && max === 0)) {
    return { domain: [0, 1], ticks: [0, 0.5, 1] }
  }

  const targetCount = axis?.tickCount ?? 5
  const rawMin = Math.min(0, min)
  const rawMax = Math.max(0, max)
  const step = niceStep(rawMax - rawMin, targetCount)
  const dMin = rawMin < 0 ? Math.floor(rawMin / step) * step : 0
  const dMax = rawMax > 0 ? Math.ceil(rawMax / step) * step : step
  const ticks: number[] = []
  for (let t = dMin; t <= dMax + step * 0.001; t += step) {
    ticks.push(Math.abs(t) < step * 1e-6 ? 0 : Number(t.toPrecision(12)))
  }
  return { domain: [dMin, dMax], ticks }
}

function valueToY(value: number, domain: [number, number], plotTop: number, plotHeight: number): number {
  const [min, max] = domain
  const span = max - min || 1
  const ratio = (value - min) / span
  return plotTop + plotHeight * (1 - ratio)
}

function buildLineSegments(points: Array<{ x: number; y: number } | null>): string[] {
  const paths: string[] = []
  let current: Array<{ x: number; y: number }> = []
  for (const pt of points) {
    if (pt) {
      current.push(pt)
    } else if (current.length > 0) {
      paths.push(current.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" "))
      current = []
    }
  }
  if (current.length > 0) {
    paths.push(current.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" "))
  }
  return paths
}

function buildAreaPaths(points: Array<{ x: number; y: number } | null>, baselineY: number): string[] {
  const paths: string[] = []
  let current: Array<{ x: number; y: number }> = []
  const flush = () => {
    if (current.length === 0) return
    if (current.length === 1) {
      current = []
      return
    }
    const line = current.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")
    const lastX = current[current.length - 1].x.toFixed(1)
    const firstX = current[0].x.toFixed(1)
    const base = baselineY.toFixed(1)
    paths.push(`${line} L${lastX},${base} L${firstX},${base} Z`)
    current = []
  }
  for (const pt of points) {
    if (pt) current.push(pt)
    else flush()
  }
  flush()
  return paths
}

/** 轻量原生 SVG 双轴组合图，无第三方图表运行时开销。 */
export function ComposedSvgChart<T extends ChartDatum>({
  data,
  labelKey,
  series,
  leftAxis,
  rightAxis,
  minHeight = 160,
  className,
  margin,
  renderTooltip,
}: ComposedSvgChartProps<T>) {
  const [hovered, setHovered] = React.useState<{ idx: number; pointerY: number } | null>(null)
  const gradientPrefix = React.useId().replace(/[^a-zA-Z0-9_-]/g, "")

  const leftScale = React.useMemo(
    () => resolveAxisScale(data, series, leftAxis, "left"),
    [data, series, leftAxis],
  )
  const rightScale = React.useMemo(
    () => (rightAxis ? resolveAxisScale(data, series, rightAxis, "right") : null),
    [data, series, rightAxis],
  )

  const leftWidth = leftAxis?.width ?? 44
  const rightWidth = rightAxis ? (rightAxis.width ?? 36) : 0
  const padTop = margin?.top ?? 10
  const padRight = (margin?.right ?? 8) + rightWidth
  const padBottom = (margin?.bottom ?? 0) + 22
  const padLeft = (margin?.left ?? 2) + leftWidth

  const leftFmt = leftAxis?.formatter ?? ((v: number) => String(v))
  const rightFmt = rightAxis?.formatter ?? ((v: number) => String(v))

  const barGroups = React.useMemo(() => {
    const groups: { id: string; items: ChartSeries[] }[] = []
    const byId = new Map<string, ChartSeries[]>()
    series.forEach((s, idx) => {
      if (s.type !== "bar") return
      const gid = s.stack ?? `__single_${idx}`
      let list = byId.get(gid)
      if (!list) {
        list = []
        byId.set(gid, list)
        groups.push({ id: gid, items: list })
      }
      list.push(s)
    })
    return groups
  }, [series])

  const lineOrAreaSeries = React.useMemo(
    () => series.filter((s) => s.type === "line" || s.type === "area"),
    [series],
  )

  return (
    <ChartFrame minHeight={minHeight} className={className}>
      {({ width, height }) => {
        const plotW = Math.max(10, width - padLeft - padRight)
        const plotH = Math.max(20, height - padTop - padBottom)
        const n = data.length
        const slotW = n > 0 ? plotW / n : plotW
        const centerX = (idx: number) => padLeft + (idx + 0.5) * slotW

        const scaleOf = (s: ChartSeries) =>
          (s.axis ?? "left") === "right" && rightScale ? rightScale : leftScale

        const zeroYLeft = Math.max(
          padTop,
          Math.min(padTop + plotH, valueToY(0, leftScale.domain, padTop, plotH)),
        )

        const xTickStep = n <= 1 ? 1 : Math.max(1, Math.ceil(n / Math.max(2, Math.floor(plotW / 54))))

        const handlePointerMove = (event: React.MouseEvent<SVGSVGElement>) => {
          if (n === 0) return
          const rect = event.currentTarget.getBoundingClientRect()
          const relX = event.clientX - rect.left - padLeft
          const relY = event.clientY - rect.top
          if (relX < -4 || relX > plotW + 4) {
            setHovered(null)
            return
          }
          const idx = Math.max(0, Math.min(n - 1, Math.floor(relX / slotW)))
          setHovered((prev) => (prev?.idx === idx && Math.abs(prev.pointerY - relY) < 6 ? prev : { idx, pointerY: relY }))
        }

        const activeDatum = hovered !== null && data[hovered.idx] ? data[hovered.idx] : null
        const activeX = hovered !== null ? centerX(hovered.idx) : 0

        const barGroupCount = Math.max(1, barGroups.length)
        const barAreaW = Math.min(44, Math.max(2, slotW * 0.68))
        const singleBarW = Math.max(1.5, (barAreaW - (barGroupCount - 1) * 2) / barGroupCount)

        return (
          <div className="relative h-full w-full">
            <svg
              width={width}
              height={height}
              viewBox={`0 0 ${width} ${height}`}
              className="block overflow-visible"
              onMouseMove={handlePointerMove}
              onMouseLeave={() => setHovered(null)}
            >
              <defs>
                {lineOrAreaSeries
                  .filter((s) => s.type === "area")
                  .map((s) => (
                    <linearGradient
                      key={s.key}
                      id={`${gradientPrefix}-grad-${s.key.replace(/[^a-zA-Z0-9_-]/g, "")}`}
                      x1="0"
                      y1="0"
                      x2="0"
                      y2="1"
                    >
                      <stop offset="0%" stopColor={s.color} stopOpacity={s.fillOpacity ?? 0.28} />
                      <stop offset="100%" stopColor={s.color} stopOpacity={0.02} />
                    </linearGradient>
                  ))}
              </defs>

              {/* 水平虚线网格与左轴刻度 */}
              {leftScale.ticks.map((tick) => {
                const ty = valueToY(tick, leftScale.domain, padTop, plotH)
                return (
                  <g key={`l-${tick}`}>
                    <line
                      x1={padLeft}
                      x2={padLeft + plotW}
                      y1={ty}
                      y2={ty}
                      stroke="var(--border)"
                      strokeOpacity={tick === 0 ? 0.85 : 0.55}
                      strokeDasharray={tick === 0 ? undefined : "3 3"}
                    />
                    <text
                      x={padLeft - 6}
                      y={ty}
                      dy="0.32em"
                      textAnchor="end"
                      fill={leftAxis?.color ?? "var(--muted-foreground)"}
                      fontSize={11}
                      className="font-mono tabular-nums"
                    >
                      {leftFmt(tick)}
                    </text>
                  </g>
                )
              })}

              {/* 右轴刻度 */}
              {rightScale
                ? rightScale.ticks.map((tick) => {
                    const ty = valueToY(tick, rightScale.domain, padTop, plotH)
                    return (
                      <text
                        key={`r-${tick}`}
                        x={padLeft + plotW + 6}
                        y={ty}
                        dy="0.32em"
                        textAnchor="start"
                        fill={rightAxis?.color ?? "var(--muted-foreground)"}
                        fontSize={11}
                        className="font-mono tabular-nums"
                      >
                        {rightFmt(tick)}
                      </text>
                    )
                  })
                : null}

              {/* X 轴基线与标签 */}
              <line
                x1={padLeft}
                x2={padLeft + plotW}
                y1={padTop + plotH}
                y2={padTop + plotH}
                stroke="var(--border)"
              />
              {data.map((row, idx) => {
                const showLabel = idx % xTickStep === 0 || (idx === n - 1 && n > 1 && idx % xTickStep >= Math.ceil(xTickStep / 2))
                if (!showLabel) return null
                return (
                  <text
                    key={`x-${idx}`}
                    x={centerX(idx)}
                    y={padTop + plotH + 14}
                    textAnchor="middle"
                    fill="var(--muted-foreground)"
                    fontSize={11}
                    className="font-mono tabular-nums"
                  >
                    {String(readField(row, labelKey) ?? "")}
                  </text>
                )
              })}

              {/* 悬停列背景与准星 */}
              {hovered !== null ? (
                <>
                  <rect
                    x={padLeft + hovered.idx * slotW}
                    y={padTop}
                    width={slotW}
                    height={plotH}
                    fill="var(--muted)"
                    fillOpacity={0.35}
                  />
                  <line
                    x1={activeX}
                    x2={activeX}
                    y1={padTop}
                    y2={padTop + plotH}
                    stroke="var(--muted-foreground)"
                    strokeOpacity={0.45}
                    strokeDasharray="2 2"
                  />
                </>
              ) : null}

              {/* 堆叠 / 分组柱形 */}
              {data.map((row, idx) => {
                const groupStart = centerX(idx) - barAreaW / 2
                return barGroups.map((group, gIdx) => {
                  const gx = groupStart + gIdx * (singleBarW + 2)
                  const scale = scaleOf(group.items[0])
                  const zeroY = Math.max(
                    padTop,
                    Math.min(padTop + plotH, valueToY(0, scale.domain, padTop, plotH)),
                  )
                  let posAcc = 0
                  let negAcc = 0
                  return group.items.map((s) => {
                    const raw = readField(row, s.key)
                    if (typeof raw !== "number" || !Number.isFinite(raw) || raw === 0) return null
                    const startVal = raw >= 0 ? posAcc : negAcc
                    const endVal = startVal + raw
                    if (raw >= 0) posAcc = endVal
                    else negAcc = endVal
                    const y1 = valueToY(startVal, scale.domain, padTop, plotH)
                    const y2 = valueToY(endVal, scale.domain, padTop, plotH)
                    const top = Math.min(y1, y2)
                    const h = Math.max(1, Math.abs(y2 - y1))
                    const isActive = hovered?.idx === idx
                    const clampedTop = Math.min(top, zeroY)
                    const showDivider = group.items.length > 1 && singleBarW >= 6 && h >= 3
                    return (
                      <rect
                        key={`${s.key}-${idx}`}
                        x={gx}
                        y={raw >= 0 ? top : clampedTop}
                        width={singleBarW}
                        height={h}
                        rx={group.items.length === 1 ? 2 : 0.5}
                        fill={s.color}
                        fillOpacity={hovered === null || isActive ? 0.92 : 0.72}
                        stroke={showDivider ? "var(--card)" : undefined}
                        strokeWidth={showDivider ? 0.5 : undefined}
                      />
                    )
                  })
                })
              })}

              {/* 面积填充 */}
              {lineOrAreaSeries
                .filter((s) => s.type === "area")
                .map((s) => {
                  const scale = scaleOf(s)
                  const pts = data.map((row, idx) => {
                    const raw = readField(row, s.key)
                    if (typeof raw !== "number" || !Number.isFinite(raw)) return null
                    return { x: centerX(idx), y: valueToY(raw, scale.domain, padTop, plotH) }
                  })
                  const gradId = `${gradientPrefix}-grad-${s.key.replace(/[^a-zA-Z0-9_-]/g, "")}`
                  return buildAreaPaths(pts, zeroYLeft).map((d, pIdx) => (
                    <path key={`area-${s.key}-${pIdx}`} d={d} fill={`url(#${gradId})`} />
                  ))
                })}

              {/* 折线与悬停高亮点 */}
              {lineOrAreaSeries.map((s) => {
                const scale = scaleOf(s)
                const pts = data.map((row, idx) => {
                  const raw = readField(row, s.key)
                  if (typeof raw !== "number" || !Number.isFinite(raw)) return null
                  return { x: centerX(idx), y: valueToY(raw, scale.domain, padTop, plotH) }
                })
                const segs = buildLineSegments(pts)
                const activePt = hovered !== null ? pts[hovered.idx] : null
                const showAllDots = data.length <= 48
                return (
                  <g key={`line-${s.key}`}>
                    {segs.map((d, pIdx) => (
                      <path
                        key={pIdx}
                        d={d}
                        fill="none"
                        stroke={s.color}
                        strokeWidth={s.strokeWidth ?? 2}
                        strokeDasharray={s.dashed ? "4 4" : undefined}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    ))}
                    {pts.map((pt, idx) => {
                      if (!pt || hovered?.idx === idx) return null
                      const isolated = !pts[idx - 1] && !pts[idx + 1]
                      if (!showAllDots && !isolated) return null
                      return (
                        <circle
                          key={`dot-${idx}`}
                          cx={pt.x}
                          cy={pt.y}
                          r={2.2}
                          fill={s.color}
                          stroke="var(--card)"
                          strokeWidth={1}
                        />
                      )
                    })}
                    {activePt ? (
                      <circle
                        cx={activePt.x}
                        cy={activePt.y}
                        r={3.5}
                        fill={s.color}
                        stroke="var(--card)"
                        strokeWidth={1.5}
                      />
                    ) : null}
                  </g>
                )
              })}
            </svg>

            {hovered !== null && activeDatum && renderTooltip ? (
              <ChartTooltipOverlay
                x={activeX}
                y={hovered.pointerY}
                containerWidth={width}
                containerHeight={height}
              >
                <div className={cn("min-w-[168px]")}>{renderTooltip(activeDatum, hovered.idx)}</div>
              </ChartTooltipOverlay>
            ) : null}
          </div>
        )
      }}
    </ChartFrame>
  )
}
