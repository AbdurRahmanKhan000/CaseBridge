import React from 'react';
import { LogOut } from 'lucide-react';

/** Neutral page opened by Quick Exit. */
export const QUICK_EXIT_URL = 'https://www.google.com';

/**
 * Quick Exit: leaves CaseBridge at once for a neutral site.
 * location.replace() is used so the browser's Back button does not return here.
 * Shown on every public and student page, never inside the staff portal.
 */
export const QuickExitBar: React.FC = () => {
  const leave = () => {
    window.location.replace(QUICK_EXIT_URL);
  };
  return (
    <div className="bg-slate-900 text-slate-200" data-testid="quick-exit-bar">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-9 flex items-center justify-between gap-3">
        <span className="text-[11px] sm:text-xs text-slate-300 truncate">
          Need to leave quickly?
        </span>
        <button
          type="button"
          onClick={leave}
          data-testid="quick-exit"
          aria-label="Quick Exit: leave this site now and open a neutral page"
          className="shrink-0 inline-flex items-center gap-1.5 rounded-md bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold px-3 py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900"
        >
          <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
          Quick Exit
        </button>
      </div>
    </div>
  );
};
