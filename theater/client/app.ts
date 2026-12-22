// Activity page: a muted video that follows the bot's audio position.
import { DiscordSDK } from '@discord/embedded-app-sdk';

interface State {
  online: boolean;
  track: { id: string; title: string; duration: number | null; video: boolean; thumb: boolean } | null;
  position_ms: number;
  paused: boolean;
  queue: Array<{ title: string; duration: number | null }>;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const video = $<HTMLVideoElement>('video');
const params = new URLSearchParams(location.search);
const appId = /^(\d+)\.discordsays\.com$/.exec(location.hostname)?.[1];
let key = params.get('custom_id');
let state: State | null = null;
let receivedAt = 0;
let failedTrack: string | null = null;
let retry = 0;

const position = () => (state ? (state.position_ms + (state.paused ? 0 : performance.now() - receivedAt)) / 1000 : 0);
const clock = (s: number) => {
  const t = Math.max(0, Math.floor(s));
  const h = Math.floor(t / 3600);
  const mm = Math.floor((t % 3600) / 60);
  return `${h ? `${h}:${String(mm).padStart(2, '0')}` : mm}:${String(t % 60).padStart(2, '0')}`;
};

function notice(title: string | null, body = ''): void {
  $('notice').hidden = title === null;
  $('notice-title').textContent = title ?? '';
  $('notice-body').textContent = body;
}

function setSrc(el: HTMLImageElement | HTMLVideoElement, src: string | null): void {
  if ((el.getAttribute('src') ?? null) === src) return;
  if (src === null) el.removeAttribute('src');
  else el.setAttribute('src', src);
  if (el instanceof HTMLVideoElement) el.load();
}

function render(): void {
  const t = state?.track ?? null;
  document.body.classList.toggle('paused', !!state?.paused);
  const showVideo = !!t?.video && failedTrack !== t.id;
  setSrc(video, showVideo ? `/video/${t!.id}` : null);
  video.hidden = !showVideo;
  const cover = t?.thumb && !showVideo ? `/thumb/${t.id}` : null;
  for (const id of ['cover', 'cover-bg']) {
    setSrc($<HTMLImageElement>(id), cover);
    $(id).hidden = !cover;
  }
  $('bar').hidden = !t;
  if (!t) return notice(state?.online ? '目前沒有播放中的歌曲' : 'MuseCord 目前沒有連線', '在 Discord 點歌後，畫面會自動出現在這裡。');
  notice(null);
  $('title').textContent = `${state!.paused ? '⏸ ' : ''}${t.title}`;
  const next = state!.queue[0];
  $('next').hidden = !next;
  if (next) $('next').textContent = `接下來：${next.title}${state!.queue.length > 1 ? `（還有 ${state!.queue.length - 1} 首）` : ''}`;
}

/** Small gaps are closed by nudging the speed (the video is silent); large ones by seeking. */
function follow(): void {
  const t = state?.track;
  if (!t) return;
  const target = position();
  const dur = t.duration ?? 0;
  $('time').textContent = dur ? `${clock(Math.min(target, dur))} / ${clock(dur)}` : clock(target);
  $('fill').style.width = dur ? `${Math.min(100, (target / dur) * 100)}%` : '0';
  if (video.hidden || video.readyState < 1) return;
  if (state!.paused) {
    if (!video.paused) video.pause();
    if (!video.seeking && Math.abs(video.currentTime - target) > 0.25) video.currentTime = target;
    return;
  }
  if (target >= video.duration) return;
  if (video.paused) void video.play().catch(() => undefined);
  if (video.seeking) return;
  const drift = video.currentTime - target;
  if (Math.abs(drift) > 1) {
    video.currentTime = target + 0.3;
    video.playbackRate = 1;
  } else video.playbackRate = Math.abs(drift) < 0.06 ? 1 : 1 - Math.max(-0.12, Math.min(0.12, drift * 0.4));
}

function connect(instance: string | null): void {
  const q = new URLSearchParams();
  if (key) q.set('key', key);
  if (instance) q.set('instance', instance);
  const ws = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/ws?${q}`);
  const ping = setInterval(() => ws.readyState === 1 && ws.send('ping'), 30_000);
  ws.onmessage = (e) => {
    if (typeof e.data !== 'string' || e.data === 'pong') return;
    const m = JSON.parse(e.data);
    if (m.t !== 'state') return;
    retry = 0;
    if (m.track?.id !== state?.track?.id) wake();
    state = m;
    receivedAt = performance.now();
    render();
    follow();
  };
  ws.onclose = (e) => {
    clearInterval(ping);
    if (e.code === 4003) {
      state = null;
      render();
      return notice('請從 bot 的連結開啟', '在 Discord 點歌後，點 bot 回覆裡的「一起看畫面」連結。');
    }
    if (e.code === 4008) return notice('觀看人數已滿', '請稍後再試。');
    // Keep the picture running through a short outage; the clock still ticks locally.
    setTimeout(() => connect(instance), Math.min(15_000, 1000 * 2 ** retry++));
  };
}

video.addEventListener('error', () => {
  if (!state?.track || !video.getAttribute('src')) return;
  failedTrack = state.track.id;
  render();
});
for (const id of ['cover', 'cover-bg']) $(id).addEventListener('error', () => ($(id).hidden = true));

let idle: ReturnType<typeof setTimeout>;
function wake(): void {
  document.body.classList.remove('quiet');
  clearTimeout(idle);
  idle = setTimeout(() => document.body.classList.add('quiet'), 4000);
}
for (const ev of ['pointermove', 'pointerdown', 'keydown']) addEventListener(ev, wake);
wake();
setInterval(follow, 500);

if (appId && params.has('frame_id')) {
  const sdk = new DiscordSDK(appId);
  key = sdk.customId ?? key;
  void sdk.ready();
  connect(sdk.instanceId);
} else connect(params.get('instance_id'));
