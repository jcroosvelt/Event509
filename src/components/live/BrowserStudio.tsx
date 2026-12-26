import { useCallback, useEffect, useRef, useState } from 'react';
import type { LocalTrack, LocalVideoTrack, Room } from 'livekit-client';
import { Mic, MicOff, SwitchCamera, Video } from 'lucide-react';
import { stream } from '@/services/stream';
import { useApp } from '@/store/app';
import { Button, Modal } from '@/components/ui';

type Phase = 'idle' | 'ready' | 'connecting' | 'onair';

/** Filmer le direct depuis le navigateur du téléphone (ou la webcam). La bibliothèque vidéo n'est chargée qu'ici. */
export function BrowserStudio({ eventId, open, onClose, onChanged }: { eventId: string; open: boolean; onClose: () => void; onChanged: () => void }) {
  const { t, toast } = useApp();
  const [phase, setPhase] = useState<Phase>('idle');
  const [facing, setFacing] = useState<'environment' | 'user'>('environment');
  const [muted, setMuted] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  const tracks = useRef<LocalTrack[]>([]);
  const room = useRef<Room | null>(null);
  const lock = useRef<{ release(): Promise<void> } | null>(null);

  const fail = useCallback((e: unknown) => {
    const name = e instanceof Error ? e.name : '';
    toast(name === 'NotAllowedError' ? t('Autorisez la caméra et le micro dans le navigateur.') : e instanceof Error ? t(e.message) : t('Réseau indisponible'), 'error');
  }, [t, toast]);

  const release = useCallback(() => {
    void room.current?.disconnect();
    room.current = null;
    tracks.current.forEach((x) => x.stop());
    tracks.current = [];
    void lock.current?.release().catch(() => {});
    lock.current = null;
  }, []);
  useEffect(() => release, [release]);

  const prepare = async () => {
    try {
      const { createLocalTracks, VideoPresets } = await import('livekit-client');
      tracks.current = await createLocalTracks({ audio: true, video: { facingMode: facing, resolution: VideoPresets.h720.resolution } });
      tracks.current.find((x) => x.kind === 'video')?.attach(video.current!);
      setPhase('ready');
    } catch (e) {
      release();
      fail(e);
    }
  };

  const start = async () => {
    setPhase('connecting');
    try {
      const { Room } = await import('livekit-client');
      const access = await stream.studio(eventId);
      const r = new Room();
      room.current = r;
      await r.connect(access.url, access.token);
      for (const track of tracks.current) await r.localParticipant.publishTrack(track);
      const el = video.current!;
      await stream.studioRelay(eventId, true, el.videoHeight > el.videoWidth);
      await stream.control(eventId, { state: 'live' });
      lock.current = await (navigator as { wakeLock?: { request(type: 'screen'): Promise<{ release(): Promise<void> }> } }).wakeLock?.request('screen').catch(() => null) ?? null;
      setPhase('onair');
      onChanged();
    } catch (e) {
      await stream.studioRelay(eventId, false).catch(() => {});
      void room.current?.disconnect(false);
      room.current = null;
      setPhase('ready');
      fail(e);
    }
  };

  const stop = async () => {
    if (!window.confirm(t('Terminer le direct pour tous les spectateurs ?'))) return;
    try {
      await stream.control(eventId, { state: 'ended' });
      await stream.studioRelay(eventId, false);
      onChanged();
    } catch (e) {
      return fail(e);
    }
    release();
    setPhase('idle');
    onClose();
  };

  const flip = async () => {
    const next = facing === 'environment' ? 'user' : 'environment';
    try {
      await (tracks.current.find((x) => x.kind === 'video') as LocalVideoTrack | undefined)?.restartTrack({ facingMode: next });
      setFacing(next);
    } catch (e) {
      fail(e);
    }
  };
  const mute = async () => {
    const mic = tracks.current.find((x) => x.kind === 'audio');
    if (muted) await mic?.unmute();
    else await mic?.mute();
    setMuted(!muted);
  };

  const close = () => {
    if (phase === 'connecting') return;
    if (phase === 'onair') return void stop();
    release();
    setPhase('idle');
    onClose();
  };

  return (
    <Modal open={open} onClose={close} title={t('Filmer depuis ce navigateur')}>
      <div className="space-y-3">
        <div className="relative overflow-hidden rounded-2xl bg-black">
          <video ref={video} muted playsInline autoPlay className="max-h-[60vh] min-h-48 w-full object-contain" />
          {phase === 'onair' && <span className="absolute left-3 top-3 rounded-full bg-red-600 px-3 py-1 text-xs font-bold text-white">{t('En direct')}</span>}
        </div>
        <p className="text-sm text-ink-soft">{t('Gardez cette page ouverte et l’écran allumé pendant tout le direct. Le direct est enregistré par le service vidéo.')}</p>
        {phase === 'idle' ? (
          <Button className="w-full" onClick={() => void prepare()}><Video className="h-4 w-4" aria-hidden /> {t('Activer la caméra')}</Button>
        ) : (
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => void flip()}><SwitchCamera className="h-4 w-4" aria-hidden /> {t('Changer de caméra')}</Button>
            <Button variant="outline" aria-pressed={muted} onClick={() => void mute()}>{muted ? <MicOff className="h-4 w-4" aria-hidden /> : <Mic className="h-4 w-4" aria-hidden />} {muted ? t('Micro coupé') : t('Couper le micro')}</Button>
            {phase === 'onair'
              ? <Button className="w-full" onClick={() => void stop()}>{t('Terminer le direct')}</Button>
              : <Button className="w-full" disabled={phase === 'connecting'} onClick={() => void start()}>{phase === 'connecting' ? t('Connexion…') : t('Passer en direct')}</Button>}
          </div>
        )}
      </div>
    </Modal>
  );
}
