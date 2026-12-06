import { useState } from 'react';
import { ShieldAlert, X } from 'lucide-react';
import { isEncryptionAvailable } from '../utils/crypto';

const DISMISS_KEY = 'citinet-insecure-notice-dismissed';

/**
 * Shown when this page has no encryption at all (opened over plain http, e.g. the hub's
 * local-network address). Explains up front what still works and what is switched off, so
 * the first sign of the limit isn't a failed save or a note that looks lost. Renders nothing
 * on a secure page. Can be dismissed for the rest of the browser session.
 */
export function InsecureConnectionNotice() {
  const [dismissed, setDismissed] = useState(() => {
    try { return sessionStorage.getItem(DISMISS_KEY) === '1'; } catch { return false; }
  });
  if (isEncryptionAvailable() || dismissed) return null;

  return (
    <div role="status" className="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800/50 rounded-xl p-3 flex items-start gap-2">
      <ShieldAlert className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
      <p className="text-xs text-amber-900 dark:text-amber-200 flex-1">
        <span className="font-semibold">You're on an unsecured local connection.</span>{' '}
        You can browse and post publicly here, but private notes, direct messages and private files are
        switched off, because they can only be encrypted on a secure (https) connection. Open this hub at
        its https address to use them.
      </p>
      <button
        onClick={() => { try { sessionStorage.setItem(DISMISS_KEY, '1'); } catch { /* ignore */ } setDismissed(true); }}
        className="p-0.5 rounded hover:bg-amber-100 dark:hover:bg-amber-900/40 text-amber-700 dark:text-amber-300"
        aria-label="Dismiss"
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}
