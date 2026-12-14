import type { DatabaseKind } from '@shared/database'

const KIND_LABELS: Record<DatabaseKind, string> = {
  mysql: 'MySQL / MariaDB',
  postgres: 'PostgreSQL',
  mssql: 'SQL Server',
  sqlite: 'SQLite'
}

/** 不同数据库类型的线框图标：颜色 + 形状一起区分，避免卡片上只剩一行文字。 */
export default function DbKindIcon({
  kind,
  size = 16,
  className = ''
}: {
  kind: DatabaseKind
  size?: number
  className?: string
}): JSX.Element {
  const label = KIND_LABELS[kind]
  return (
    <span className={`db-kind-icon ${kind} ${className}`.trim()} role="img" aria-label={label} title={label}>
      <svg
        viewBox="0 0 16 16"
        width={size}
        height={size}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {kind === 'mysql' && (
          <>
            <ellipse cx="8" cy="3.5" rx="5.2" ry="1.8" />
            <path d="M2.8 3.5v8.9c0 1 2.3 1.8 5.2 1.8s5.2-.8 5.2-1.8V3.5" />
            <path d="M2.8 8c0 1 2.3 1.8 5.2 1.8S13.2 9 13.2 8" />
            <path d="M6.3 5.6c.6.8 1.2 1.1 2 1.1.6 0 1.1-.2 1.5-.6" />
          </>
        )}
        {kind === 'postgres' && (
          <>
            <path d="M3 8.2c0-2.7 2.1-4.6 5-4.6s5 1.9 5 4.6v1.5c0 2.3-1.6 4-3.7 4-1 0-1.8-.5-2.4-1.4l-1-1.6v2.9" />
            <path d="M3 8.2v2c0 1.2-.7 2.1-1.7 2.6" />
            <path d="M5.7 6.5h.01M10.3 6.5h.01" />
            <path d="M6.2 9.3c.6.6 1.2.9 1.8.9s1.2-.3 1.8-.9" />
          </>
        )}
        {kind === 'mssql' && (
          <>
            <ellipse cx="8" cy="3.3" rx="5.2" ry="1.8" />
            <path d="M2.8 3.3v3.1c0 1 2.3 1.8 5.2 1.8s5.2-.8 5.2-1.8V3.3" />
            <path d="M2.8 6.4v3.1c0 1 2.3 1.8 5.2 1.8s5.2-.8 5.2-1.8V6.4" />
            <path d="M2.8 9.5v3.1c0 1 2.3 1.8 5.2 1.8s5.2-.8 5.2-1.8V9.5" />
          </>
        )}
        {kind === 'sqlite' && (
          <>
            <path d="M12.7 2.4C9.4 4 7 6.4 5.6 9.6l-1 2.5 2.5-1c3.2-1.4 5.6-3.8 7.2-7.1" />
            <path d="m3.7 13.9 2.9-2.9" />
            <path d="M6.3 8.3 9 11" />
          </>
        )}
      </svg>
    </span>
  )
}
