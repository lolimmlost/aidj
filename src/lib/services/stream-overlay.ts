/**
 * What the DJ Lab plays, for a picture in a live stream. OBS shows the overlay in a browser of its own that isn't
 * signed in, so its address carries a key: whoever has it sees the song that plays and the next one, nothing else.
 * The song is only kept in memory; the keys are in a file on the app's persistent mount.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface OverlaySong { title: string; artist: string }
export interface OverlayState { now: OverlaySong; next?: OverlaySong; bpm?: number }

/** The Lab says it again every 20 s: without that for this long, the set is over. */
export const STALE_MS = 90_000;
const file = () => process.env.STREAM_OVERLAY_FILE || '/storage/stream-overlay.json';

const playing = new Map<string, { state: OverlayState; at: number }>();
let keys: Promise<Record<string, string>> | null = null;

function load() {
  keys ??= readFile(file(), 'utf8').then(
    (s) => JSON.parse(s) as Record<string, string>,
    (e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return {};
      // not as if there were none: a new key would end the link that is in use
      keys = null;
      throw e;
    },
  );
  return keys;
}

/** This person's key. `fresh`: another one, and the old address stops working. */
export async function overlayKey(userId: string, fresh = false): Promise<string> {
  const all = await load();
  if (all[userId] && !fresh) return all[userId];
  const next = { ...all, [userId]: randomBytes(18).toString('base64url') };
  await mkdir(dirname(file()), { recursive: true });
  await writeFile(`${file()}.tmp`, JSON.stringify(next), { mode: 0o600 });
  await rename(`${file()}.tmp`, file());
  keys = Promise.resolve(next);
  return next[userId];
}

const text = (v: unknown) => (typeof v === 'string' ? v.slice(0, 200) : '');
const song = (v: unknown): OverlaySong | undefined => {
  const s = v as { title?: unknown; artist?: unknown } | null | undefined;
  return s && text(s.title) ? { title: text(s.title), artist: text(s.artist) } : undefined;
};

/** Without a song, nothing plays any more. */
export function setOverlay(userId: string, body: unknown, at = Date.now()) {
  const b = (body ?? {}) as { now?: unknown; next?: unknown; bpm?: unknown };
  const now = song(b.now);
  if (!now) return void playing.delete(userId);
  playing.set(userId, { at, state: { now, next: song(b.next), bpm: typeof b.bpm === 'number' && b.bpm > 0 && b.bpm < 400 ? Math.round(b.bpm) : undefined } });
}

/** Undefined: no such key. Null: nothing plays. */
export async function overlayFor(key: string, at = Date.now()): Promise<OverlayState | null | undefined> {
  const user = Object.entries(await load()).find(([, k]) => k === key)?.[0];
  if (!user) return undefined;
  const p = playing.get(user);
  return p && at - p.at < STALE_MS ? p.state : null;
}

/** Tests only. */
export function __resetOverlayForTests() {
  playing.clear();
  keys = null;
}

/** 1920 x 1080 and see-through, as OBS wants it. It asks with the key it was opened with, and keeps the last song while the server is away. */
export const OVERLAY_PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Now playing</title><style>
*{box-sizing:border-box;margin:0}html{overflow:hidden;background:transparent}
body{position:absolute;left:0;top:0;width:1920px;height:1080px;overflow:hidden;transform-origin:0 0;color:#fff8ec;font-family:Bahnschrift,"Avenir Next Condensed","Arial Narrow",sans-serif;font-variant-numeric:tabular-nums}
#card{position:absolute;left:58px;bottom:44px;max-width:1100px;padding:20px 30px;border-radius:10px;border-left:8px solid #ffb02e;background:rgba(20,16,15,.82);opacity:0;transform:translateY(20px);transition:opacity .4s,transform .4s}
#card.on{opacity:1;transform:none}#card>*{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#title{font-size:52px;font-weight:700;line-height:1.15}#artist{font-size:32px;color:#d9c9b4}#next{margin-top:10px;font-size:26px;color:#ffb02e}#next:empty{display:none}
</style></head><body><div id="card"><div id="title"></div><div id="artist"></div><div id="next"></div></div><script>
const $=id=>document.getElementById(id),fit=()=>{document.body.style.transform='scale('+Math.min(innerWidth/1920,innerHeight/1080)+')'};fit();addEventListener('resize',fit);
const line=s=>s.artist?s.title+' \\u2013 '+s.artist:s.title;let was='';
function show(d){const key=d?line(d.now):'';const fill=()=>{if(!d)return;$('title').textContent=d.now.title;$('artist').textContent=d.now.artist+(d.bpm?(d.now.artist?' \\u00b7 ':'')+d.bpm+' BPM':'');$('next').textContent=d.next?'Next: '+line(d.next):''};
if(key===was)return fill();was=key;$('card').classList.remove('on');if(d)setTimeout(()=>{fill();$('card').classList.add('on')},450)}
async function ask(){try{const u=new URL(location.href);u.searchParams.set('data','1');const r=await fetch(u,{cache:'no-store'});if(r.ok)show((await r.json()).data);else if(r.status===404)show(null)}catch{}setTimeout(ask,2000)}ask();
</script></body></html>`;
