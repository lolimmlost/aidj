import { useState, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/lib/toast';
import { ChevronRight, ClipboardPaste, ExternalLink, Link2, Loader2, Unplug, Upload } from 'lucide-react';
import { SpotifyPlaylistPicker } from '../spotify-playlist-picker';
import type { SpotifyPlaylistSummary } from '@/lib/services/spotify';

type ExportFormat = 'm3u' | 'xspf' | 'json' | 'csv';

interface SpotifyStatus {
  configured: boolean;
  connected: boolean;
  username?: string;
}

interface FileUploadStepProps {
  onFileUpload: (content: string, fileName: string, format?: ExportFormat) => void;
  onUrlSubmit?: (url: string) => void;
  onTriggerFileSelect?: () => void;
  spotifyEnabled?: boolean;
  spotifyStatus?: SpotifyStatus;
  onSpotifyConnect?: () => void;
  onSpotifyDisconnect?: () => void;
  onSpotifyPlaylistSelect?: (playlist: SpotifyPlaylistSummary) => void;
  isLoadingUrl?: boolean;
}

// Regex for Spotify playlist/album URLs
const SPOTIFY_URL_REGEX = /^(https?:\/\/open\.spotify\.com\/(playlist|album)\/[a-zA-Z0-9]{22}|spotify:(playlist|album):[a-zA-Z0-9]{22})/;

export function FileUploadStep({
  onFileUpload,
  onUrlSubmit,
  onTriggerFileSelect,
  spotifyEnabled = false,
  spotifyStatus,
  onSpotifyConnect,
  onSpotifyDisconnect,
  onSpotifyPlaylistSelect,
  isLoadingUrl = false,
}: FileUploadStepProps) {
  const [pastedContent, setPastedContent] = useState('');
  const [spotifyUrl, setSpotifyUrl] = useState('');
  const [showExportifySteps, setShowExportifySteps] = useState(false);
  const [showPasteArea, setShowPasteArea] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const isValidSpotifyUrl = SPOTIFY_URL_REGEX.test(spotifyUrl.trim());
  const isSpotifyConnected = spotifyStatus?.connected ?? false;

  const detectFormat = (content: string, filename?: string): ExportFormat | undefined => {
    const trimmed = content.trim();

    if (filename) {
      const lowerFilename = filename.toLowerCase();
      if (lowerFilename.endsWith('.m3u') || lowerFilename.endsWith('.m3u8')) return 'm3u';
      if (lowerFilename.endsWith('.xspf')) return 'xspf';
      if (lowerFilename.endsWith('.json')) return 'json';
      if (lowerFilename.endsWith('.csv')) return 'csv';
    }

    if (trimmed.startsWith('#EXTM3U') || trimmed.startsWith('#')) return 'm3u';
    if (trimmed.startsWith('<?xml') || trimmed.startsWith('<playlist')) return 'xspf';
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) return 'json';

    const firstLine = trimmed.split(/\r?\n/)[0]?.toLowerCase() || '';
    if (
      (firstLine.includes('track') && firstLine.includes('artist')) ||
      firstLine.includes('track uri') ||
      firstLine.includes('track name') ||
      // Chosic's export header has no "track" word: Title,Artist,Album,Spotify URL
      (firstLine.includes('title') && firstLine.includes('artist'))
    ) {
      return 'csv';
    }

    return undefined;
  };

  const handleFileInput = async (file: File) => {
    try {
      const content = await file.text();

      if (!content || content.trim().length === 0) {
        toast.error('File is empty');
        return;
      }

      const format = detectFormat(content, file.name);
      onFileUpload(content, file.name, format);
    } catch (err) {
      console.error('Error reading file:', err);
      toast.error('Failed to read file');
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      handleFileInput(file);
    }
    // Reset the input so the same file can be re-selected
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handlePaste = () => {
    if (pastedContent.trim()) {
      const format = detectFormat(pastedContent);
      onFileUpload(pastedContent, 'pasted-playlist.txt', format);
    }
  };

  const handleSpotifySubmit = () => {
    if (isValidSpotifyUrl && onUrlSubmit) {
      onUrlSubmit(spotifyUrl.trim());
    }
  };

  const handleChooseFile = () => {
    if (onTriggerFileSelect) {
      onTriggerFileSelect();
    } else {
      fileInputRef.current?.click();
    }
  };

  const showSpotifyAccount = spotifyEnabled && !!spotifyStatus?.configured && !!onSpotifyPlaylistSelect;
  const showSpotifyLink = spotifyEnabled && !!onUrlSubmit;
  // Exportify is a CSV download, so it works for everyone, Spotify set up or not
  const showExportify = !isSpotifyConnected;

  return (
    <div className="space-y-5">
      {/* Hidden file input */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".m3u,.m3u8,.xspf,.json,.csv,.txt"
        onChange={handleFileChange}
        className="hidden"
      />

      {/* From a file: the one every user can do */}
      <section className="space-y-2">
        <SectionLabel>From a file</SectionLabel>
        <button
          type="button"
          onClick={handleChooseFile}
          className="group flex w-full items-center gap-3 rounded-2xl border border-dashed border-foreground/20 bg-foreground/[0.03] p-3 text-left transition-colors duration-200 [-webkit-tap-highlight-color:transparent] hover:border-primary/50 hover:bg-primary/5 active:scale-[0.99]"
        >
          <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-primary/15 text-primary">
            <Upload className="size-5" aria-hidden />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[15px] font-semibold">Choose a file</span>
            <span className="block text-[13px] text-muted-foreground">M3U, XSPF, JSON or CSV</span>
          </span>
          <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform duration-200 group-hover:translate-x-1" aria-hidden />
        </button>

        {!showPasteArea ? (
          <button
            type="button"
            onClick={() => setShowPasteArea(true)}
            className="flex h-9 items-center gap-1.5 px-1 text-[13px] font-semibold text-primary [-webkit-tap-highlight-color:transparent]"
          >
            <ClipboardPaste className="size-4" aria-hidden />
            Paste playlist text instead
          </button>
        ) : (
          <div className="space-y-2">
            <Textarea
              placeholder="Paste your playlist content here (M3U, XSPF, JSON, or CSV)"
              value={pastedContent}
              onChange={(e) => setPastedContent(e.target.value)}
              className="min-h-[100px] font-mono text-sm resize-y"
              autoFocus
            />
            <Button onClick={handlePaste} disabled={!pastedContent.trim()} variant="outline" className="w-full">
              Import pasted text
            </Button>
          </div>
        )}
      </section>

      {(showSpotifyAccount || showSpotifyLink || showExportify) && (
        <section className="space-y-2.5">
          <SectionLabel>From Spotify</SectionLabel>

          {/* Spotify OAuth — Connect & Browse */}
          {showSpotifyAccount && (
            !isSpotifyConnected ? (
              <div className="space-y-1.5">
                <Button onClick={onSpotifyConnect} variant="outline" className="w-full gap-2">
                  <SpotifyIcon />
                  Connect Spotify account
                </Button>
                <p className="px-1 text-xs text-muted-foreground">
                  Browse and import your private playlists.
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="flex items-center justify-between text-sm">
                  <span className="text-muted-foreground">
                    Connected as <span className="font-medium text-foreground">{spotifyStatus?.username}</span>
                  </span>
                  {onSpotifyDisconnect && (
                    <button
                      type="button"
                      onClick={onSpotifyDisconnect}
                      className="flex h-9 items-center gap-1 px-1 text-xs text-muted-foreground transition-colors hover:text-destructive"
                    >
                      <Unplug className="h-3 w-3" aria-hidden />
                      Disconnect
                    </button>
                  )}
                </div>
                {onSpotifyPlaylistSelect && <SpotifyPlaylistPicker onSelect={onSpotifyPlaylistSelect} />}
              </div>
            )
          )}

          {/* Spotify URL Import (public playlists) */}
          {showSpotifyLink && (
            <div className="flex gap-2">
              <div className="relative flex-1">
                <Link2 className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                <Input
                  aria-label="Public Spotify playlist link"
                  placeholder="Paste a public playlist link"
                  value={spotifyUrl}
                  onChange={(e) => setSpotifyUrl(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && isValidSpotifyUrl) {
                      handleSpotifySubmit();
                    }
                  }}
                  className="pl-9 text-sm"
                  disabled={isLoadingUrl}
                />
              </div>
              <Button onClick={handleSpotifySubmit} disabled={!isValidSpotifyUrl || isLoadingUrl} className="shrink-0">
                {isLoadingUrl ? <Loader2 className="h-4 w-4 animate-spin" aria-label="Fetching" /> : 'Import'}
              </Button>
            </div>
          )}

          {/* Exportify guided flow — a CSV, so it needs no Spotify setup */}
          {showExportify && (
            !showExportifySteps ? (
              <button
                type="button"
                onClick={() => setShowExportifySteps(true)}
                className="group flex w-full items-center gap-3 rounded-2xl bg-foreground/[0.04] p-3 text-left transition-colors duration-200 [-webkit-tap-highlight-color:transparent] hover:bg-foreground/[0.07]"
              >
                <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-[#1DB954]/15">
                  <SpotifyIcon />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[15px] font-semibold">Export with Exportify</span>
                  <span className="block text-[13px] text-muted-foreground">Any playlist, as a CSV you upload here</span>
                </span>
                <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform duration-200 group-hover:translate-x-1" aria-hidden />
              </button>
            ) : (
              <div className="space-y-3 rounded-2xl bg-foreground/[0.04] p-3">
                <p className="text-sm font-semibold">Export your Spotify playlist in 3 steps</p>
                <ol className="space-y-2.5 text-sm">
                  <li className="flex gap-2.5">
                    <StepNumber n={1} />
                    <span>
                      Open{' '}
                      <a
                        href="https://exportify.net"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-0.5 text-primary underline underline-offset-2"
                      >
                        exportify.net <ExternalLink className="h-3 w-3" aria-hidden />
                      </a>{' '}
                      and log in with Spotify
                    </span>
                  </li>
                  <li className="flex gap-2.5">
                    <StepNumber n={2} />
                    <span>Find your playlist and tap <strong>Export</strong> to download a CSV</span>
                  </li>
                  <li className="flex gap-2.5">
                    <StepNumber n={3} />
                    <span>Upload the CSV here</span>
                  </li>
                </ol>
                <Button onClick={handleChooseFile} className="w-full gap-2">
                  <Upload className="h-4 w-4" aria-hidden />
                  Upload CSV
                </Button>
              </div>
            )
          )}
        </section>
      )}
    </div>
  );
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return <h3 className="px-1 text-[13px] font-semibold text-muted-foreground">{children}</h3>;
}

function StepNumber({ n }: { n: number }) {
  return (
    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-bold text-primary-foreground">{n}</span>
  );
}

function SpotifyIcon() {
  return (
    <svg viewBox="0 0 24 24" className="h-4 w-4 shrink-0 fill-[#1DB954]" aria-hidden>
      <path d="M12 0C5.4 0 0 5.4 0 12s5.4 12 12 12 12-5.4 12-12S18.66 0 12 0zm5.521 17.34c-.24.359-.66.48-1.021.24-2.82-1.74-6.36-2.101-10.561-1.141-.418.122-.779-.179-.899-.539-.12-.421.18-.78.54-.9 4.56-1.021 8.52-.6 11.64 1.32.42.18.479.659.301 1.02zm1.44-3.3c-.301.42-.841.6-1.262.3-3.239-1.98-8.159-2.58-11.939-1.38-.479.12-1.02-.12-1.14-.6-.12-.48.12-1.021.6-1.141C9.6 9.9 15 10.561 18.72 12.84c.361.181.54.78.241 1.2zm.12-3.36C15.24 8.4 8.82 8.16 5.16 9.301c-.6.179-1.2-.181-1.38-.721-.18-.601.18-1.2.72-1.381 4.26-1.26 11.28-1.02 15.721 1.621.539.3.719 1.02.419 1.56-.299.421-1.02.599-1.559.3z" />
    </svg>
  );
}
