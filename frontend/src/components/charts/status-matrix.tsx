import * as React from "react"
import { cn } from "@/lib/utils"

export interface StatusMatrixCell {
  key: string | number
  color: string
  striped?: boolean
  bordered?: boolean
  ariaLabel?: string
}

export interface StatusMatrixProps {
  cells: StatusMatrixCell[]
  className?: string
  cellClassName?: string
  ariaLabel?: string
  renderTooltip?: (index: number) => React.ReactNode
}

/**
 * 单悬停状态、单浮层 Tooltip 的健康/状态条带矩阵。
 * 按需仅在悬停/聚焦时挂载一个浮层节点，彻底消除成千上万个常驻 Tooltip 实例的挂载与重排开销。
 */
export function StatusMatrix({
  cells,
  className,
  cellClassName,
  ariaLabel,
  renderTooltip,
}: StatusMatrixProps) {
  const stripRef = React.useRef<HTMLDivElement | null>(null)
  const [activeIndex, setActiveIndex] = React.useState<number | null>(null)
  const [tipPos, setTipPos] = React.useState<{ x: number; y: number; placeBelow: boolean } | null>(null)

  const updateFromClientX = (clientX: number) => {
    const el = stripRef.current
    if (!el || cells.length === 0) return
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0) return
    const ratio = Math.min(0.999999, Math.max(0, (clientX - rect.left) / rect.width))
    const idx = Math.floor(ratio * cells.length)
    const cellCenterX = rect.left + ((idx + 0.5) / cells.length) * rect.width
    const clampedX = Math.max(120, Math.min(window.innerWidth - 120, cellCenterX))
    const placeBelow = rect.top < 140
    setActiveIndex(idx)
    setTipPos({
      x: clampedX,
      y: placeBelow ? rect.bottom + 8 : rect.top - 8,
      placeBelow,
    })
  }

  const updateFromIndex = (idx: number) => {
    const el = stripRef.current
    if (!el || cells.length === 0) return
    const bounded = Math.max(0, Math.min(cells.length - 1, idx))
    const rect = el.getBoundingClientRect()
    const cellCenterX = rect.left + ((bounded + 0.5) / cells.length) * rect.width
    const clampedX = Math.max(120, Math.min(window.innerWidth - 120, cellCenterX))
    const placeBelow = rect.top < 140
    setActiveIndex(bounded)
    setTipPos({
      x: clampedX,
      y: placeBelow ? rect.bottom + 8 : rect.top - 8,
      placeBelow,
    })
  }

  const closeTip = () => {
    setActiveIndex(null)
    setTipPos(null)
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (cells.length === 0) return
    if (event.key === "ArrowRight") {
      event.preventDefault()
      updateFromIndex(activeIndex === null ? 0 : activeIndex + 1)
    } else if (event.key === "ArrowLeft") {
      event.preventDefault()
      updateFromIndex(activeIndex === null ? cells.length - 1 : activeIndex - 1)
    } else if (event.key === "Escape") {
      closeTip()
    }
  }

  const activeCell = activeIndex !== null ? cells[activeIndex] : null

  return (
    <>
      <div
        ref={stripRef}
        role="group"
        tabIndex={cells.length > 0 ? 0 : undefined}
        aria-label={ariaLabel}
        onMouseMove={(e) => updateFromClientX(e.clientX)}
        onMouseLeave={closeTip}
        onFocus={() => updateFromIndex(activeIndex ?? 0)}
        onBlur={closeTip}
        onKeyDown={handleKeyDown}
        className={cn(
          "relative flex w-full items-center gap-[2px] rounded-xs outline-none focus-visible:ring-1 focus-visible:ring-ring",
          className,
        )}
      >
        {cells.map((cell, idx) => (
          <span
            key={cell.key}
            aria-label={cell.ariaLabel}
            className={cn(
              "h-5.5 flex-1 min-w-[2px] rounded-[1px] transition-opacity",
              cell.striped && "health-pattern-unknown",
              cell.bordered && "border border-border/50",
              activeIndex !== null && activeIndex !== idx && "opacity-75",
              activeIndex === idx && "ring-1 ring-foreground/80 opacity-100",
              cellClassName,
            )}
            style={{ backgroundColor: cell.color }}
          />
        ))}
      </div>

      {activeIndex !== null && activeCell && tipPos && renderTooltip ? (
        <div
          role="tooltip"
          className="pointer-events-none fixed z-50 w-max max-w-[280px] rounded-lg border border-border/80 bg-popover px-3 py-2 text-[12px] text-popover-foreground shadow-lg"
          style={{
            left: tipPos.x,
            top: tipPos.y,
            transform: tipPos.placeBelow ? "translate(-50%, 0)" : "translate(-50%, -100%)",
          }}
        >
          {renderTooltip(activeIndex)}
        </div>
      ) : null}
    </>
  )
}
