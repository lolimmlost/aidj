import { createFileRoute, Link, useSearch } from '@tanstack/react-router'
import { loginRedirect } from '~/lib/auth/login-redirect';
import { useState, useEffect } from 'react'
import type { Album, Artist } from '@/lib/services/lidarr'
import { search as searchNavidrome } from '@/lib/services/navidrome'
import { Skeleton } from '@/components/ui/skeleton'
import { toast } from '@/lib/toast'
import { Check, ChevronRight, Clock, Disc3, Download, History, Loader2, Mic2, Plus, Search, Youtube } from 'lucide-react'
import { PageLayout } from '@/components/ui/page-layout'
import { DlRow, DlSection, EmptyCard, PillLink, RowIcon, RowList, rowButton } from '@/components/downloads/glass-downloads'

export const Route = createFileRoute('/downloads/')({
  validateSearch: (search: Record<string, unknown>) => {
    return {
      search: (search.search as string) || '',
    }
  },
  beforeLoad: async ({ context, location }) => {
    if (!context.user) {
      throw loginRedirect(location);
    }
  },
  component: DownloadsPage,
})

interface SearchResult {
  id: string
  name: string
  type: 'artist' | 'album'
  artist?: string
  title?: string
  year?: number
  coverUrl?: string
  inNavidrome: boolean
  inLidarr: boolean
}

function DownloadsPage() {
  const { search: initialSearch } = useSearch({ from: '/downloads/' })
  const [searchQuery, setSearchQuery] = useState(initialSearch || '')
  const [searchResults, setSearchResults] = useState<SearchResult[]>([])
  const [isSearching, setIsSearching] = useState(false)
  const [isAdding, setIsAdding] = useState<string | null>(null)
  // "Nothing found" only after a search ran, not while typing the first one.
  const [hasSearched, setHasSearched] = useState(false)

  const handleSearch = async () => {
    if (!searchQuery.trim()) return

    setIsSearching(true)
    try {
      // Search in both Lidarr and Navidrome
      const [lidarrResults, navidromeResults] = await Promise.all([
        // Server route: the Lidarr key never reaches the browser, so a client-side lookup found nothing.
        fetch('/api/lidarr/search', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: searchQuery }),
        }).then(async (res) => {
          if (!res.ok) throw new Error(`Lidarr search failed (${res.status})`)
          return (await res.json()) as { artists: Artist[]; albums: Album[] }
        }),
        searchNavidrome(searchQuery, 0, 10)
      ])

      const combinedResults: SearchResult[] = []

      // Add Lidarr artists
      lidarrResults.artists.forEach(artist => {
        combinedResults.push({
          id: artist.id,
          name: artist.name,
          type: 'artist',
          coverUrl: artist.image,
          inNavidrome: false, // Will be checked below
          inLidarr: true
        })
      })

      // Add Lidarr albums
      lidarrResults.albums.forEach(album => {
        combinedResults.push({
          id: album.id,
          name: album.title,
          type: 'album',
          artist: album.artistId,
          title: album.title,
          year: album.releaseDate ? new Date(album.releaseDate).getFullYear() : undefined,
          coverUrl: album.images?.find((i) => i.coverType === 'cover' && /^https?:/.test(i.url))?.url,
          inNavidrome: false, // Will be checked below
          inLidarr: true
        })
      })

      // Check Navidrome availability
      // A result is "in your library" when a library song's artist or album has its name.
      const owned = new Set(
        navidromeResults.flatMap((song) => [song.artist, song.album]).filter(Boolean).map((n) => String(n).toLowerCase()),
      )
      combinedResults.forEach((r) => {
        if (owned.has(r.name.toLowerCase())) r.inNavidrome = true
      })

      setSearchResults(combinedResults)
      setHasSearched(true)
    } catch (error) {
      console.error('Search error:', error)
      toast.error('Failed to search. Please try again.')
    } finally {
      setIsSearching(false)
    }
  }

  const handleAddToLidarr = async (item: SearchResult) => {
    if (isAdding) return

    setIsAdding(item.id)
    const toastId = `lidarr-add-${item.id}`

    try {
      toast.loading(`🔍 Searching for "${item.name}"...`, { id: toastId, duration: Infinity })

      const response = await fetch('/api/lidarr/add', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ song: `${item.name}` }),
      })

      const data = await response.json()

      if (response.ok) {
        toast.success(`✅ ${data.message || 'Added to download queue'}`, {
          id: toastId,
          description: 'Check Downloads > Status for progress',
          duration: 5000,
        })
        // Remove from results if successfully added
        setSearchResults(prev => prev.filter(r => r.id !== item.id))
      } else {
        toast.error(`❌ ${data.message || 'Failed to add to Lidarr'}`, {
          id: toastId,
        })
      }
    } catch (error) {
      console.error('Add to Lidarr error:', error)
      toast.error('Failed to add to Lidarr. Please try again.', { id: toastId })
    } finally {
      setIsAdding(null)
    }
  }


  // Auto-search when page loads with search param
  useEffect(() => {
    if (initialSearch && initialSearch.trim()) {
      handleSearch()
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []) // Only run on mount

  return (
    <PageLayout
      title="Downloads"
      description="Add music to your library"
      backLink=""
      actions={
        <div className="flex flex-wrap gap-2">
          <PillLink to="/downloads/status">
            <Clock className="size-4" />
            Queue
          </PillLink>
          <PillLink to="/downloads/history">
            <History className="size-4" />
            History
          </PillLink>
        </div>
      }
    >
      {/* Lidarr search: the main way in, so it leads */}
      <form
        className="glass-flat flex h-12 items-center gap-2 rounded-2xl pl-3.5 pr-1.5"
        onSubmit={(e) => {
          e.preventDefault()
          handleSearch()
        }}
      >
        <Search className="size-[18px] shrink-0 text-muted-foreground" />
        <input
          type="search"
          enterKeyHint="search"
          aria-label="Search Lidarr for artists or albums"
          placeholder="Artist or album"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          disabled={isSearching}
          className="min-w-0 flex-1 bg-transparent text-[15px] font-semibold outline-none placeholder:font-medium placeholder:text-foreground/60"
        />
        <button type="submit" className={rowButton} disabled={isSearching || !searchQuery.trim()}>
          {isSearching ? <Loader2 className="size-4 animate-spin" /> : 'Search'}
        </button>
      </form>

      {isSearching && (
        <DlSection title="Results" aside={`Looking for “${searchQuery}”`}>
          <RowList>
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="flex items-center gap-3 py-2.5">
                <Skeleton className="size-12 rounded-xl" />
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-4 w-2/3" />
                  <Skeleton className="h-3 w-1/3" />
                </div>
              </div>
            ))}
          </RowList>
        </DlSection>
      )}

      {!isSearching && searchResults.length > 0 && (
        <DlSection title="Results" aside={searchResults.length}>
          <RowList>
            {searchResults.map((item) => (
              <DlRow
                key={`${item.type}-${item.id}-${item.name}`}
                lead={
                  item.coverUrl ? (
                    <img src={item.coverUrl} alt="" className={item.type === 'artist' ? 'size-12 rounded-full object-cover' : 'size-12 rounded-xl object-cover'} />
                  ) : (
                    <RowIcon className={item.type === 'artist' ? 'rounded-full' : undefined}>
                      {item.type === 'artist' ? <Mic2 className="size-5" /> : <Disc3 className="size-5" />}
                    </RowIcon>
                  )
                }
                title={item.name}
                sub={
                  <>
                    {item.type === 'artist' ? 'Artist' : 'Album'}
                    {(item.year ?? 0) > 0 && ` · ${item.year}`}
                    {item.inNavidrome && <span className="ml-1.5 font-semibold text-success">· In your library</span>}
                  </>
                }
                trailing={
                  item.inNavidrome ? (
                    <Check className="mr-3 size-5 text-success" aria-label="Already in your library" />
                  ) : (
                    <button type="button" className={rowButton} onClick={() => handleAddToLidarr(item)} disabled={isAdding === item.id}>
                      {isAdding === item.id ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
                      Get
                    </button>
                  )
                }
              />
            ))}
          </RowList>
        </DlSection>
      )}

      {searchResults.length === 0 && searchQuery && !isSearching && hasSearched && (
        <EmptyCard icon={<Search className="size-10" />} title="Nothing found">
          Lidarr has no artist or album matching “{searchQuery}”.
        </EmptyCard>
      )}

      <DlSection title="Other ways to get music">
        <div className="grid gap-3 sm:grid-cols-2">
          <Link to="/downloads/youtube" className="glass-surface group flex items-center gap-3 rounded-[20px] p-4 [-webkit-tap-highlight-color:transparent]">
            <RowIcon className="bg-red-500/15 text-red-500">
              <Youtube className="size-6" />
            </RowIcon>
            <span className="min-w-0 flex-1">
              <span className="block text-[15px] font-semibold">YouTube, SoundCloud and more</span>
              <span className="block text-[13px] text-muted-foreground">Paste a link; MeTube saves the audio</span>
            </span>
            <ChevronRight className="size-5 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
          </Link>
          <Link to="/downloads/status" className="glass-surface group flex items-center gap-3 rounded-[20px] p-4 [-webkit-tap-highlight-color:transparent]">
            <RowIcon className="bg-primary/15 text-primary">
              <Download className="size-6" />
            </RowIcon>
            <span className="min-w-0 flex-1">
              <span className="block text-[15px] font-semibold">What&apos;s downloading</span>
              <span className="block text-[13px] text-muted-foreground">Lidarr&apos;s queue, progress and what&apos;s wanted</span>
            </span>
            <ChevronRight className="size-5 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
          </Link>
        </div>
      </DlSection>
    </PageLayout>
  )
}
