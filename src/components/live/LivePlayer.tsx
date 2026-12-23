import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type Hls from 'hls.js';
import { ArrowLeft, Check, Loader2, Maximize, Minimize, Pause, PictureInPicture2, Play, RectangleHorizontal, RotateCcw, RotateCw, Settings, Volume1, Volume2, VolumeX } from 'lucide-react';
import { useApp } from '@/store/app';
import { cx } from '@/lib/format';
import { shieldedYouTube, type VideoSource } from '@/lib/video';

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const clock = (s: number) => {
  const v = Math.max(0, Math.floor(s));
  const h = Math.floor(v / 3600);
  return `${h ? `${h}:` : ''}${String(Math.floor((v % 3600) / 60)).padStart(h ? 2 : 1, '0')}:${String(v % 60).padStart(2, '0')}`;
};
type Full = HTMLElement & { webkitRequestFullscreen?: () => void };
type IosVideo = HTMLVideoElement & { webkitEnterFullscreen?: () => void };

/** Bouton des commandes, sur la vidéo : blanc, 44 px sur téléphone. */
function Ctl({ label, onClick, children, on, className }: { label: string; onClick: () => void; children: ReactNode; on?: boolean; className?: string }) {
  return (
    <button type="button" aria-label={label} title={label} aria-pressed={on} onClick={onClick} className={cx('grid h-11 w-11 shrink-0 place-items-center rounded-full text-white transition hover:bg-white/15 active:scale-95 focus-visible:outline-white', className)}>
      {children}
    </button>
  );
}

/**
 * Lecteur intégré d'un service. Un acheteur ne doit pas pouvoir copier le lien : une vitre transparente couvre YouTube (titre,
 * « Partager », logo, clic droit) et les boutons sont les nôtres ; pour les autres services, seul le haut (titre et partage) est couvert.
 */
function EmbedPlayer({ source, title, overlay }: { source: { url: string; provider: string }; title: string; overlay?: ReactNode }) {
  const { t } = useApp();
  const box = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [muted, setMuted] = useState(false);
  const youtube = source.provider === 'YouTube';
  const cmd = (func: string, args: unknown[] = []) => frame.current?.contentWindow?.postMessage(JSON.stringify({ event: 'command', func, args }), 'https://www.youtube-nocookie.com');
  const full = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void box.current?.requestFullscreen?.();
  };
  return (
    <div ref={box} onContextMenu={(e) => e.preventDefault()} className="relative aspect-video w-full select-none overflow-hidden bg-black lg:rounded-3xl">
      <iframe ref={frame} src={youtube ? shieldedYouTube(source.url, window.location.origin) : source.url} title={title} className="absolute inset-0 h-full w-full border-0" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowFullScreen={!youtube} referrerPolicy="strict-origin-when-cross-origin" />
      <div aria-hidden data-testid="shield" className={cx('absolute inset-x-0 top-0', youtube ? 'h-full' : 'h-[22%]')} />
      {youtube && (
        <div className="absolute inset-x-0 bottom-0 flex items-center justify-center gap-1 bg-gradient-to-t from-black/80 to-transparent p-1">
          <Ctl label={t('Lecture')} onClick={() => cmd('playVideo')}><Play className="h-5 w-5" aria-hidden /></Ctl>
          <Ctl label={t('Pause')} onClick={() => cmd('pauseVideo')}><Pause className="h-5 w-5" aria-hidden /></Ctl>
          <Ctl label={t('Revenir au direct')} onClick={() => cmd('seekTo', [1e9, true])}><RotateCw className="h-5 w-5" aria-hidden /></Ctl>
          <Ctl label={muted ? t('Activer le son') : t('Couper le son')} onClick={() => { cmd(muted ? 'unMute' : 'mute'); setMuted(!muted); }}>
            {muted ? <VolumeX className="h-5 w-5" aria-hidden /> : <Volume2 className="h-5 w-5" aria-hidden />}
          </Ctl>
          <Ctl label={t('Plein écran')} onClick={full}><Maximize className="h-5 w-5" aria-hidden /></Ctl>
        </div>
      )}
      {overlay}
    </div>
  );
}

/**
 * Lecteur vidéo du direct. Flux HLS et fichiers : commandes EVENT509 (retour en arrière dans le direct, qualité, vitesse, sous-titres,
 * image dans l'image, mode cinéma, plein écran, raccourcis clavier). YouTube, Vimeo, Facebook et Twitch : voir EmbedPlayer.
 */
export function LivePlayer({ source, title, live, wide, onWide, overlay }: { source: Exclude<VideoSource, { kind: 'external' }>; title: string; live: boolean; wide: boolean; onWide: () => void; overlay?: ReactNode }) {
  if (source.kind === 'embed') return <EmbedPlayer source={source} title={title} overlay={overlay} />;
  return <NativePlayer source={source} title={title} live={live} wide={wide} onWide={onWide} overlay={overlay} />;
}

function NativePlayer({ source, title, live, wide, onWide, overlay }: { source: { kind: 'hls' | 'file'; url: string }; title: string; live: boolean; wide: boolean; onWide: () => void; overlay?: ReactNode }) {
  const { t } = useApp();
  const box = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const hls = useRef<Hls | null>(null);
  const [playing, setPlaying] = useState(false);
  const [waiting, setWaiting] = useState(true);
  const [broken, setBroken] = useState(false);
  const [muted, setMuted] = useState(false);
  const [needSound, setNeedSound] = useState(false);
  const [volume, setVolume] = useState(1);
  const [time, setTime] = useState({ now: 0, start: 0, end: 0 });
  const [behind, setBehind] = useState(0);
  const [full, setFull] = useState(false);
  const [shown, setShown] = useState(true);
  const [menu, setMenu] = useState<null | 'root' | 'quality' | 'speed' | 'subs'>(null);
  const [levels, setLevels] = useState<{ i: number; h: number }[]>([]);
  const [level, setLevel] = useState(-1); // -1 : automatique
  const [autoH, setAutoH] = useState(0);
  const [subs, setSubs] = useState<{ i: number; label: string }[]>([]);
  const [sub, setSub] = useState(-1);
  const [rate, setRate] = useState(1);
  const [jump, setJump] = useState<{ side: 'l' | 'r'; n: number } | null>(null);
  const hideAt = useRef<ReturnType<typeof setTimeout>>();
  const lastTap = useRef({ at: 0, x: 0 });
  const tapTimer = useRef<ReturnType<typeof setTimeout>>();

  // Chargement du flux ; un direct qui n'a pas encore commencé ou qui coupe est réessayé tout seul
  useEffect(() => {
    const v = video.current!;
    let stop = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const start = () => {
      v.play().catch((e: DOMException) => {
        // Le navigateur refuse le son sans geste : on démarre muet, avec un bouton « Activer le son »
        if (stop || e.name !== 'NotAllowedError') return;
        v.muted = true;
        setNeedSound(true);
        v.play().catch(() => setWaiting(false));
      });
    };
    const again = (fn: () => void) => { setBroken(true); clearTimeout(retry); retry = setTimeout(() => !stop && fn(), 4000); };
    const onError = () => { if (!hls.current) again(() => { v.src = source.url; start(); }); };
    v.addEventListener('error', onError);
    if (source.kind === 'file') {
      v.src = source.url;
      start();
    } else
      void import('hls.js').then(({ default: HlsLib }) => {
        if (stop) return;
        if (!HlsLib.isSupported()) {
          v.src = source.url; // iPhone ancien : le système lit le HLS lui-même
          return start();
        }
        // enableWorker : la politique de sécurité interdit les scripts créés à la volée
        const p = new HlsLib({ enableWorker: false, capLevelToPlayerSize: true, backBufferLength: 90 });
        hls.current = p;
        p.on(HlsLib.Events.MANIFEST_PARSED, (_, d) => {
          setLevels(d.levels.map((l, i) => ({ i, h: l.height })).filter((l) => l.h).sort((a, b) => b.h - a.h));
          start();
        });
        p.on(HlsLib.Events.LEVEL_SWITCHED, (_, d) => setAutoH(p.levels[d.level]?.height ?? 0));
        p.on(HlsLib.Events.SUBTITLE_TRACKS_UPDATED, (_, d) => setSubs(d.subtitleTracks.map((s, i) => ({ i, label: s.name || s.lang || String(i + 1) }))));
        p.on(HlsLib.Events.FRAG_BUFFERED, () => setBroken(false));
        p.on(HlsLib.Events.ERROR, (_, d) => {
          if (!d.fatal) return;
          if (d.type === HlsLib.ErrorTypes.MEDIA_ERROR) p.recoverMediaError();
          else again(() => { p.loadSource(source.url); p.startLoad(); });
        });
        p.loadSource(source.url);
        p.attachMedia(v);
      }).catch(() => again(start));
    return () => {
      stop = true;
      clearTimeout(retry);
      v.removeEventListener('error', onError);
      hls.current?.destroy();
      hls.current = null;
      v.removeAttribute('src');
      v.load();
    };
  }, [source.kind, source.url]);

  const liveEdge = useCallback(() => {
    const v = video.current!;
    return hls.current?.liveSyncPosition ?? (v.seekable.length ? v.seekable.end(v.seekable.length - 1) : v.duration || 0);
  }, []);
  const sync = () => {
    const v = video.current;
    if (!v) return;
    const s = v.seekable;
    const from = s.length ? s.start(0) : 0;
    const to = live ? liveEdge() : Number.isFinite(v.duration) ? v.duration : s.length ? s.end(s.length - 1) : 0;
    setTime({ now: v.currentTime, start: live ? from : 0, end: to });
    setBehind(live ? Math.max(0, to - v.currentTime) : 0);
  };

  const wake = useCallback(() => {
    setShown(true);
    clearTimeout(hideAt.current);
    hideAt.current = setTimeout(() => setShown(false), 3500);
  }, []);
  useEffect(() => () => { clearTimeout(hideAt.current); clearTimeout(tapTimer.current); }, []);
  useEffect(() => {
    const f = () => setFull(document.fullscreenElement === box.current);
    document.addEventListener('fullscreenchange', f);
    return () => document.removeEventListener('fullscreenchange', f);
  }, []);
  useEffect(() => {
    if ('mediaSession' in navigator && 'MediaMetadata' in window) navigator.mediaSession.metadata = new MediaMetadata({ title, artist: 'EVENT509' });
  }, [title]);

  const toggle = () => {
    const v = video.current!;
    if (v.paused) void v.play().catch(() => {}); else v.pause();
  };
  const seek = (to: number) => {
    const v = video.current!;
    v.currentTime = Math.min(Math.max(to, live && v.seekable.length ? v.seekable.start(0) : 0), live ? liveEdge() : v.duration || to);
    sync();
  };
  const skip = (d: number) => {
    seek(video.current!.currentTime + d);
    setJump((j) => ({ side: d < 0 ? 'l' : 'r', n: (j?.n ?? 0) + 1 }));
    setTimeout(() => setJump(null), 500);
  };
  const toLive = () => { seek(liveEdge()); video.current!.playbackRate = 1; setRate(1); void video.current!.play().catch(() => {}); };
  const sound = (vol: number) => {
    const v = video.current!;
    v.volume = vol;
    v.muted = vol === 0;
    setNeedSound(false);
  };
  const mute = () => { const v = video.current!; v.muted = !v.muted; if (!v.muted && v.volume === 0) v.volume = 0.5; setNeedSound(false); };
  const fullscreen = () => {
    const el = box.current as Full;
    if (document.fullscreenElement) void document.exitFullscreen();
    else if (el.requestFullscreen) void el.requestFullscreen().then(() => (screen.orientation as unknown as { lock?: (o: string) => Promise<void> }).lock?.('landscape')).catch(() => {});
    else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
    else (video.current as IosVideo).webkitEnterFullscreen?.();
  };
  const canPip = typeof document !== 'undefined' && document.pictureInPictureEnabled;
  const pip = () => void (document.pictureInPictureElement ? document.exitPictureInPicture() : video.current!.requestPictureInPicture()).catch(() => {});
  const pickLevel = (i: number) => { if (hls.current) hls.current.nextLevel = i; setLevel(i); setMenu(null); };
  const pickRate = (r: number) => { video.current!.playbackRate = r; setRate(r); setMenu(null); };
  const pickSub = (i: number) => { if (hls.current) { hls.current.subtitleTrack = i; hls.current.subtitleDisplay = i >= 0; } setSub(i); setMenu(null); };

  const keys = (e: KeyboardEvent) => {
    const el = e.target as HTMLElement;
    if (e.ctrlKey || e.metaKey || e.altKey || el.closest('[role=menu]')) return;
    // Espace sur un bouton : le bouton ; flèches sur un curseur : le curseur
    if ((e.key === ' ' && el.tagName === 'BUTTON') || (el.tagName === 'INPUT' && e.key.startsWith('Arrow'))) return;
    const v = video.current!;
    const map: Record<string, () => void> = {
      ' ': toggle, k: toggle, j: () => skip(-10), l: () => skip(10), ArrowLeft: () => skip(-5), ArrowRight: () => skip(5),
      ArrowUp: () => sound(Math.min(1, v.volume + 0.1)), ArrowDown: () => sound(Math.max(0, v.volume - 0.1)), m: mute, f: fullscreen, t: onWide, ...(canPip ? { p: pip } : {}),
    };
    const fn = map[e.key.length === 1 ? e.key.toLowerCase() : e.key];
    if (fn) { e.preventDefault(); fn(); wake(); }
  };
  /** Souris : un clic met en pause. Doigt : un toucher montre les commandes, deux touchers reculent ou avancent de 10 s. */
  const tap = (e: React.PointerEvent) => {
    if (e.pointerType === 'mouse') { if (e.button === 0) toggle(); return; }
    const r = box.current!.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width;
    const twice = e.timeStamp - lastTap.current.at < 300 && Math.abs(x - lastTap.current.x) < 0.2;
    lastTap.current = { at: e.timeStamp, x };
    clearTimeout(tapTimer.current);
    if (twice && (x < 0.35 || x > 0.65)) return skip(x < 0.35 ? -10 : 10);
    tapTimer.current = setTimeout(() => (shown ? setShown(false) : wake()), 300);
  };

  const visible = shown || !playing || !!menu;
  const atEdge = live && behind < 12;
  const span = Math.max(0.1, time.end - time.start);
  const canSeek = time.end - time.start > (live ? 30 : 1);
  const qualityLabel = level === -1 ? `${t('Automatique')}${autoH ? ` (${autoH}p)` : ''}` : `${levels.find((l) => l.i === level)?.h ?? ''}p`;
  const item = 'flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm font-semibold hover:bg-white/10 focus-visible:outline-white';
  const choice = (key: string | number, label: string, on: boolean, fn: () => void) => (
    <button key={key} type="button" role="menuitemradio" aria-checked={on} onClick={fn} className={item}><Check className={cx('h-4 w-4', !on && 'opacity-0')} aria-hidden /> {label}</button>
  );

  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      ref={box}
      role="region"
      aria-label={t('Lecteur vidéo')}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      onKeyDown={keys}
      onPointerMove={(e) => e.pointerType === 'mouse' && wake()}
      onPointerLeave={(e) => e.pointerType === 'mouse' && setShown(false)}
      onFocus={wake}
      className={cx('group relative w-full select-none overflow-hidden bg-black text-white outline-none focus-visible:ring-2 focus-visible:ring-white', full ? 'h-full' : 'aspect-video lg:rounded-3xl', !visible && 'cursor-none')}
    >
      {/* eslint-disable-next-line jsx-a11y/media-has-caption -- les sous-titres viennent du flux quand il en a */}
      <video
        ref={video}
        playsInline
        className="absolute inset-0 h-full w-full object-contain"
        onPlay={() => { setPlaying(true); wake(); }}
        onPause={() => setPlaying(false)}
        onPlaying={() => { setWaiting(false); setBroken(false); }}
        onWaiting={() => setWaiting(true)}
        onCanPlay={() => setWaiting(false)}
        onTimeUpdate={sync}
        onProgress={sync}
        onVolumeChange={(e) => { setMuted(e.currentTarget.muted); setVolume(e.currentTarget.volume); }}
      />
      <div className="absolute inset-0" style={{ touchAction: 'manipulation' }} onPointerUp={tap} onDoubleClick={(e) => (e.nativeEvent as PointerEvent).pointerType === 'mouse' && fullscreen()} aria-hidden />
      {overlay}

      {jump && (
        <span aria-hidden className={cx('pointer-events-none absolute inset-y-0 grid w-1/3 place-items-center bg-white/10', jump.side === 'l' ? 'left-0 rounded-r-full' : 'right-0 rounded-l-full')}>
          <span className="flex items-center gap-1 text-sm font-bold">{jump.side === 'l' ? <RotateCcw className="h-5 w-5" /> : <RotateCw className="h-5 w-5" />} {jump.n * 10} s</span>
        </span>
      )}

      {(waiting || broken) && (
        <div role="status" className="pointer-events-none absolute inset-0 grid place-items-center bg-black/30">
          <div className="flex flex-col items-center gap-3 px-6 text-center">
            <Loader2 className="h-10 w-10 animate-spin" aria-hidden />
            {broken ? <p className="max-w-xs text-sm font-semibold">{t('La vidéo n’arrive pas encore. Nouvel essai automatique…')}</p> : <span className="sr-only">{t('Chargement de la vidéo')}</span>}
          </div>
        </div>
      )}
      {!playing && !waiting && !broken && (
        <button type="button" onClick={toggle} aria-label={t('Lire')} className="absolute left-1/2 top-1/2 grid h-20 w-20 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-brand-grad shadow-float transition hover:scale-105"><Play className="ml-1 h-9 w-9 fill-white" aria-hidden /></button>
      )}
      {needSound && playing && (
        <button type="button" onClick={mute} className="absolute left-4 top-4 flex h-11 items-center gap-2 rounded-full bg-white px-5 text-sm font-bold text-[#0a0820] shadow-lg"><VolumeX className="h-4 w-4" aria-hidden /> {t('Activer le son')}</button>
      )}

      <div className={cx('absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 via-black/45 to-transparent px-2 pb-1 pt-12 transition-opacity duration-200 sm:px-4 sm:pb-2', visible ? 'opacity-100' : 'pointer-events-none opacity-0 focus-within:pointer-events-auto focus-within:opacity-100')}>
        {canSeek && (
          <input
            type="range" min={time.start} max={time.end} step="any" value={Math.min(time.now, time.end)}
            onChange={(e) => seek(Number(e.target.value))}
            aria-label={t('Position dans la vidéo')}
            aria-valuetext={live ? (atEdge ? t('En direct') : `-${clock(behind)}`) : clock(time.now)}
            className="live-range mx-2 mb-1 block w-[calc(100%-1rem)]"
            style={{ '--p': `${(Math.min(1, (time.now - time.start) / span)) * 100}%` } as React.CSSProperties}
          />
        )}
        <div className="flex items-center">
          <Ctl label={playing ? t('Mettre en pause') : t('Lire')} onClick={toggle}>{playing ? <Pause className="h-6 w-6 fill-white" aria-hidden /> : <Play className="h-6 w-6 fill-white" aria-hidden />}</Ctl>
          {canSeek && <Ctl label={t('Reculer de 10 secondes')} onClick={() => skip(-10)} className="hidden sm:grid"><RotateCcw className="h-5 w-5" aria-hidden /></Ctl>}
          {canSeek && !atEdge && <Ctl label={t('Avancer de 10 secondes')} onClick={() => skip(10)} className="hidden sm:grid"><RotateCw className="h-5 w-5" aria-hidden /></Ctl>}
          <Ctl label={muted ? t('Activer le son') : t('Couper le son')} onClick={mute}>{muted ? <VolumeX className="h-5 w-5" aria-hidden /> : volume < 0.5 ? <Volume1 className="h-5 w-5" aria-hidden /> : <Volume2 className="h-5 w-5" aria-hidden />}</Ctl>
          <input type="range" min={0} max={1} step={0.05} value={muted ? 0 : volume} onChange={(e) => sound(Number(e.target.value))} aria-label={t('Volume')} className="live-range mr-2 hidden w-20 sm:block" style={{ '--p': `${(muted ? 0 : volume) * 100}%` } as React.CSSProperties} />
          {live ? (
            <button type="button" onClick={() => !atEdge && toLive()} aria-disabled={atEdge} className={cx('flex h-11 items-center gap-2 rounded-full px-3 text-xs font-bold tabular-nums', !atEdge && 'hover:bg-white/15')}>
              <span aria-hidden className={cx('h-2 w-2 rounded-full', atEdge ? 'bg-red-500' : 'bg-white/50')} /> {atEdge ? t('En direct') : `${t('Revenir au direct')} (-${clock(behind)})`}
            </button>
          ) : <span className="px-2 text-xs font-semibold tabular-nums">{clock(time.now)} / {clock(time.end)}</span>}
          <span className="flex-1" />
          <Ctl label={t('Réglages')} on={!!menu} onClick={() => setMenu(menu ? null : 'root')}><Settings className="h-5 w-5" aria-hidden /></Ctl>
          {canPip && <Ctl label={t('Image dans l’image')} onClick={pip} className="hidden sm:grid"><PictureInPicture2 className="h-5 w-5" aria-hidden /></Ctl>}
          {!full && <Ctl label={wide ? t('Vue normale') : t('Mode cinéma')} on={wide} onClick={onWide} className="hidden lg:grid"><RectangleHorizontal className="h-5 w-5" aria-hidden /></Ctl>}
          <Ctl label={full ? t('Quitter le plein écran') : t('Plein écran')} onClick={fullscreen}>{full ? <Minimize className="h-5 w-5" aria-hidden /> : <Maximize className="h-5 w-5" aria-hidden />}</Ctl>
        </div>
      </div>

      {menu && (
        <div role="menu" tabIndex={-1} aria-label={t('Réglages')} onKeyDown={(e) => e.key === 'Escape' && setMenu(null)} className="absolute bottom-16 right-2 max-h-[70%] w-64 overflow-y-auto rounded-2xl bg-[#11101e]/95 p-2 shadow-2xl sm:right-4">
          {menu === 'root' ? (
            <>
              {levels.length > 1 && <button type="button" role="menuitem" className={item} onClick={() => setMenu('quality')}><span className="flex-1">{t('Qualité')}</span><span className="text-white/70">{qualityLabel}</span></button>}
              <button type="button" role="menuitem" className={item} onClick={() => setMenu('speed')}><span className="flex-1">{t('Vitesse')}</span><span className="text-white/70">{rate === 1 ? t('Normale') : `×${rate}`}</span></button>
              {subs.length > 0 && <button type="button" role="menuitem" className={item} onClick={() => setMenu('subs')}><span className="flex-1">{t('Sous-titres')}</span><span className="text-white/70">{subs.find((s) => s.i === sub)?.label ?? t('Désactivés')}</span></button>}
              {canPip && <button type="button" role="menuitem" className={cx(item, 'sm:hidden')} onClick={() => { setMenu(null); pip(); }}>{t('Image dans l’image')}</button>}
            </>
          ) : (
            <>
              <button type="button" role="menuitem" className={cx(item, 'text-white/70')} onClick={() => setMenu('root')}><ArrowLeft className="h-4 w-4" aria-hidden /> {menu === 'quality' ? t('Qualité') : menu === 'speed' ? t('Vitesse') : t('Sous-titres')}</button>
              {menu === 'quality' && [
                choice('auto', `${t('Automatique')}${level === -1 && autoH ? ` (${autoH}p)` : ''}`, level === -1, () => pickLevel(-1)),
                ...levels.map((l, i) => choice(l.i, i === levels.length - 1 ? `${l.h}p · ${t('Économie de données')}` : `${l.h}p`, level === l.i, () => pickLevel(l.i))),
              ]}
              {menu === 'speed' && SPEEDS.map((r) => choice(r, r === 1 ? t('Normale') : `×${r}`, rate === r, () => pickRate(r)))}
              {menu === 'subs' && [choice('none', t('Désactivés'), sub === -1, () => pickSub(-1)), ...subs.map((s) => choice(s.i, s.label, sub === s.i, () => pickSub(s.i)))]}
            </>
          )}
        </div>
      )}
    </div>
  );
}
