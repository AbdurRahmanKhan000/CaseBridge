import React from 'react';
import { BarChart3, PieChart, Timer } from 'lucide-react';
import { Card } from './ui/Card';
import type { DashboardStats } from '../services/dashboardStats';

const BarList: React.FC<{ id: string; rows: Array<{ label: string; count: number }>; barClass: string }> = ({ id, rows, barClass }) => {
  const max = Math.max(1, ...rows.map((r) => r.count));
  return (
    <ul className="space-y-2" data-testid={id}>
      {rows.map((row) => (
        <li key={row.label} className="grid grid-cols-[minmax(0,7.5rem)_minmax(0,1fr)_2rem] items-center gap-2 text-xs" data-chart-row={row.label} data-chart-count={row.count}>
          <span className="text-slate-700 truncate" title={row.label}>{row.label}</span>
          <svg viewBox="0 0 100 10" preserveAspectRatio="none" className="w-full h-3 rounded-sm bg-slate-100" aria-hidden="true">
            <rect x="0" y="0" height="10" width={(row.count / max) * 100} className={barClass} />
          </svg>
          <span className="font-semibold text-slate-900 tabular-nums text-right">{row.count}</span>
        </li>
      ))}
    </ul>
  );
};

/** Charts under the dashboard count boxes. Every bar also shows its number as text. */
export const DashboardCharts: React.FC<{ stats: DashboardStats }> = ({ stats }) => {
  const empty = stats.total === 0;
  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-4" data-testid="dashboard-charts">
      <Card className="space-y-3 min-w-0">
        <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
          <BarChart3 className="w-4 h-4 text-blue-600" aria-hidden="true" />
          Cases by Category
        </h2>
        {empty ? (
          <p className="text-xs text-slate-500" data-testid="chart-empty">No cases yet. Bars appear when the first case arrives.</p>
        ) : (
          <BarList id="chart-category" rows={stats.byCategory} barClass="fill-blue-600" />
        )}
      </Card>

      <Card className="space-y-3 min-w-0">
        <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
          <PieChart className="w-4 h-4 text-blue-600" aria-hidden="true" />
          Cases by Status
        </h2>
        {empty ? (
          <p className="text-xs text-slate-500">No cases yet.</p>
        ) : (
          <BarList id="chart-status" rows={stats.byStatus} barClass="fill-slate-700" />
        )}
      </Card>

      <Card className="space-y-2 min-w-0">
        <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
          <Timer className="w-4 h-4 text-blue-600" aria-hidden="true" />
          Average Days to Resolve
        </h2>
        <div className="text-3xl font-bold text-slate-900 tabular-nums" data-testid="chart-average">
          {stats.averageDaysToResolve === null ? '—' : stats.averageDaysToResolve.toFixed(1)}
        </div>
        <p className="text-xs text-slate-500" data-testid="chart-average-note">
          {stats.resolvedCount === 0
            ? 'No resolved or closed cases yet.'
            : `From submission to resolution, over ${stats.resolvedCount} resolved or closed case${stats.resolvedCount === 1 ? '' : 's'}.`}
        </p>
      </Card>
    </div>
  );
};
