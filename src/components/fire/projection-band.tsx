import {
  Area,
  CartesianGrid,
  ComposedChart,
  Line,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts"

type Point = { age: number; low: number; high: number; base: number; median: number }

const TOOLTIP_STYLE = {
  background: "var(--card)",
  color: "var(--foreground)",
  borderColor: "var(--border)",
  fontSize: 12,
  borderRadius: 8,
}

const BAND = {
  name: "Middle 80%",
  dataKey: "range",
  fill: "var(--color-teal-500)",
  fillOpacity: 0.16,
  stroke: "none",
  isAnimationActive: false,
}

const MEDIAN_LINE = {
  name: "Median",
  dataKey: "median",
  stroke: "var(--color-teal-600)",
  strokeWidth: 2,
  dot: false,
  strokeDasharray: "4 3",
  isAnimationActive: false,
}

const BASE_LINE = {
  name: "Base case",
  dataKey: "base",
  stroke: "var(--foreground)",
  strokeWidth: 2,
  dot: false,
  isAnimationActive: false,
}

const RETIRE_LABEL = {
  value: "Retire",
  fill: "var(--muted-foreground)",
  fontSize: 11,
  position: "top",
} as const

export function ProjectionBand({
  points,
  currency,
  target,
  marker,
}: {
  points: Point[]
  currency: string
  target?: number
  marker?: number
}) {
  const format = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    maximumFractionDigits: 0,
  })
  const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 })
  return (
    <div className="min-w-0 space-y-2">
      <Legend hasTarget={target !== undefined} />
      <div className="h-64 min-w-0">
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart
            data={points.map((p) => ({ ...p, range: [p.low, p.high] }))}
            margin={{ top: 16, right: 16 }}
          >
            <CartesianGrid vertical={false} stroke="var(--border)" />
            <XAxis
              type="number"
              dataKey="age"
              domain={["dataMin", "dataMax"]}
              tickLine={false}
              axisLine={false}
              fontSize={11}
              allowDecimals={false}
              tickFormatter={(age) => "Age " + age}
            />
            <YAxis
              tickFormatter={(v) => compact.format(v)}
              fontSize={11}
              tickLine={false}
              axisLine={false}
              width={52}
            />
            <Tooltip
              labelFormatter={(age) => "Age " + age}
              formatter={(value) =>
                Array.isArray(value)
                  ? value.map((n) => format.format(Number(n))).join(" – ")
                  : format.format(Number(value))
              }
              contentStyle={TOOLTIP_STYLE}
              itemStyle={{ color: "var(--foreground)" }}
            />
            <Area {...BAND} />
            <Line {...MEDIAN_LINE} />
            <Line {...BASE_LINE} />
            {target !== undefined && (
              <ReferenceLine
                y={target}
                stroke="var(--color-orange-500)"
                strokeDasharray="5 4"
                ifOverflow="extendDomain"
              />
            )}
            {marker !== undefined && (
              <ReferenceLine
                x={marker}
                stroke="var(--muted-foreground)"
                strokeDasharray="3 3"
                label={RETIRE_LABEL}
              />
            )}
          </ComposedChart>
        </ResponsiveContainer>
      </div>
    </div>
  )
}

function Legend({ hasTarget }: { hasTarget: boolean }) {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
      <span className="text-foreground">━ Base case</span>
      <span className="text-teal-700 dark:text-teal-400">┄ Median</span>
      <span>▧ 10th–90th percentile</span>
      {hasTarget && (
        <span className="text-orange-700 dark:text-orange-400">┄ Target</span>
      )}
    </div>
  )
}
