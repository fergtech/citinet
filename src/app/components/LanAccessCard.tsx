import { useEffect, useState } from 'react';
import { Wifi, ShieldAlert, Copy, Check } from 'lucide-react';
import { hubService } from '../services/hubService';
import type { LanAccessState } from '../types/hub';
import { JoinQrCard } from './JoinQrCard';

/**
 * Hub admin: opt-in plain-http access on the local network (`<slug>.local`), for when the
 * internet is down but people are on the same Wi-Fi. OFF by default. Written for a
 * non-technical admin: what it does, what it costs, and one clear switch. Turning it ON
 * needs an explicit confirm because it trades away encryption on that address.
 */
export function LanAccessCard({ hubSlug }: { hubSlug: string }) {
  const [state, setState] = useState<LanAccessState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    hubService.getLanAccess(hubSlug)
      .then((s) => { if (!cancelled) setState(s); })
      .catch((e) => { if (!cancelled) setLoadError(e instanceof Error ? e.message : 'Could not load this setting'); });
    return () => { cancelled = true; };
  }, [hubSlug]);

  const apply = async (enabled: boolean) => {
    setBusy(true);
    setError(null);
    try {
      setState(await hubService.setLanAccess(hubSlug, enabled));
      setConfirming(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not change this setting');
    } finally {
      setBusy(false);
    }
  };

  const copy = () => {
    if (!state?.url) return;
    navigator.clipboard.writeText(state.url).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }).catch(() => {});
  };

  return (
    <div className="cn-surface border cn-border rounded-2xl p-6">
      <div className="flex items-center gap-2 mb-1">
        <Wifi className="w-4 h-4 text-blue-500 dark:text-blue-400" />
        <h3 className="text-sm font-semibold cn-text-1">Local network access</h3>
      </div>
      <p className="text-xs cn-text-3 mb-4">
        If your internet goes down, people on the same Wi-Fi or router as this hub's machine can still reach it
        by typing a short address into their browser. Off by default.
      </p>

      {loadError && <p className="text-xs text-red-500 dark:text-red-400 break-words">{loadError}</p>}
      {!state && !loadError && <p className="text-xs cn-text-4">Loading…</p>}

      {state && !state.available && (
        <p className="text-xs cn-text-3">{state.reason ?? 'Not available on this hub.'}</p>
      )}

      {state?.available && (
        <>
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm font-medium cn-text-1">{state.enabled ? 'On' : 'Off'}</p>
              <p className="text-[11px] cn-text-4 truncate">
                {state.enabled ? 'Reachable on your local network' : `Would use ${state.url}`}
              </p>
            </div>
            {state.enabled ? (
              <button
                onClick={() => apply(false)}
                disabled={busy}
                className="shrink-0 px-3 py-1.5 rounded-lg text-xs font-medium border border-slate-200 dark:border-zinc-700 cn-text-2 hover:bg-slate-50 dark:hover:bg-zinc-800 disabled:opacity-50"
              >
                {busy ? 'Turning off…' : 'Turn off'}
              </button>
            ) : (
              !confirming && (
                <button
                  onClick={() => { setConfirming(true); setError(null); }}
                  className="shrink-0 px-3 py-1.5 rounded-lg text-xs font-medium bg-blue-600 hover:bg-blue-700 text-white"
                >
                  Turn on…
                </button>
              )
            )}
          </div>

          {/* The trade-off, stated before the switch can be flipped */}
          {!state.enabled && confirming && (
            <div className="mt-3 rounded-xl border border-amber-200 dark:border-amber-800/50 bg-amber-50 dark:bg-amber-900/20 p-3">
              <div className="flex items-start gap-2">
                <ShieldAlert className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <div className="text-xs text-amber-900 dark:text-amber-200 space-y-1.5">
                  <p className="font-semibold">Read this first — this address is not encrypted.</p>
                  <ul className="list-disc pl-4 space-y-1">
                    <li>Anyone else on that same network could read what people type here, including passwords.</li>
                    <li>Private notes, direct messages and private files are switched off on this address (your browser can't encrypt them without https). People use the normal https address for those.</li>
                    <li>Only turn this on for a network you trust, such as your own home.</li>
                  </ul>
                </div>
              </div>
              <div className="flex gap-2 mt-3 justify-end">
                <button
                  onClick={() => setConfirming(false)}
                  disabled={busy}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium cn-text-2 hover:bg-amber-100 dark:hover:bg-amber-900/40"
                >
                  Cancel
                </button>
                <button
                  onClick={() => apply(true)}
                  disabled={busy}
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-600 hover:bg-amber-700 text-white disabled:opacity-50"
                >
                  {busy ? 'Turning on…' : 'I understand, turn on'}
                </button>
              </div>
            </div>
          )}

          {error && <p className="text-xs text-red-500 dark:text-red-400 mt-3 break-words">{error}</p>}

          {state.enabled && state.url && (
            <div className="mt-4 space-y-3">
              <div className="flex items-center gap-2 cn-surface-2 rounded-lg px-3 py-2">
                <code className="text-xs cn-text-2 flex-1 truncate">{state.url}</code>
                <button onClick={copy} className="shrink-0 p-1 rounded hover:bg-black/10 dark:hover:bg-white/10" title="Copy address">
                  {copied ? <Check className="w-3.5 h-3.5 text-green-500" /> : <Copy className="w-3.5 h-3.5 cn-text-3" />}
                </button>
              </div>
              <p className="text-[11px] cn-text-4">
                Works for phones and computers on the same Wi-Fi or router as this hub's machine, with no internet.
                If an address doesn't load, make sure the device is on that same network.
              </p>
              <JoinQrCard tunnelUrl={state.url} embedded />
            </div>
          )}
        </>
      )}
    </div>
  );
}
