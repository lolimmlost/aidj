import { useEffect } from 'react';
import { useRouter } from '@tanstack/react-router';
import { labLog } from '@/lib/dj-lab/log';

/**
 * Where an in-app page change spends its time, logged to the page log (`nav` lines in the
 * server log). Diagnostic for slow taps on phones (album tiles took ~3 s on an iPhone but
 * ~0.5 s in a throttled desktop browser).
 *
 *   tap      last pointerdown → router starts navigating (tap delay, preload, click handlers)
 *   resolve  navigating → route matched and loaded (route chunks, beforeLoad)
 *   render   → new page committed
 *   paint    → first frame after the commit
 *   vt       → the page view transition finished (the old screen is frozen until it starts)
 *   fetches  requests started in the 5 s after the tap: count, last end, the slowest one
 */
export function useNavTiming() {
  const router = useRouter();
  useEffect(() => {
    let lastDown = 0;
    const onDown = () => { lastDown = performance.now(); };
    window.addEventListener('pointerdown', onDown, { capture: true, passive: true });

    // Time each page view transition (the router starts them for path changes)
    const doc = document as unknown as { startViewTransition?: (...a: unknown[]) => { finished: Promise<void> } };
    const original = doc.startViewTransition?.bind(doc);
    let vtStart = 0;
    let vtEnd: Promise<number> | null = null;
    if (original) {
      doc.startViewTransition = (...a: unknown[]) => {
        const vt = original(...a);
        vtStart = performance.now();
        vtEnd = vt.finished.then(() => performance.now(), () => performance.now());
        return vt;
      };
    }

    const timers = new Set<number>();
    let nav: { t0: number; tap: number | null; from: string; to: string; resolved?: number } | null = null;
    const ms = (n: number) => Math.round(n);

    const unsubs = [
      router.subscribe('onBeforeNavigate', (e) => {
        if (!e.pathChanged) return;
        // The resource-timing buffer holds ~250 entries and a long-lived page fills it with
        // covers; start each navigation with an empty one so its requests are recorded
        performance.clearResourceTimings?.();
        const t0 = performance.now();
        nav = {
          t0,
          tap: lastDown && t0 - lastDown < 2000 ? t0 - lastDown : null,
          from: e.fromLocation?.pathname ?? '',
          to: e.toLocation.pathname,
        };
        vtEnd = null;
      }),
      router.subscribe('onResolved', (e) => {
        if (nav && e.pathChanged) nav.resolved = performance.now();
      }),
      router.subscribe('onRendered', (e) => {
        if (!nav || !e.pathChanged) return;
        const n = nav;
        nav = null;
        const rendered = performance.now();
        requestAnimationFrame(() => requestAnimationFrame(() => {
          const painted = performance.now();
          const vtPromise = vtEnd && vtStart >= n.t0 ? vtEnd : Promise.resolve(null);
          // Wait for the page's own requests, then log once
          const timer = window.setTimeout(() => {
            timers.delete(timer);
            void vtPromise.then((vtDone) => {
              const since = n.t0 - (n.tap ?? 0);
              const res = (performance.getEntriesByType('resource') as PerformanceResourceTiming[])
                .filter((r) => r.startTime >= since - 50 && r.startTime < since + 5000);
              const slowest = res.reduce<PerformanceResourceTiming | null>((a, r) => (!a || r.duration > a.duration ? r : a), null);
              labLog('nav', {
                from: n.from,
                to: n.to,
                tap: n.tap == null ? null : ms(n.tap),
                resolve: n.resolved ? ms(n.resolved - n.t0) : null,
                render: ms(rendered - n.t0),
                paint: ms(painted - n.t0),
                vt: vtDone ? ms(vtDone - n.t0) : null,
                fetches: res.length,
                lastFetchEnd: res.length ? ms(Math.max(...res.map((r) => r.responseEnd)) - n.t0) : null,
                slowest: slowest ? `${ms(slowest.duration)} ms ${new URL(slowest.name, location.href).pathname.slice(0, 80)}` : null,
              });
            });
          }, 5000);
          timers.add(timer);
        }));
      }),
    ];

    return () => {
      window.removeEventListener('pointerdown', onDown, { capture: true });
      unsubs.forEach((u) => u());
      if (original) doc.startViewTransition = original;
      timers.forEach((t) => window.clearTimeout(t));
    };
  }, [router]);
}
