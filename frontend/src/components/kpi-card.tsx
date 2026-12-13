import * as React from "react"
import { Card } from "@/components/ui/card"
import { cn } from "@/lib/utils"

export interface KpiCardProps {
  label: string
  value: React.ReactNode
  unit?: string
  icon?: React.ReactNode
  subtext?: React.ReactNode
  footer?: React.ReactNode
  valueClassName?: string
  className?: string
  title?: string
  compact?: boolean
  onClick?: () => void
}

/** 全站统一复用的 KPI 指标卡片。 */
export function KpiCard({
  label,
  value,
  unit,
  icon,
  subtext,
  footer,
  valueClassName,
  className,
  title,
  compact = false,
  onClick,
}: KpiCardProps) {
  return (
    <Card
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
      onClick={onClick}
      onKeyDown={
        onClick
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault()
                onClick()
              }
            }
          : undefined
      }
      className={cn(
        "shadow-xs min-w-0 gap-0 flex flex-col justify-between",
        compact ? "p-3" : "p-3.5",
        onClick && "cursor-pointer transition-colors hover:bg-muted/30",
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2 text-muted-foreground leading-none">
        <span className="truncate text-[12px] md:text-[13px] font-medium text-muted-foreground">
          {label}
        </span>
        {icon ? <span className="shrink-0">{icon}</span> : null}
      </div>

      <div
        className={cn(
          "mt-2 flex items-baseline gap-1 font-mono font-semibold tabular-nums tracking-tight text-foreground",
          compact ? "text-[20px] leading-[24px]" : "text-[22px] md:text-[24px] leading-[28px]",
          valueClassName,
        )}
        title={title}
      >
        <span className="truncate">{value}</span>
        {unit ? (
          <span className="shrink-0 text-[12px] font-sans font-normal text-muted-foreground">
            {unit}
          </span>
        ) : null}
      </div>

      {footer ? (
        <div className="mt-1.5 min-w-0">{footer}</div>
      ) : subtext ? (
        <div className="mt-1 truncate text-[12px] leading-[16px] text-muted-foreground">
          {subtext}
        </div>
      ) : null}
    </Card>
  )
}
