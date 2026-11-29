/**
 * Discovery Settings: how background discovery finds new music (on / off, how often, how many,
 * how many of your artists seed it), plus what it has done so far. Built from the Settings blocks,
 * so it is a grouped glass list in the glass design and a card in the classic one, and every change
 * saves at once.
 */
import { useEffect, useState } from 'react';
import { AlertCircle, Radar } from 'lucide-react';
import { useDiscoverySuggestionsStore } from '@/lib/stores/discovery-suggestions';
import {
  SettingsBlock,
  SettingsSection,
  SettingsSliderRow,
  SettingsSwitchRow,
  useSettingsLook,
} from '@/components/settings/settings-ui';
import { cn } from '@/lib/utils';

const DEFAULTS = { enabled: true, frequencyHours: 12, maxSuggestionsPerRun: 15, seedCount: 10 };

const every = (h: number) => (h < 24 ? `${h} h` : h % 24 === 0 ? `${h / 24} day${h === 24 ? '' : 's'}` : `${h} h`);

export function DiscoverySettings(_props: { onClose?: () => void }) {
  const { settings, status, fetchSettings, fetchStatus, updateSettings } = useDiscoverySuggestionsStore();
  const glass = useSettingsLook() === 'glass';

  useEffect(() => {
    fetchSettings();
    fetchStatus();
  }, [fetchSettings, fetchStatus]);

  // Show a change at once; drop it when the save is done (the store then holds the saved value,
  // or the old one if the save failed, and says so).
  const [optimistic, setOptimistic] = useState<Partial<typeof DEFAULTS>>({});
  const s = { ...(settings ?? DEFAULTS), ...optimistic };
  const save = async (patch: Partial<typeof DEFAULTS>) => {
    setOptimistic((o) => ({ ...o, ...patch }));
    await updateSettings(patch);
    setOptimistic((o) => {
      const next = { ...o };
      for (const k of Object.keys(patch) as (keyof typeof DEFAULTS)[]) delete next[k];
      return next;
    });
  };

  return (
    <div className="flex flex-col gap-5">
      <SettingsSection title="How it finds music" icon={<Radar />}>
        <SettingsSwitchRow
          id="discovery-enabled"
          label="Background discovery"
          description="Look for new music on a schedule, from what you play"
          checked={s.enabled}
          onCheckedChange={(enabled) => save({ enabled })}
        />
        <SettingsSliderRow
          id="discovery-frequency"
          label="How often"
          value={s.frequencyHours}
          min={6}
          max={72}
          step={6}
          format={(v) => `every ${every(v)}`}
          onCommit={(frequencyHours) => save({ frequencyHours })}
          disabled={!s.enabled}
        />
        <SettingsSliderRow
          id="discovery-per-run"
          label="Suggestions per run"
          value={s.maxSuggestionsPerRun}
          min={5}
          max={50}
          step={5}
          format={(v) => `${v} songs`}
          onCommit={(maxSuggestionsPerRun) => save({ maxSuggestionsPerRun })}
          disabled={!s.enabled}
        />
        <SettingsSliderRow
          id="discovery-seeds"
          label="Seed artists"
          description={() => 'How many of your top artists it starts from'}
          value={s.seedCount}
          min={3}
          max={20}
          format={(v) => `${v} artists`}
          onCommit={(seedCount) => save({ seedCount })}
          disabled={!s.enabled}
        />
      </SettingsSection>

      {status && (
        <SettingsSection title="So far">
          <SettingsBlock>
            <div className={cn('grid grid-cols-3 text-center', glass ? 'py-1' : 'gap-4')}>
              {[
                { v: status.totalSuggestionsGenerated, l: 'Suggested', c: 'text-primary' },
                { v: status.totalApproved, l: 'Approved', c: 'text-success' },
                { v: `${status.approvalRate}%`, l: 'Approval rate', c: '' },
              ].map(({ v, l, c }) => (
                <div key={l}>
                  <p className={cn('font-display text-2xl font-extrabold tabular-nums', c)}>{v}</p>
                  <p className="text-xs font-semibold text-muted-foreground">{l}</p>
                </div>
              ))}
            </div>
          </SettingsBlock>
          {status.lastError ? (
            <SettingsBlock>
              <div className="flex items-start gap-3 text-sm">
                <AlertCircle className="mt-0.5 size-5 shrink-0 text-destructive" />
                <div className="min-w-0">
                  <p className="font-semibold text-destructive">Last run failed</p>
                  <p className="break-words text-muted-foreground">{status.lastError}</p>
                </div>
              </div>
            </SettingsBlock>
          ) : null}
        </SettingsSection>
      )}
    </div>
  );
}
