import { useEffect, useState } from 'react';
import { MonitorPlay, Settings2 } from 'lucide-react';
import { listAllEvents, listOrganizerEvents, setEventOnline } from '@/services/api';
import { useAsync, useTitle } from '@/lib/hooks';
import { useApp } from '@/store/app';
import { orgOf } from '@/lib/permissions';
import { dateShort } from '@/lib/format';
import { stream } from '@/services/stream';
import { livePath } from '@/lib/video';
import { Badge, Button, Card, EmptyState, Field, Input, Loading, Modal, PageHeader, Select } from '@/components/ui';
import type { EventItem } from '@/types';

/** Même nom que dans l'éditeur d'événement : la vidéo vient de la régie (caméra du téléphone, OBS), sans lien à saisir. */
const REGIE = 'Régie / OBS';
const PLATFORMS = ['Zoom', 'YouTube Live', 'Facebook Live', 'Google Meet', 'Vimeo', 'Twitch', 'Autre'];

/** Directs en ligne : brancher le lien d'un événement et ouvrir sa régie. Organisateur : ses événements ; administration : tous. */
export default function AdminStreams({ org = false }: { org?: boolean }) {
  const { t, lang, toast, user } = useApp();
  const orgId = org ? orgOf(user) : undefined;
  useTitle(t('Directs en ligne'));
  const q = useAsync(() => (org ? listOrganizerEvents(orgId) : listAllEvents()), [org, orgId]);
  const [edit, setEdit] = useState<EventItem | null>(null);
  const [platform, setPlatform] = useState('Zoom');
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [canRegie, setCanRegie] = useState(false);
  useEffect(() => { stream.regieAvailable().then(setCanRegie).catch(() => {}); }, []);
  const camera = platform === REGIE;
  if (!q.data) return <Loading />;
  // Les directs déjà branchés d'abord, puis les événements à venir les plus proches
  const events = q.data.filter((e) => e.status === 'published').sort((a, b) => Number(!!b.online) - Number(!!a.online) || b.start.localeCompare(a.start));
  const open = (e: EventItem) => { setEdit(e); setPlatform(e.online?.platform ?? 'Zoom'); setUrl(e.online?.url ?? ''); };
  const save = async () => {
    if (!edit) return;
    setBusy(true);
    try {
      await setEventOnline(edit.id, camera ? { platform, url: '', regie: true } : { platform, url: url.trim() }, orgId);
      toast(t('Direct enregistré'));
      setEdit(null);
      q.reload();
    } catch (e) {
      toast(e instanceof Error ? t(e.message) : t('Enregistrement impossible'), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader title={t('Directs en ligne')} subtitle={t('Branchez le lien d’un événement (Zoom, YouTube Live…), puis ouvrez sa régie pour démarrer le direct.')} />
      {!events.length ? <EmptyState icon={<MonitorPlay className="h-5 w-5" />} title={t('Aucun événement publié')} /> : (
        <ul className="space-y-3">
          {events.map((e) => (
            <li key={e.id}>
              <Card className="flex flex-wrap items-center gap-3 !p-4">
                <div className="min-w-0 flex-1">
                  <p className="truncate font-bold">{e.title}</p>
                  <p className="text-sm text-ink-muted">{dateShort(e.start, lang)}</p>
                </div>
                <Badge tone={e.online ? 'green' : 'gray'}>{e.online ? e.online.platform : t('Sans direct')}</Badge>
                <Button size="sm" variant="outline" onClick={() => open(e)}>{t('Configurer le direct')}</Button>
                {e.online && (
                  <a href={livePath(e.slug)} className="inline-flex h-9 items-center gap-2 rounded-full bg-brand-grad px-4 text-sm font-bold text-white"><Settings2 className="h-4 w-4" aria-hidden /> {t('Ouvrir la régie')}</a>
                )}
              </Card>
            </li>
          ))}
        </ul>
      )}
      <Modal open={!!edit} onClose={() => setEdit(null)} title={t('Configurer le direct')}>
        <div className="space-y-4">
          <p className="text-sm text-ink-muted">{edit?.title}</p>
          <Field label={t('Plateforme')}>
            <Select value={platform} onChange={(e) => setPlatform(e.target.value)}>{(canRegie || camera) && <option value={REGIE}>{t('Caméra du téléphone ou OBS')}</option>}
              {PLATFORMS.map((p) => <option key={p} value={p}>{t(p)}</option>)}</Select>
          </Field>
          {camera ? <p className="rounded-2xl bg-brand-50 p-3 text-sm">{t('Aucun lien à saisir : filmez avec l’application EVENT509 (« Filmer avec ce téléphone ») ou diffusez avec OBS depuis la régie.')}</p> : (
          <Field label={t('Lien de streaming')} hint={t('Visible uniquement par les détenteurs de billet')} required>
            <Input type="url" inputMode="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://" />
          </Field>
          )}
          {platform === 'Zoom' && <p className="rounded-2xl bg-brand-50 p-3 text-sm">{t('Un direct Zoom se regarde seulement dans l’application EVENT509.')}</p>}
          <Button className="w-full" loading={busy} disabled={!camera && !/^https:\/\/\S+/.test(url.trim())} onClick={() => void save()}>{t('Enregistrer')}</Button>
        </div>
      </Modal>
    </div>
  );
}
