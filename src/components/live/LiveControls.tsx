import { useState } from 'react';
import { Radio, Square } from 'lucide-react';
import { useApp } from '@/store/app';
import { Regie } from './Regie';
import { stream, type StreamControl, type StreamState } from '@/services/stream';
import { Button, Field, Input, Modal, Select, Toggle } from '@/components/ui';

/** Réglages du direct pour l'équipe : démarrer, arrêter, message épinglé, chat, mode lent, rediffusion. */
export function LiveControls({ eventId, state, onState, open, onClose }: { eventId: string; state: StreamState; onState: (s: StreamState) => void; open: boolean; onClose: () => void }) {
  const { t, toast } = useApp();
  const [pin, setPin] = useState(state.pinned ?? '');
  const [busy, setBusy] = useState('');
  const send = async (key: string, c: StreamControl) => {
    setBusy(key);
    try {
      onState(await stream.control(eventId, c));
    } catch (e) {
      toast(e instanceof Error ? t(e.message) : t('Le réglage n’a pas pu être enregistré. Réessayez.'), 'error');
    } finally {
      setBusy('');
    }
  };
  return (
    <Modal open={open} onClose={onClose} title={t('Régler le direct')}>
      <div className="space-y-5">
        <div className="rounded-2xl bg-canvas p-4">
          <p className="text-sm font-semibold">{state.status === 'live' ? t('Le direct est ouvert aux spectateurs.') : state.status === 'ended' ? t('Le direct est terminé.') : t('Le direct n’a pas encore commencé.')}</p>
          <p className="mt-1 text-xs text-ink-muted">{state.state ? t('Vous avez pris la main sur l’horaire.') : t('Il démarre et s’arrête tout seul selon l’horaire de l’événement.')} {t('Record : {n} spectateurs', { n: state.peak ?? 0 })}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            {state.status !== 'live'
              ? <Button size="sm" loading={busy === 'live'} onClick={() => void send('live', { state: 'live' })}><Radio className="h-4 w-4" aria-hidden /> {t('Démarrer le direct')}</Button>
              : <Button size="sm" variant="danger" loading={busy === 'end'} onClick={() => void send('end', { state: 'ended' })}><Square className="h-4 w-4" aria-hidden /> {t('Terminer le direct')}</Button>}
            {state.state && <Button size="sm" variant="outline" loading={busy === 'auto'} onClick={() => void send('auto', { state: 'auto' })}>{t('Suivre l’horaire')}</Button>}
          </div>
        </div>
        {state.regie && <Regie eventId={eventId} />}
        <form className="flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); void send('pin', { pinned: pin }); }}>
          <Field label={t('Message épinglé')} className="flex-1"><Input value={pin} maxLength={200} onChange={(e) => setPin(e.target.value)} placeholder={t('Ex. Posez vos questions ici')} /></Field>
          <Button type="submit" variant="outline" loading={busy === 'pin'}>{pin.trim() || !state.pinned ? t('Épingler') : t('Retirer')}</Button>
        </form>
        <Field label={t('Mode lent')}>
          <Select value={String(state.slow ?? 0)} onChange={(e) => void send('slow', { slow: Number(e.target.value) })}>
            {[0, 5, 10, 30, 60].map((n) => <option key={n} value={n}>{n ? t('Un message toutes les {n} s', { n }) : t('Désactivé')}</option>)}
          </Select>
        </Field>
        <Toggle checked={state.chatOn !== false} onChange={(v) => void send('chat', { chatOn: v })} label={t('Chat ouvert')} description={t('Coupé, seule votre équipe peut encore écrire.')} />
        <Toggle checked={state.replay} onChange={(v) => void send('replay', { replay: v })} label={t('Rediffusion après la fin')} description={t('Les détenteurs d’un billet en ligne peuvent revoir la vidéo si votre service la conserve.')} />
      </div>
    </Modal>
  );
}
