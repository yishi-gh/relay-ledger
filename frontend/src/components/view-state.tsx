import * as React from "react"
import { AlertCircle, Inbox, RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

export interface ViewStateProps {
  mode: "loading" | "error" | "empty"
  title: string
  description?: React.ReactNode
  onRetry?: () => void
  retryLabel?: string
  icon?: React.ReactNode
  className?: string
  bordered?: boolean
}

/** 统一复用的加载中 / 错误重试 / 空状态容器。 */
export function ViewState({
  mode,
  title,
  description,
  onRetry,
  retryLabel = "重试",
  icon,
  className,
  bordered = true,
}: ViewStateProps) {
  const defaultIcon =
    mode === "loading" ? (
      <RefreshCw className="size-6 animate-spin text-muted-foreground/70" />
    ) : mode === "error" ? (
      <AlertCircle className="size-7 text-destructive/80" />
    ) : (
      <Inbox className="size-7 text-muted-foreground/45" />
    )

  return (
    <div
      className={cn(
        "flex flex-1 min-h-0 flex-col items-center justify-center gap-1.5 px-4 py-8 text-center",
        bordered && "rounded-lg border border-dashed border-border bg-muted/20",
        className,
      )}
    >
      <div className="mb-1">{icon ?? defaultIcon}</div>
      <div className="text-[14px] leading-[20px] font-medium text-foreground">{title}</div>
      {description ? (
        <div
          role={mode === "error" ? "alert" : undefined}
          className={cn(
            "max-w-md break-words text-[12px] leading-[16px]",
            mode === "error" ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {description}
        </div>
      ) : null}
      {mode === "error" && onRetry ? (
        <Button type="button" variant="outline" size="sm" onClick={onRetry} className="mt-2 h-7 text-[12px]">
          {retryLabel}
        </Button>
      ) : null}
    </div>
  )
}
