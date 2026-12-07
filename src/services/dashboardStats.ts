import type { Case, CaseStatus } from '../types';

export const DASHBOARD_STATUSES: CaseStatus[] = ['Received', 'Assigned', 'In Review', 'Action Required', 'Resolved', 'Closed'];

export interface DashboardStats {
  total: number;
  byCategory: Array<{ label: string; count: number }>;
  byStatus: Array<{ label: string; count: number }>;
  /** Cases counted in the average (Resolved or Closed, with a resolution time). */
  resolvedCount: number;
  /** Average days from submission to resolution, one decimal; null when no case is resolved yet. */
  averageDaysToResolve: number | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

type StatCase = Pick<Case, 'categoryName' | 'status' | 'createdAt' | 'resolvedAt'>;

/**
 * Counts for the dashboard charts, from the cases the signed-in staff member may see.
 * categoryOrder lists category names in their configured order; every one gets a bar (also at 0),
 * and a category found only on old cases is added at the end.
 */
export function computeDashboardStats(cases: StatCase[], categoryOrder: string[] = []): DashboardStats {
  const categoryCounts = new Map<string, number>();
  for (const name of categoryOrder) categoryCounts.set(name, 0);
  const statusCounts = new Map<string, number>(DASHBOARD_STATUSES.map((s) => [s, 0]));
  let resolvedCount = 0;
  let resolvedMs = 0;

  for (const c of cases) {
    const category = c.categoryName || 'Uncategorised';
    categoryCounts.set(category, (categoryCounts.get(category) || 0) + 1);
    statusCounts.set(c.status, (statusCounts.get(c.status) || 0) + 1);
    if ((c.status === 'Resolved' || c.status === 'Closed') && c.resolvedAt) {
      const span = new Date(c.resolvedAt).getTime() - new Date(c.createdAt).getTime();
      if (Number.isFinite(span) && span >= 0) {
        resolvedCount += 1;
        resolvedMs += span;
      }
    }
  }

  return {
    total: cases.length,
    byCategory: [...categoryCounts].map(([label, count]) => ({ label, count })),
    byStatus: DASHBOARD_STATUSES.map((label) => ({ label, count: statusCounts.get(label) || 0 })),
    resolvedCount,
    averageDaysToResolve: resolvedCount === 0 ? null : Math.round((resolvedMs / resolvedCount / DAY_MS) * 10) / 10,
  };
}
