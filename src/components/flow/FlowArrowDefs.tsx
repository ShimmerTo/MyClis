export type FlowArrowTone = 'default' | 'accent' | 'ok' | 'err' | 'closed'

const TONES: FlowArrowTone[] = ['default', 'accent', 'ok', 'err', 'closed']

const FILL: Record<FlowArrowTone, string> = {
  default: 'var(--text-dim)',
  accent: 'var(--accent)',
  ok: 'var(--ok)',
  err: 'var(--err)',
  closed: 'var(--border)'
}

/** 箭头 marker 的 id：编辑画布与执行画布各用一套前缀，避免同页挂载时互相覆盖 */
export function arrowId(prefix: string, tone: FlowArrowTone): string {
  return `${prefix}-arrow-${tone}`
}

/** SVG 箭头定义：path 的 marker-end 引用这里的 marker */
export function FlowArrowDefs({ prefix }: { prefix: string }): JSX.Element {
  return (
    <defs>
      {TONES.map((tone) => (
        <marker
          key={tone}
          id={arrowId(prefix, tone)}
          viewBox="0 0 10 10"
          refX="9"
          refY="5"
          markerWidth="7"
          markerHeight="7"
          orient="auto"
        >
          <path d="M 0 0 L 10 5 L 0 10 z" fill={FILL[tone]} />
        </marker>
      ))}
    </defs>
  )
}
