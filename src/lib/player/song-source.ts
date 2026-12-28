/** Who put a song in the queue. None: it is one of the list you played. */
export type SongSource = 'next' | 'queue' | 'drip' | 'ai' | 'autoplay';

/** Where the store keeps that, per song id. */
interface Tags {
  userQueuedSongIds: Record<string, 'next' | 'end' | 'now'>;
  aiQueuedSongIds: Set<string>;
  aiDripSongIds: Set<string>;
  autoplayQueuedSongIds: Set<string>;
}

export function songSource(id: string, st: { [K in keyof Tags]?: K extends 'userQueuedSongIds' ? Record<string, string> : Tags[K] }): SongSource | undefined {
  const user = st.userQueuedSongIds?.[id];
  if (user === 'next') return 'next';
  if (user === 'end') return 'queue';
  if (st.aiDripSongIds?.has(id)) return 'drip';
  if (st.aiQueuedSongIds?.has(id)) return 'ai';
  if (st.autoplayQueuedSongIds?.has(id)) return 'autoplay';
  return undefined;
}

/** `st`'s tags with those that came with these songs: from the iPhone's player, the server or another device. */
export function withSources(songs: Array<{ id: string; source?: string }>, st: Partial<Tags>): Tags {
  const from = (...kinds: SongSource[]) => songs.filter((x) => kinds.includes(x.source as SongSource)).map((x) => x.id);
  const yours: Tags['userQueuedSongIds'] = { ...st.userQueuedSongIds };
  for (const id of from('queue')) yours[id] = 'end';
  for (const id of from('next')) yours[id] = 'next';
  return {
    userQueuedSongIds: yours,
    aiQueuedSongIds: new Set([...(st.aiQueuedSongIds ?? []), ...from('ai', 'drip')]),
    aiDripSongIds: new Set([...(st.aiDripSongIds ?? []), ...from('drip')]),
    autoplayQueuedSongIds: new Set([...(st.autoplayQueuedSongIds ?? []), ...from('autoplay')]),
  };
}
