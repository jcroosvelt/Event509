import { useCallback, useEffect, useState } from 'react';
import { Copy, Eye, EyeOff, RefreshCw } from 'lucide-react';
import { useApp } from '@/store/app';
import { cx } from '@/lib/format';
import { stream, type Ingest } from '@/services/stream';
import { Button } from '@/components/ui';

/** Une valeur à recopier dans le logiciel de diffusion ; les clés restent masquées (partage d'écran en régie). */
function Line({ label, value, secret }: { label: string; value: string; secret?: boolean }) {
  const { t, toast } = useApp();
  const [shown, setShown] = useState(!secret);
  const copy = () => navigator.clipboard.writeText(value).then(() => toast(t('Copié'))).catch(() => toast(t('Copie impossible sur cet appareil'), 'error'));
  const btn = 'grid h-9 w-9 shrink-0 place-items-center rounded-full hover:bg-surface';
  return (
    <div>
      <div className="text-xs font-semibold text-ink-muted">{label}</div>
      <div className="flex items-center gap-1 rounded-xl bg-canvas pl-3">
        <code className="min-w-0 flex-1 truncate py-2 text-xs">{shown ? value : '••••••••••••••••'}</code>
        {secret && <button type="button" className={btn} aria-label={shown ? t('Masquer {name}', { name: label }) : t('Afficher {name}', { name: label })} onClick={() => setShown(!shown)}>{shown ? <EyeOff className="h-4 w-4" aria-hidden /> : <Eye className="h-4 w-4" aria-hidden />}</button>}
        <button type="button" className={btn} aria-label={t('Copier {name}', { name: label })} onClick={copy}><Copy className="h-4 w-4" aria-hidden /></button>
      </div>
    </div>
  );
}

/** Régie : réglages pour OBS, vMix ou un encodeur matériel, témoin de réception de l'image, changement de clé. */
export function Regie({ eventId }: { eventId: string }) {
  const { t, toast } = useApp();
  const [data, setData] = useState<Ingest | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async (rotate?: boolean) => {
    setBusy(true);
    try {
      setData(await stream.ingest(eventId, rotate));
    } catch (e) {
      toast(e instanceof Error ? t(e.message) : t('Réseau indisponible'), 'error');
    } finally {
      setBusy(false);
    }
  }, [eventId, t, toast]);
  // Témoin « image reçue » : relu pendant que les réglages sont affichés
  const open = !!data;
  useEffect(() => {
    if (!open) return;
    const i = setInterval(() => { if (!document.hidden) stream.ingest(eventId).then(setData).catch(() => {}); }, 10_000);
    return () => clearInterval(i);
  }, [open, eventId]);

  return (
    <section className="rounded-2xl border border-line p-4" aria-label={t('Régie (OBS, vMix, encodeur)')}>
      <h3 className="font-bold">{t('Régie (OBS, vMix, encodeur)')}</h3>
      {!data ? (
        <>
          <p className="mb-3 mt-1 text-xs text-ink-muted">{t('Obtenez l’adresse du serveur et la clé à saisir dans votre logiciel de régie.')}</p>
          <Button size="sm" variant="outline" loading={busy} onClick={() => void load()}>{t('Afficher les réglages de diffusion')}</Button>
        </>
      ) : (
        <div className="mt-2 space-y-3">
          <p role="status" className={cx('flex items-center gap-2 text-sm font-bold', data.signal ? 'text-emerald-700' : 'text-ink-muted')}>
            <span aria-hidden className={cx('h-2.5 w-2.5 rounded-full', data.signal ? 'bg-emerald-500' : 'bg-line')} /> {data.signal ? t('Image reçue de la régie') : t('En attente de l’image de la régie')}
          </p>
          <Line label={t('Serveur (RTMPS)')} value={data.rtmps.url} />
          <Line label={t('Clé de flux')} value={data.rtmps.key} secret />
          <p className="text-xs text-ink-muted">{t('Dans OBS : Paramètres, puis Flux, service « Personnalisé ». Collez le serveur et la clé, puis « Commencer la diffusion ».')}</p>
          {data.srt && (
            <details>
              <summary className="cursor-pointer text-sm font-semibold">{t('Encodeur SRT (matériel ou liaison instable)')}</summary>
              <div className="mt-2 space-y-2">
                <Line label={t('Serveur (SRT)')} value={data.srt.url} />
                <Line label="Stream ID" value={data.srt.streamId} secret />
                <Line label={t('Phrase secrète')} value={data.srt.passphrase} secret />
              </div>
            </details>
          )}
          <p className="text-xs text-ink-muted">{t('Réglages conseillés : vidéo H.264, son AAC, débit constant de 2,5 à 6 Mbit/s, image clé toutes les 2 à 4 secondes.')}</p>
          <Button size="sm" variant="ghost" loading={busy} onClick={() => window.confirm(t('Changer la clé ? La diffusion en cours avec l’ancienne clé sera coupée.')) && void load(true)}><RefreshCw className="h-4 w-4" aria-hidden /> {t('Changer la clé')}</Button>
        </div>
      )}
    </section>
  );
}
