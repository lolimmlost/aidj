/**
 * After the last change of a sitting (Admin > Fix tags): one reconciliation for ids that were missed, then AudioMuse,
 * so "More like this" knows the moved and new songs.
 */
import { refreshAudioMuse } from './audiomuse';
import { getReconciliationManager } from './library-reconciliation';

export async function catchUp(scanIsDone: () => Promise<void>, pause = 60_000): Promise<void> {
  const manager = getReconciliationManager();
  try {
    // One that was already running may have looked before the last song moved.
    for (let i = 0; manager.getStatus().isRunning && i < 60; i++) await new Promise((r) => setTimeout(r, pause));
    await scanIsDone();
    await manager.triggerNow();
  } catch (e) {
    console.error('[catch-up] the reconciliation did not run; the next one is on its schedule:', e);
  }
  try {
    await scanIsDone(); // the reconciliation may have started one
    const audioMuse = await refreshAudioMuse();
    if (audioMuse !== 'off') console.log(`[catch-up] AudioMuse analysis: ${audioMuse}`);
  } catch (e) {
    console.error('[catch-up] AudioMuse:', e);
  }
}
