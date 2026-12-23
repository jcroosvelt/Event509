import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowDown, MoreHorizontal, Pin, Send } from 'lucide-react';
import { useApp } from '@/store/app';
import { cx } from '@/lib/format';
import { stream, type LiveMessage } from '@/services/stream';
import { communityAvailable } from '@/services/community';
import { ReportContent } from '@/components/ReportContent';
import { Avatar, Badge } from '@/components/ui';

/** Chat du direct : dernier message en bas, message épinglé, mode lent ; suppression et exclusion pour l'équipe. */
export function LiveChat({ eventId, messages, pinned, slow, open, chatOn, team, manage, onSent, onRemoved, className }: {
  eventId: string; messages: LiveMessage[]; pinned?: string | null; slow: number; open: boolean; chatOn: boolean; team: boolean; manage: boolean;
  onSent: (m: LiveMessage) => void; onRemoved: (id: number) => void; className?: string;
}) {
  const { t, toast } = useApp();
  const box = useRef<HTMLDivElement>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [atEnd, setAtEnd] = useState(true);
  const [menu, setMenu] = useState<number | null>(null);
  const last = messages.at(-1)?.id;

  // Le chat suit les nouveaux messages, sauf si la personne est remontée lire les anciens
  useEffect(() => {
    if (atEnd && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [last, atEnd, pinned]);

  const canWrite = open && (chatOn || team);
  const send = async (e: FormEvent) => {
    e.preventDefault();
    const body = text.trim();
    if (!body || busy) return;
    setBusy(true);
    try {
      onSent(await stream.say(eventId, body));
      setText('');
      setAtEnd(true);
    } catch (err) {
      toast(err instanceof Error ? t(err.message) : t('Le message n’a pas pu être envoyé. Réessayez.'), 'error');
    } finally {
      setBusy(false);
    }
  };
  const remove = async (id: number, ban = false) => {
    setMenu(null);
    try {
      await stream.unsay(eventId, id, ban);
      onRemoved(id);
      if (ban) toast(t('Cette personne ne peut plus écrire dans vos chats.'));
    } catch (err) {
      toast(err instanceof Error ? t(err.message) : t('La suppression a échoué. Réessayez.'), 'error');
    }
  };

  return (
    <section aria-label={t('Chat en direct')} className={cx('flex min-h-0 flex-col bg-surface', className)}>
      <h2 className="hidden border-b border-line px-4 py-3 font-bold lg:block">{t('Chat en direct')}</h2>
      {pinned && (
        <p className="flex items-start gap-2 border-b border-line bg-brand-50 px-4 py-2.5 text-sm">
          <Pin className="mt-0.5 h-4 w-4 shrink-0 text-brand-ink" aria-hidden /><span className="sr-only">{t('Message épinglé :')}</span><span className="min-w-0 break-words">{pinned}</span>
        </p>
      )}
      <div className="relative min-h-0 flex-1">
        <div
          ref={box}
          role="log"
          aria-label={t('Messages du chat')}
          // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
          tabIndex={0}
          onScroll={(e) => { const b = e.currentTarget; setAtEnd(b.scrollHeight - b.scrollTop - b.clientHeight < 40); }}
          className="h-full overflow-y-auto overscroll-contain px-2 py-3"
        >
          {!messages.length && <p className="px-4 py-8 text-center text-sm text-ink-muted">{canWrite ? t('Soyez la première personne à écrire.') : t('Aucun message pour le moment.')}</p>}
          <ul className="space-y-0.5">
            {messages.map((m) => (
              <li key={m.id} className={cx('group rounded-xl px-2 py-1.5', m.staff && 'bg-brand-50')}>
                <div className="flex items-start gap-2">
                  <Avatar name={m.name || '?'} src={m.avatarUrl} size={26} />
                  <p className="min-w-0 flex-1 break-words text-sm leading-snug">
                    <span className={cx('mr-1.5 font-bold', m.staff ? 'text-brand-ink' : 'text-ink-soft')}>{m.name}</span>
                    {m.staff && <Badge tone="brand" className="mr-1.5 !px-1.5 !py-0 !text-[10px]">{t('Équipe')}</Badge>}
                    {m.body}
                  </p>
                  {(m.mine || manage || communityAvailable) && (
                    <button type="button" aria-label={t('Options du message de {name}', { name: m.name })} aria-expanded={menu === m.id} onClick={() => setMenu(menu === m.id ? null : m.id)} className="-my-1 grid h-8 w-8 shrink-0 place-items-center rounded-full text-ink-muted hover:bg-canvas">
                      <MoreHorizontal className="h-4 w-4" aria-hidden />
                    </button>
                  )}
                </div>
                {menu === m.id && (
                  <div className="ml-9 mt-1 flex flex-wrap gap-x-4 gap-y-1 py-1 text-xs font-semibold text-ink-soft">
                    {(m.mine || manage) && <button type="button" className="hover:text-ink" onClick={() => void remove(m.id)}>{t('Supprimer')}</button>}
                    {manage && !m.mine && !m.staff && <button type="button" className="text-red-600" onClick={() => void remove(m.id, true)}>{t('Exclure du chat')}</button>}
                    {!m.mine && communityAvailable && <ReportContent kind="live" targetId={String(m.id)} />}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </div>
        {!atEnd && (
          <button type="button" onClick={() => setAtEnd(true)} className="absolute bottom-3 left-1/2 flex h-9 -translate-x-1/2 items-center gap-1.5 rounded-full bg-contrast px-4 text-xs font-bold text-on-contrast shadow-lg">
            <ArrowDown className="h-3.5 w-3.5" aria-hidden /> {t('Derniers messages')}
          </button>
        )}
      </div>
      {canWrite ? (
        <form onSubmit={(e) => void send(e)} className="border-t border-line p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <div className="flex items-center gap-2">
            <input value={text} onChange={(e) => setText(e.target.value)} maxLength={200} enterKeyHint="send" autoComplete="off" aria-label={t('Votre message')} placeholder={t('Écrire dans le chat…')} className="h-11 min-w-0 flex-1 rounded-full border border-line bg-canvas px-4 text-base outline-none focus:border-brand sm:text-sm" />
            <button type="submit" aria-label={t('Envoyer')} disabled={!text.trim() || busy} className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-brand-grad text-white disabled:opacity-40"><Send className="h-4 w-4" aria-hidden /></button>
          </div>
          {slow > 0 && !team && <p className="mt-1.5 px-2 text-xs text-ink-muted">{t('Mode lent : un message toutes les {n} s', { n: slow })}</p>}
        </form>
      ) : <p className="border-t border-line px-4 py-4 text-center text-sm text-ink-muted">{!open ? t('Le chat est ouvert pendant le direct.') : t('L’organisateur a désactivé le chat')}</p>}
    </section>
  );
}
