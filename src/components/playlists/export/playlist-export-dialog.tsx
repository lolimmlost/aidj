import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { toast } from '@/lib/toast';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Check, CheckCircle2, Download, FileJson, FileText, Loader2, Music } from 'lucide-react';

type ExportFormat = 'm3u' | 'xspf' | 'json';

interface PlaylistExportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  playlistId: string;
  playlistName: string;
}

interface ExportResponse {
  exportId: string;
  filename: string;
  format: ExportFormat;
  mimeType: string;
  content: string;
  songCount: number;
}

export function PlaylistExportDialog({
  open,
  onOpenChange,
  playlistId,
  playlistName,
}: PlaylistExportDialogProps) {
  const [format, setFormat] = useState<ExportFormat>('m3u');
  const [includeMetadata, setIncludeMetadata] = useState(true);
  const [exportedData, setExportedData] = useState<ExportResponse | null>(null);

  const exportMutation = useMutation({
    mutationFn: async () => {
      const response = await fetch('/api/playlists/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          playlistId,
          format,
          includeMetadata,
        }),
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.message || 'Failed to export playlist');
      }

      return response.json();
    },
    onSuccess: (data) => {
      setExportedData(data.data);
      toast.success('Playlist exported successfully', {
        description: `${data.data.songCount} songs exported`,
      });
    },
    onError: (error: Error) => {
      toast.error('Export failed', {
        description: error.message,
      });
    },
  });

  const handleExport = () => {
    exportMutation.mutate();
  };

  const handleDownload = () => {
    if (!exportedData) return;

    const blob = new Blob([exportedData.content], { type: exportedData.mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = exportedData.filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    toast.success('Download started', {
      description: `Saved as ${exportedData.filename}`,
    });
  };

  const handleClose = () => {
    setExportedData(null);
    exportMutation.reset();
    onOpenChange(false);
  };

  const formatOptions = [
    {
      value: 'm3u' as const,
      label: 'M3U8',
      description: 'Most widely supported format for music players',
      icon: Music,
    },
    {
      value: 'xspf' as const,
      label: 'XSPF',
      description: 'XML format with rich metadata support',
      icon: FileText,
    },
    {
      value: 'json' as const,
      label: 'JSON',
      description: 'Structured data format, best for re-importing',
      icon: FileJson,
    },
  ];

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent sheet className="sm:max-w-[500px]">
        <DialogHeader>
          <DialogTitle>Export Playlist</DialogTitle>
          <DialogDescription>
            Export &quot;{playlistName}&quot; to a standard playlist format
          </DialogDescription>
        </DialogHeader>

        {!exportedData ? (
          <>
            <div className="space-y-5 py-2">
              {/* Format: one row per format, the chosen one lit */}
              <div className="space-y-2">
                <p id="export-format-label" className="px-1 text-[13px] font-semibold text-muted-foreground">Format</p>
                <div role="radiogroup" aria-labelledby="export-format-label" className="grid gap-2">
                  {formatOptions.map((option) => {
                    const on = format === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        role="radio"
                        aria-checked={on}
                        onClick={() => setFormat(option.value)}
                        className={`flex items-center gap-3 rounded-2xl border px-3 py-2.5 text-left transition-colors duration-200 [-webkit-tap-highlight-color:transparent] ${
                          on ? 'border-primary/60 bg-primary/10' : 'border-transparent bg-foreground/[0.04] hover:bg-foreground/[0.07]'
                        }`}
                      >
                        <span className={`grid size-10 shrink-0 place-items-center rounded-xl ${on ? 'bg-primary/15 text-primary' : 'bg-foreground/5 text-muted-foreground'}`}>
                          <option.icon className="size-5" aria-hidden />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block text-[15px] font-semibold">{option.label}</span>
                          <span className="block text-[13px] text-muted-foreground">{option.description}</span>
                        </span>
                        <span
                          aria-hidden
                          className={`grid size-6 shrink-0 place-items-center rounded-full border transition-colors duration-200 ${
                            on ? 'border-primary bg-primary text-primary-foreground' : 'border-foreground/20'
                          }`}
                        >
                          {on && <Check className="size-3.5" strokeWidth={3} />}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Options */}
              <label
                htmlFor="metadata"
                className="flex cursor-pointer items-center gap-3 rounded-2xl bg-foreground/[0.04] px-3.5 py-3"
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-[15px] font-semibold">Include details</span>
                  <span className="block text-[13px] text-muted-foreground">Album, duration and ISRC codes</span>
                </span>
                <Checkbox
                  id="metadata"
                  checked={includeMetadata}
                  onCheckedChange={(checked) => setIncludeMetadata(checked as boolean)}
                  className="h-5 w-5"
                />
              </label>
            </div>

            <DialogFooter>
              <Button variant="outline" onClick={handleClose} disabled={exportMutation.isPending} className="hidden sm:inline-flex">
                Cancel
              </Button>
              <Button onClick={handleExport} disabled={exportMutation.isPending} className="w-full sm:w-auto">
                {exportMutation.isPending ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    Exporting...
                  </>
                ) : (
                  <>
                    <Download className="mr-2 h-4 w-4" />
                    Export
                  </>
                )}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <div className="space-y-4 py-4">
              <div className="flex items-center justify-center py-6">
                <div className="text-center space-y-3">
                  <div className="mx-auto w-12 h-12 rounded-full bg-success/10 flex items-center justify-center">
                    <CheckCircle2 className="h-6 w-6 text-success" />
                  </div>
                  <div>
                    <h3 className="font-semibold">Export ready</h3>
                    <p className="text-sm text-muted-foreground mt-1">
                      {exportedData.songCount} songs exported successfully
                    </p>
                  </div>
                </div>
              </div>

              <div className="space-y-2 rounded-2xl bg-foreground/[0.04] p-4 text-sm">
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Format:</span>
                  <span className="font-medium">{exportedData.format.toUpperCase()}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Filename:</span>
                  <span className="font-medium truncate ml-2">{exportedData.filename}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Songs:</span>
                  <span className="font-medium">{exportedData.songCount}</span>
                </div>
              </div>
            </div>

            <DialogFooter>
              <Button variant="outline" onClick={handleClose} className="hidden sm:inline-flex">
                Close
              </Button>
              <Button onClick={handleDownload} className="w-full sm:w-auto">
                <Download className="mr-2 h-4 w-4" />
                Download File
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
