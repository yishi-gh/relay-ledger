import { cn } from "@/lib/utils"

interface SparklineProps {
  values: Array<number | null | undefined>
  width?: number
  height?: number
  stroke?: string
  className?: string
}

/** 轻量内联 SVG 迷你趋势线。 */
export function Sparkline({
  values,
  width = 84,
  height = 24,
  stroke = "var(--chart-1)",
  className,
}: SparklineProps) {
  const numeric = values
    .map((v, idx) => (typeof v === "number" && Number.isFinite(v) ? { idx, v } : null))
    .filter((p): p is { idx: number; v: number } => p !== null)

  if (numeric.length < 2) return null

  const min = Math.min(...numeric.map((p) => p.v))
  const max = Math.max(...numeric.map((p) => p.v))
  const span = max - min || 1
  const pad = 2
  const innerW = Math.max(1, width - pad * 2)
  const innerH = Math.max(1, height - pad * 2)
  const lastIdx = Math.max(1, values.length - 1)

  const points = numeric
    .map(({ idx, v }) => {
      const px = pad + (idx / lastIdx) * innerW
      const py = pad + innerH - ((v - min) / span) * innerH
      return `${px.toFixed(1)},${py.toFixed(1)}`
    })
    .join(" ")

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className={cn("shrink-0 overflow-visible", className)}
      aria-hidden="true"
    >
      <polyline
        fill="none"
        stroke={stroke}
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
        points={points}
      />
    </svg>
  )
}
