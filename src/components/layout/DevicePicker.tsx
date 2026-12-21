/**
 * Device Picker Dropdown
 *
 * Shows available devices and allows transferring playback.
 * Spotify Connect-style device selection.
 * Renders via portal to avoid overflow clipping in the fixed player bar.
 */

import { useEffect, useRef, useCallback, memo } from 'react';
import { createPortal } from 'react-dom';
import { Smartphone, Monitor, Tablet, Check, ArrowRight, Speaker, Loader2 } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useAudioStore } from '@/lib/stores/audio';
import { getDeviceInfo } from '@/lib/utils/device';
import { reviveSync, sendPlaybackMessage } from '@/lib/hooks/usePlaybackSync';
import { startSpeakerPlayback, stopSpeakerPlayback } from '@/lib/hooks/useSpeakerSync';
import { useSpeakerOutput } from '@/lib/stores/speaker-output';
import { cn } from '@/lib/utils';
import { GlassSheet, SheetLabel, SheetRow } from '@/components/glass/GlassSheet';

interface DevicePickerProps {
  onClose: () => void;
  triggerRef?: React.RefObject<HTMLElement | null>;
  /** Glass UI (phones): a bottom sheet instead of the popover. Stays mounted; `open` drives it so it can slide out. */
  sheet?: boolean;
  open?: boolean;
}

function getDeviceIcon(type: string) {
  switch (type) {
    case 'mobile':
      return <Smartphone className="w-4 h-4" />;
    case 'tablet':
      return <Tablet className="w-4 h-4" />;
    default:
      return <Monitor className="w-4 h-4" />;
  }
}

interface SpeakerOption {
  id: string;
  name: string;
  provider: string;
  playbackState: string;
  busyWith: string | null;
}

function formatLastSeen(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export const DevicePicker = memo(function DevicePicker({ onClose, triggerRef, sheet = false, open = true }: DevicePickerProps) {
  const ref = useRef<HTMLDivElement>(null);
  const localDevice = getDeviceInfo();
  const remoteDevice = useAudioStore((s) => s.remoteDevice);
  const localPlaying = useAudioStore((s) => s.isPlaying);
  const activeSpeaker = useSpeakerOutput((s) => s.active);
  const speakerConnecting = useSpeakerOutput((s) => s.connecting);

  // House speakers via Music Assistant (#244); section hidden when not configured.
  const { data: speakerData } = useQuery({
    queryKey: ['playback', 'speakers'],
    queryFn: async () => {
      const res = await fetch('/api/speakers', { credentials: 'include' });
      if (!res.ok) return { configured: false, speakers: [] as SpeakerOption[] };
      return res.json() as Promise<{ configured: boolean; speakers: SpeakerOption[] }>;
    },
    staleTime: 10_000,
    enabled: open,
  });
  const speakers = speakerData?.speakers ?? [];

  const { data } = useQuery({
    queryKey: ['playback', 'devices'],
    queryFn: async () => {
      const res = await fetch('/api/playback/devices', { credentials: 'include' });
      if (!res.ok) return { devices: [] };
      return res.json() as Promise<{ devices: Array<{
        id: string;
        deviceName: string;
        deviceType: string;
        lastSeenAt: string;
      }> }>;
    },
    staleTime: 10_000,
    enabled: open,
  });

  // Store ref for outside-click detection
  const positionDropdown = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    (ref as React.MutableRefObject<HTMLDivElement | null>).current = node;
  }, []);

  // Close on outside click (ignore clicks on the trigger button)
  useEffect(() => {
    if (sheet) return;
    function handleClick(e: MouseEvent) {
      const target = e.target as Node;
      if (ref.current && !ref.current.contains(target) &&
          !(triggerRef?.current && triggerRef.current.contains(target))) {
        onClose();
      }
    }
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [onClose, triggerRef, sheet]);

  // Opening the picker re-checks who plays: a phone whose connection died while it was
  // away missed the other device's takeover and would still list itself as playing.
  useEffect(() => {
    if (open) reviveSync();
  }, [open]);

  // Close on escape
  useEffect(() => {
    if (sheet) return;
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onClose, sheet]);

  // The registry only lists devices seen in the last few minutes, and a phone
  // that has handed off to a speaker goes quiet — always offer this device so
  // there is a way back from the speaker.
  const registered = data?.devices ?? [];
  const devices = !activeSpeaker || registered.some((d) => d.id === localDevice.deviceId)
    ? registered
    : [
        {
          id: localDevice.deviceId,
          deviceName: localDevice.deviceName,
          deviceType: localDevice.deviceType,
          lastSeenAt: new Date().toISOString(),
        },
        ...registered,
      ];

  const handleSpeaker = async (speaker: SpeakerOption) => {
    if (activeSpeaker?.id === speaker.id || speakerConnecting) return;
    if (
      speaker.busyWith &&
      !window.confirm(`${speaker.name} is playing ${speaker.busyWith}. Take it over?`)
    ) {
      return;
    }
    onClose();
    // Moving between speakers: continue from where the old one was.
    let positionSec: number | undefined;
    const status = useSpeakerOutput.getState().status;
    if (activeSpeaker && status) {
      const drift = status.state === 'playing' ? (Date.now() - status.receivedAt) / 1000 : 0;
      positionSec = status.positionSec + drift;
      useAudioStore.getState().syncIndexToActiveSong(status.currentSongId);
      await stopSpeakerPlayback({ resumeLocally: false });
    }
    await startSpeakerPlayback({ id: speaker.id, name: speaker.name }, positionSec);
  };

  const handleTransfer = async (targetDeviceId: string, targetDeviceName: string, targetDeviceType: string) => {
    // Leaving a speaker: the phone (or the chosen device) takes over again.
    if (activeSpeaker) {
      const isLocalTarget = targetDeviceId === localDevice.deviceId;
      await stopSpeakerPlayback({ resumeLocally: isLocalTarget });
      if (isLocalTarget) {
        onClose();
        return;
      }
    }
    try {
      await fetch('/api/playback/transfer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          targetDeviceId,
          targetDeviceName,
          targetDeviceType,
          play: true,
        }),
      });
      // Notify all connected devices via WebSocket so the target starts playing
      // When this device is the one playing, carry its position so the target
      // continues from here instead of the last stored position (#584).
      const s = useAudioStore.getState();
      const song = s.playlist[s.currentSongIndex];
      const isLocalPlayer = s.isPlaying && !s.remoteDevice?.isPlaying && targetDeviceId !== localDevice.deviceId;
      const position = isLocalPlayer && song?.id
        ? { songId: song.id, positionMs: Math.max(0, Math.round((s.currentTime ?? 0) * 1000)) }
        : undefined;
      sendPlaybackMessage('transfer', { targetDeviceId, play: true, ...(position ? { position } : {}) });
      onClose();
    } catch (err) {
      console.error('Failed to transfer playback:', err);
    }
  };

  if (typeof document === 'undefined') return null;

  if (sheet) {
    const remoteActive = !!(remoteDevice?.isPlaying && remoteDevice.deviceId !== localDevice.deviceId);
    const localActive = !activeSpeaker && !remoteActive;
    const playingOn = activeSpeaker?.name ?? (remoteActive ? remoteDevice?.deviceName : null) ?? 'This phone';
    return (
      <GlassSheet
        open={open}
        onOpenChange={(o) => { if (!o) onClose(); }}
        title="Play on"
        subtitle={<>Now on <span className={cn(!localActive && 'text-success')}>{playingOn}</span></>}
        description="Choose the device or speaker to play on"
      >
        <SheetLabel className="pt-1">DEVICES</SheetLabel>
        {devices.map((device) => {
          const isLocal = device.id === localDevice.deviceId;
          const isActive = isLocal ? localActive : !activeSpeaker && remoteDevice?.deviceId === device.id && !!remoteDevice?.isPlaying;
          return (
            <SheetRow
              key={device.id}
              icon={<span className="[&_svg]:size-5">{getDeviceIcon(device.deviceType)}</span>}
              title={isLocal ? 'This phone' : device.deviceName}
              sub={isActive ? 'Playing' : isLocal ? device.deviceName : formatLastSeen(device.lastSeenAt)}
              active={isActive}
              tone="success"
              // This phone stays tappable while it isn't actually playing: there is always a
              // way to take playback back, even if it missed a takeover.
              disabled={isActive && (!isLocal || localPlaying)}
              onClick={() => handleTransfer(device.id, device.deviceName, device.deviceType)}
              trailing={isActive ? <Check className="mr-1 size-5 text-success" /> : undefined}
            />
          );
        })}
        {devices.length === 0 && <p className="px-2 py-3 text-sm text-muted-foreground">No other devices are online.</p>}
        {speakers.length > 0 && (
          <>
            <SheetLabel>SPEAKERS</SheetLabel>
            {speakers.map((speaker) => {
              const isActive = activeSpeaker?.id === speaker.id;
              const isConnecting = isActive && speakerConnecting;
              return (
                <SheetRow
                  key={speaker.id}
                  icon={<Speaker className="size-5" />}
                  title={speaker.name}
                  sub={isConnecting ? 'Connecting…' : isActive ? 'Playing' : speaker.busyWith ? `In use: ${speaker.busyWith}` : 'Available'}
                  active={isActive}
                  tone="success"
                  onClick={() => void handleSpeaker(speaker)}
                  trailing={
                    isConnecting ? <Loader2 className="mr-1 size-5 animate-spin text-success" /> : isActive ? <Check className="mr-1 size-5 text-success" /> : undefined
                  }
                />
              );
            })}
          </>
        )}
      </GlassSheet>
    );
  }

  // Position above the trigger — use bottom-anchored so it grows upward.
  // Reads layout from the trigger ref during render by design: the picker
  // is portaled and must be positioned before first paint to avoid a jump.

  const initialStyle: React.CSSProperties = (() => {
    const r = triggerRef?.current?.getBoundingClientRect();
    // A hidden trigger measures 0×0 — fall back rather than render off-screen.
    if (r && r.width > 0 && r.height > 0) {
      const bottomOffset = window.innerHeight - r.top + 8;
      const left = Math.max(8, Math.min(r.left, window.innerWidth - 264));
      const maxH = window.innerHeight - bottomOffset - 16;
      return { bottom: `${bottomOffset}px`, left: `${left}px`, maxHeight: `${maxH}px` };
    }
    return { bottom: '80px', left: '16px', maxHeight: 'calc(100vh - 100px)' };
  })();


  const dropdown = (
    <div
      ref={positionDropdown}
      className="bg-popover text-popover-foreground border border-border rounded-lg shadow-xl overflow-y-auto"
      style={{
        ...initialStyle,
        position: 'fixed',
        width: '256px',
        zIndex: 99999,
      }}
    >
      <div className="p-3">
        <h4 className="text-sm font-medium mb-2">Available Devices</h4>
        <div className="space-y-1">
          {devices.map((device) => {
            const isLocal = device.id === localDevice.deviceId;
            const isActive = !activeSpeaker && remoteDevice?.deviceId === device.id && remoteDevice?.isPlaying;

            return (
              <button
                type="button"
                key={device.id}
                onClick={() => {
                  if (!isActive) {
                    handleTransfer(device.id, device.deviceName, device.deviceType);
                  }
                }}
                className={cn(
                  "group flex items-center gap-3 w-full px-2 py-2 rounded-md text-sm transition-colors",
                  "hover:bg-accent/50",
                  isActive && "bg-green-500/10"
                )}
                aria-label={`${isActive ? 'Playing on' : 'Transfer playback to'} ${device.deviceName}${isLocal ? ' (this device)' : ''}`}
              >
                <span className={cn("text-muted-foreground", isActive && "text-green-500")}>
                  {getDeviceIcon(device.deviceType)}
                </span>
                <div className="flex-1 text-left min-w-0">
                  <p className={cn("truncate", isActive && "text-green-500 font-medium")}>
                    {device.deviceName}
                    {isLocal && <span className="text-muted-foreground ml-1">(this device)</span>}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {isActive ? 'Playing' : formatLastSeen(device.lastSeenAt)}
                  </p>
                </div>
                {isActive ? (
                  <Check className="w-4 h-4 text-green-500 flex-shrink-0" />
                ) : (
                  <ArrowRight className="w-3.5 h-3.5 text-muted-foreground flex-shrink-0 opacity-0 group-hover:opacity-100" />
                )}
              </button>
            );
          })}
          {devices.length === 0 && (
            <p className="text-xs text-muted-foreground py-2 text-center">
              No other devices found
            </p>
          )}
        </div>
        {speakers.length > 0 && (
          <>
            <h4 className="text-sm font-medium mt-3 mb-2">Speakers</h4>
            <div className="space-y-1">
              {speakers.map((speaker) => {
                const isActive = activeSpeaker?.id === speaker.id;
                const isConnecting = isActive && speakerConnecting;
                return (
                  <button
                    type="button"
                    key={speaker.id}
                    onClick={() => void handleSpeaker(speaker)}
                    className={cn(
                      "group flex items-center gap-3 w-full px-2 py-2 rounded-md text-sm transition-colors",
                      "hover:bg-accent/50",
                      isActive && "bg-green-500/10"
                    )}
                    aria-label={`${isActive ? 'Playing on' : 'Play on'} ${speaker.name}`}
                  >
                    <span className={cn("text-muted-foreground", isActive && "text-green-500")}>
                      <Speaker className="w-4 h-4" />
                    </span>
                    <div className="flex-1 text-left min-w-0">
                      <p className={cn("truncate", isActive && "text-green-500 font-medium")}>{speaker.name}</p>
                      <p className="text-xs text-muted-foreground truncate">
                        {isConnecting
                          ? 'Connecting…'
                          : isActive
                            ? 'Playing'
                            : speaker.busyWith
                              ? `In use: ${speaker.busyWith}`
                              : 'Available'}
                      </p>
                    </div>
                    {isConnecting ? (
                      <Loader2 className="w-4 h-4 text-green-500 flex-shrink-0 animate-spin" />
                    ) : isActive ? (
                      <Check className="w-4 h-4 text-green-500 flex-shrink-0" />
                    ) : (
                      <ArrowRight className="w-3.5 h-3.5 text-muted-foreground flex-shrink-0 opacity-0 group-hover:opacity-100" />
                    )}
                  </button>
                );
              })}
            </div>
          </>
        )}
      </div>
    </div>
  );

  return createPortal(dropdown, document.body);
});
