import * as React from "react"
import { cn } from "@/lib/utils"

export interface ChartSize {
  width: number
  height: number
}

interface ChartFrameProps {
  className?: string
  minHeight?: number
  children: (size: ChartSize) => React.ReactNode
}

/** 用单个 ResizeObserver 驱动 SVG 视口尺寸，容器尚未完成首轮布局时不渲染空坐标系。 */
export function ChartFrame({ className, minHeight = 160, children }: ChartFrameProps) {
  const containerRef = React.useRef<HTMLDivElement | null>(null)
  const [size, setSize] = React.useState<ChartSize>({ width: 0, height: 0 })

  React.useLayoutEffect(() => {
    const el = containerRef.current
    if (!el) return
    const update = () => {
      const w = Math.floor(el.clientWidth)
      const h = Math.floor(el.clientHeight)
      if (w > 0 && h > 0) {
        setSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }))
      }
    }
    update()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  return (
    <div
      ref={containerRef}
      className={cn("relative w-full min-w-0 min-h-0 flex-1 select-none", className)}
      style={minHeight > 0 ? { minHeight } : undefined}
    >
      {size.width > 0 && size.height > 0 ? children(size) : null}
    </div>
  )
}

export interface ChartTooltipProps {
  x: number
  y: number
  containerWidth: number
  containerHeight?: number
  children: React.ReactNode
}

/** 边界夹紧的单浮层图表 Tooltip，悬停在画布左半边时向右侧弹出、右半边向左侧弹出。 */
export function ChartTooltipOverlay({
  x,
  y,
  containerWidth,
  containerHeight = 240,
  children,
}: ChartTooltipProps) {
  const placeLeft = x > containerWidth * 0.56
  const topPx = Math.max(8, Math.min(y + 10, Math.max(12, containerHeight - 132)))
  const leftStyle: React.CSSProperties = placeLeft
    ? { right: Math.max(8, containerWidth - x + 12), top: topPx }
    : { left: Math.max(8, x + 12), top: topPx }

  return (
    <div
      role="status"
      aria-live="off"
      className="pointer-events-none absolute z-30 min-w-[168px] max-w-[260px] rounded-lg border border-border/80 bg-popover/95 px-2.5 py-2 text-[12px] text-popover-foreground shadow-lg backdrop-blur-sm"
      style={leftStyle}
    >
      {children}
    </div>
  )
}
