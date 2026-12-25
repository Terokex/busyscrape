import { Database, Terminal } from 'lucide-react';
import type { DbEntry } from '../types';

export function EmptyDbState({
  dbId,
  exists,
  databases,
  onSelectDb,
}: {
  dbId: string;
  exists: boolean;
  databases: DbEntry[];
  onSelectDb: (id: string) => void;
}) {
  const demoDb = databases.find((d) => d.id === 'demo.db' && d.exists);

  return (
    <div className="max-w-2xl mx-auto my-12 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 shadow-sm">
      <div className="flex items-start gap-3">
        <div className="p-2.5 rounded-lg bg-indigo-50 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-300">
          <Database className="w-5 h-5" />
        </div>
        <div className="space-y-1">
          <h2 className="text-base font-semibold">
            {exists ? `Database "${dbId}" has no scraped records yet` : `Database "${dbId}" not found yet`}
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            Run the <code className="font-mono text-xs px-1 py-0.5 rounded bg-slate-100 dark:bg-slate-800">busyscrape</code> pipeline in your terminal to populate Riga businesses, or generate &amp; preview the demo dataset.
          </p>
        </div>
      </div>

      <div className="mt-5 rounded-lg bg-slate-950 text-slate-100 p-4 text-xs font-mono space-y-1.5 overflow-x-auto">
        <div className="flex items-center gap-1.5 text-slate-400 pb-1">
          <Terminal className="w-3.5 h-3.5" />
          <span>Quickstart Commands</span>
        </div>
        <div>./busyscrape ingest --skip-overture</div>
        <div>./busyscrape probe --limit 50 -c 8</div>
        <div>./busyscrape rate --limit 25</div>
        <div className="text-slate-400 pt-1"># Or seed a realistic Riga demo database:</div>
        <div className="text-emerald-400">npm --prefix dashboard run seed-demo</div>
      </div>

      {demoDb && (
        <div className="mt-4 flex items-center justify-between rounded-lg border border-indigo-200 dark:border-indigo-500/30 bg-indigo-50/60 dark:bg-indigo-500/10 px-4 py-3">
          <span className="text-xs text-indigo-900 dark:text-indigo-200">
            <strong>demo.db</strong> is already available in <code className="font-mono">data/</code>.
          </span>
          <button
            onClick={() => onSelectDb('demo.db')}
            className="px-3 py-1.5 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium cursor-pointer"
          >
            Switch to demo.db
          </button>
        </div>
      )}
    </div>
  );
}
