import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Calendar as CalendarIcon,
  CalendarPlus,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Compass,
  Download,
  ExternalLink,
  Headphones,
  List,
  MapPin,
  Music,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Star,
  Ticket,
  X,
} from 'lucide-react';
import { GENRE_FAMILIES, OTHER_GENRE, genreFamily, genreFamilyIds } from './genres';
import { fetchDeezerPreviewUrl, silentClip } from './preview';
import {
  type VenueList,
  createVenueList,
  downloadFilteredIcs,
  loadVenueLists,
  saveVenueLists,
} from './venueLists';
import { VenueListModal } from './VenueListModal';
import {
  type RecommendationMatch,
  type TasteProfile,
  buildTasteIndex,
  completeSpotifyCallbackIfPresent,
  loadTasteProfile,
  scoreEventForUser,
} from './spotify';
import { SpotifySyncModal } from './SpotifySyncModal';
import { VenueMap } from './VenueMap';

export interface Venue {
  id: string;
  name: string;
  shortName: string;
  corridor: string;
  neighborhood: string;
  address: string;
  lat: number;
  lng: number;
  capacity?: number;
  color: string;
  website: string;
  distanceMiles: number;
}

export interface MusicEvent {
  id: string;
  title: string;
  headliner: string;
  support: string[];
  date: string; // YYYY-MM-DD
  time: string | null; // null when the venue hasn't published one
  venueId: string;
  venueName: string;
  venueShort: string;
  corridor: string;
  neighborhood: string;
  address: string;
  distanceMiles: number;
  lat: number;
  lng: number;
  venueColor: string;
  ticketUrl: string;
  imageUrl: string | null;
  genre: string;
  genreIsVenueDefault?: boolean; // the room's usual genre, not the act's own
  price: string | null;
  ageRestriction: string | null;
  soldOut: boolean;
  source: string;
  spotifyUrl: string;
  spotifyArtistId: string | null;
  spotifyTrackUrl: string | null;
  previewAudioUrl: string | null;
  previewTrackId?: number | null; // Deezer track, resolved to an audio URL at play time
  previewTrackTitle: string | null;
  artistFans?: number | null;
}

interface CalendarPayload {
  lastSyncedAt: string;
  wardCenter: {
    name: string;
    lat: number;
    lng: number;
    maxRadiusMiles: number;
  };
  sourceBreakdown: Record<string, number>;
  horizon?: { startDate: string; endDate: string; months: number };
  venues: Venue[];
  events: MusicEvent[];
}

type ViewMode = 'month' | 'agenda' | 'foryou' | 'radar';
type PreviewStatus = 'idle' | 'loading' | 'playing' | 'error';

type WhenFilter = 'any' | 'tonight' | 'tomorrow' | 'weekend' | 'week';

const WHEN_OPTIONS: Array<{ id: WhenFilter; label: string }> = [
  { id: 'tonight', label: 'Tonight' },
  { id: 'tomorrow', label: 'Tomorrow' },
  { id: 'weekend', label: 'This weekend' },
  { id: 'week', label: 'Next 7 days' },
];

function addDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** Inclusive date range for a "when" chip. A weekend runs Friday to Sunday. */
function whenRange(when: WhenFilter, today: string): [string, string] | null {
  if (when === 'any') return null;
  if (when === 'tonight') return [today, today];
  if (when === 'tomorrow') return [addDays(today, 1), addDays(today, 1)];
  if (when === 'week') return [today, addDays(today, 6)];
  const [y, m, d] = today.split('-').map(Number);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  if (weekday === 0) return [today, today];
  const toFriday = Math.max(0, 5 - weekday);
  return [addDays(today, toFriday), addDays(today, 7 - weekday)];
}

// Filters live in the address bar so a view can be bookmarked, shared and survives a reload
function readUrlState() {
  const params = new URLSearchParams(window.location.search);
  const list = (key: string) => (params.get(key) || '').split(',').filter(Boolean);
  const view = params.get('view');
  const when = params.get('when');
  const distance = Number(params.get('within'));
  return {
    view: (['agenda', 'foryou', 'radar'].includes(view || '') ? view : 'month') as ViewMode,
    when: (WHEN_OPTIONS.some((o) => o.id === when) ? when : 'any') as WhenFilter,
    free: params.get('free') === '1',
    genres: list('genre').filter((id) => genreFamily(id).id === id),
    venues: list('venue'),
    area: params.get('area') || 'ALL',
    q: params.get('q') || '',
    within: distance >= 1 && distance <= 10 ? distance : 10,
  };
}

function normalizeForCompare(text: string) {
  return text.toLowerCase().replace(/[^a-z0-9]/g, '');
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const AGENDA_PAGE_DAYS = 14;
const FOR_YOU_PAGE = 24;

// Static builds (GitHub Pages) have no API server; data comes from the snapshot refreshed by CI
const IS_STATIC = import.meta.env.VITE_STATIC === '1';
const BASE = import.meta.env.BASE_URL;
const SYNC_WORKFLOW_URL =
  'https://github.com/Eric-Christine/Chicago_Music_Calendar/actions/workflows/deploy.yml';
const SYNC_WORKFLOW_API =
  'https://api.github.com/repos/Eric-Christine/Chicago_Music_Calendar/actions/workflows/deploy.yml/runs?per_page=1';

function chicagoToday() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
}

function formatRelativeSync(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(diffMs) || diffMs < 60_000) return 'just now';
  const mins = Math.round(diffMs / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function addMonthsToDateStr(dateStr: string, months: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + months, d));
  return dt.toISOString().slice(0, 10);
}

interface HorizonMonth {
  key: string; // YYYY-MM
  year: number;
  month: number; // 0-indexed
  shortLabel: string;
  yearSuffix: string;
}

function buildHorizonMonths(startDate: string, endDate: string): HorizonMonth[] {
  const [sy, sm] = startDate.split('-').map(Number);
  const [ey, em] = endDate.split('-').map(Number);
  const months: HorizonMonth[] = [];
  let y = sy;
  let m = sm - 1;
  while (y < ey || (y === ey && m <= em - 1)) {
    const dt = new Date(y, m, 1);
    months.push({
      key: `${y}-${String(m + 1).padStart(2, '0')}`,
      year: y,
      month: m,
      shortLabel: dt.toLocaleDateString('en-US', { month: 'short' }),
      yearSuffix: m === 0 || months.length === 0 ? ` '${String(y).slice(2)}` : '',
    });
    m += 1;
    if (m > 11) {
      m = 0;
      y += 1;
    }
  }
  return months;
}

function formatDate(dateStr: string, opts: Intl.DateTimeFormatOptions) {
  return new Date(dateStr + 'T12:00:00').toLocaleDateString('en-US', opts);
}

function formatShowDate(dateStr: string, todayStr: string, weekday: 'short' | 'long' = 'long') {
  const sameYear = dateStr.slice(0, 4) === todayStr.slice(0, 4);
  return formatDate(dateStr, {
    weekday,
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
}

function ShowThumb({ ev }: { ev: MusicEvent }) {
  const [failed, setFailed] = useState(false);
  if (ev.imageUrl && !failed) {
    return (
      <img
        src={ev.imageUrl}
        alt=""
        className="show-thumb"
        loading="lazy"
        onError={() => setFailed(true)}
      />
    );
  }
  return (
    <div className="show-thumb show-thumb-empty">
      <Music size={22} color={ev.venueColor} />
    </div>
  );
}

interface ShowCardProps {
  ev: MusicEvent;
  previewStatus: PreviewStatus;
  embedOpen: boolean;
  activeGenres: string[];
  match?: RecommendationMatch | null;
  dateLabel?: string;
  onTogglePreview: (ev: MusicEvent) => void;
  onToggleEmbed: (ev: MusicEvent) => void;
  onToggleGenre: (id: string) => void;
}

function ShowCard({
  ev,
  previewStatus,
  embedOpen,
  activeGenres,
  match,
  dateLabel,
  onTogglePreview,
  onToggleEmbed,
  onToggleGenre,
}: ShowCardProps) {
  // Show the event's own name when the headliner alone hides it ("Chicago Symphony Orchestra")
  const billing =
    !normalizeForCompare(ev.title).startsWith(normalizeForCompare(ev.headliner)) ? ev.title : null;
  return (
    <article
      className={`show-card ${match ? `show-card-match-${match.kind}` : ''}`}
      style={{ '--venue-color': ev.venueColor } as React.CSSProperties}
    >
      {(match || dateLabel) && (
        <div className="show-card-badges">
          {dateLabel && <span className="show-date-chip">{dateLabel}</span>}
          {match && (
            <span className={`match-badge match-${match.kind}`} title={match.detail}>
              <Sparkles size={11} /> {match.label}
            </span>
          )}
        </div>
      )}

      <div className="show-card-top">
        <ShowThumb ev={ev} />
        <div className="show-card-text">
          <div className="show-headline">{ev.headliner}</div>
          {billing && <div className="show-billing">{billing}</div>}
          {ev.support.length > 0 && <div className="show-support">w/ {ev.support.join(', ')}</div>}
          <div className="show-venue">
            {ev.venueName} <span>· {ev.time || 'See tickets for time'}</span>
          </div>
        </div>
      </div>

      <div className="show-tags">
        {genreFamilyIds(ev.genre)
          .filter((id) => id !== OTHER_GENRE.id)
          .map((id) => {
            const fam = genreFamily(id);
            return (
              <button
                key={id}
                className={`tag tag-genre ${activeGenres.includes(id) ? 'active' : ''}`}
                onClick={() => onToggleGenre(id)}
                title={`Filter by ${fam.label}`}
              >
                <span className="dot" style={{ backgroundColor: fam.color }} />
                {fam.label}
              </button>
            );
          })}
        {ev.soldOut && <span className="tag tag-soldout">Sold out</span>}
        {ev.price && <span className="tag">{ev.price}</span>}
        {ev.ageRestriction && <span className="tag">{ev.ageRestriction}</span>}
        <span className="tag">
          {ev.neighborhood} · {ev.distanceMiles} mi
        </span>
      </div>

      {ev.previewTrackTitle && (
        <div className="show-track">
          <Headphones size={12} /> {ev.previewTrackTitle}
        </div>
      )}

      {embedOpen && ev.spotifyArtistId && (
        <iframe
          title={`${ev.headliner} on Spotify`}
          src={`https://open.spotify.com/embed/artist/${ev.spotifyArtistId}?utm_source=generator&theme=0`}
          width="100%"
          height="152"
          frameBorder="0"
          allow="autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture"
          loading="lazy"
          className="spotify-embed"
        />
      )}

      <div className="show-actions">
        {(ev.previewAudioUrl || ev.previewTrackId) && (
          <button
            className="btn btn-spotify"
            onClick={() => onTogglePreview(ev)}
            disabled={previewStatus === 'error'}
          >
            {previewStatus === 'playing' ? <Pause size={14} /> : <Play size={14} />}
            {previewStatus === 'playing'
              ? 'Pause'
              : previewStatus === 'loading'
              ? 'Loading…'
              : previewStatus === 'error'
              ? 'Unavailable'
              : 'Preview'}
          </button>
        )}
        {ev.spotifyArtistId ? (
          <button className="btn btn-spotify" onClick={() => onToggleEmbed(ev)}>
            <Headphones size={14} /> {embedOpen ? 'Hide player' : 'Spotify'}
          </button>
        ) : (
          <a className="btn btn-spotify" href={ev.spotifyUrl} target="_blank" rel="noreferrer">
            <ExternalLink size={14} /> Spotify
          </a>
        )}
        <a className="btn btn-primary" href={ev.ticketUrl} target="_blank" rel="noreferrer">
          <Ticket size={14} /> Tickets
        </a>
        <button
          className="btn btn-icon btn-add-cal"
          aria-label={`Add ${ev.headliner} to my calendar`}
          title="Add to my calendar"
          onClick={() =>
            downloadFilteredIcs([ev], ev.headliner, `${normalizeForCompare(ev.headliner).slice(0, 40) || 'show'}.ics`)
          }
        >
          <CalendarPlus size={15} />
        </button>
      </div>
    </article>
  );
}

export default function App() {
  const [data, setData] = useState<CalendarPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const today = useMemo(chicagoToday, []);
  const initial = useMemo(readUrlState, []);

  // Filters
  const [selectedCorridor, setSelectedCorridor] = useState<string>(initial.area);
  const [selectedVenueIds, setSelectedVenueIds] = useState<string[]>(initial.venues);
  const [selectedGenres, setSelectedGenres] = useState<string[]>(initial.genres);
  const [maxDistance, setMaxDistance] = useState<number>(initial.within);
  const [searchQuery, setSearchQuery] = useState<string>(initial.q);
  const [viewMode, setViewMode] = useState<ViewMode>(initial.view);
  const [when, setWhen] = useState<WhenFilter>(initial.when);
  const [freeOnly, setFreeOnly] = useState(initial.free);
  const [filtersOpen, setFiltersOpen] = useState(false); // phones only; always open on wider screens
  const [venuesOpen, setVenuesOpen] = useState(false);
  const [venueQuery, setVenueQuery] = useState('');
  const [agendaDays, setAgendaDays] = useState(AGENDA_PAGE_DAYS);

  const [currentMonth, setCurrentMonth] = useState<{ year: number; month: number }>(() => {
    const [y, m] = today.split('-').map(Number);
    return { year: y, month: m - 1 };
  });
  const [selectedDate, setSelectedDate] = useState<string>(today);
  const [activeSpotifyEmbed, setActiveSpotifyEmbed] = useState<string | null>(null);
  const lineupRef = useRef<HTMLElement | null>(null);
  const monthStripRef = useRef<HTMLDivElement | null>(null);

  // Favorite venue lists and the taste profile are kept in this browser only
  const [venueLists, setVenueLists] = useState<VenueList[]>(loadVenueLists);
  const [listEditor, setListEditor] = useState<{ list: VenueList | null } | null>(null);
  const [tasteProfile, setTasteProfile] = useState<TasteProfile | null>(loadTasteProfile);
  const [spotifyOpen, setSpotifyOpen] = useState(false);
  const [spotifyNotice, setSpotifyNotice] = useState<string | null>(null);
  const [syncNotice, setSyncNotice] = useState<{
    text: string;
    actionUrl?: string;
    actionLabel?: string;
  } | null>(null);
  const [forYouLimit, setForYouLimit] = useState(FOR_YOU_PAGE);
  const syncPollTimerRef = useRef<number | null>(null);

  // Audio player for 30s track previews. One element is reused so a tap-unlocked
  // element stays unlocked on mobile browsers.
  const [preview, setPreview] = useState<{ id: string; status: PreviewStatus } | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const previewRequest = useRef(0);

  useEffect(() => {
    loadCalendarData();
    // Spotify redirects back to this page with ?code=… after login
    completeSpotifyCallbackIfPresent((msg) => setSpotifyNotice(msg))
      .then((profile) => {
        if (!profile) return;
        setTasteProfile(profile);
        setViewMode('foryou');
        setSpotifyNotice(null);
      })
      .catch((err) => setSpotifyNotice(err?.message || 'Spotify sync failed.'));

    return () => {
      if (syncPollTimerRef.current) window.clearTimeout(syncPollTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const current = new URLSearchParams(window.location.search);
    // Leave Spotify's login response alone until it has been read
    if (current.has('code') || current.has('error')) return;
    const params = new URLSearchParams();
    if (viewMode !== 'month') params.set('view', viewMode);
    if (when !== 'any') params.set('when', when);
    if (freeOnly) params.set('free', '1');
    if (selectedGenres.length) params.set('genre', selectedGenres.join(','));
    if (selectedVenueIds.length) params.set('venue', selectedVenueIds.join(','));
    if (selectedCorridor !== 'ALL') params.set('area', selectedCorridor);
    if (maxDistance < 10) params.set('within', String(maxDistance));
    if (searchQuery.trim()) params.set('q', searchQuery.trim());
    const query = params.toString().replace(/%2C/g, ',');
    window.history.replaceState(null, '', `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`);
  }, [viewMode, when, freeOnly, selectedGenres, selectedVenueIds, selectedCorridor, maxDistance, searchQuery]);

  // Dialogs close on Escape and hold the page still behind them
  const dialogOpen = Boolean(listEditor) || spotifyOpen;
  useEffect(() => {
    if (!dialogOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setListEditor(null);
      setSpotifyOpen(false);
    };
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', onKey);
    };
  }, [dialogOpen]);

  async function loadCalendarData() {
    try {
      setLoading(true);
      // Try live backend API first, fallback to bundled static snapshot
      let res = IS_STATIC
        ? null
        : await fetch(`${BASE}api/calendar`, { cache: 'no-store' }).catch(() => null);
      if (!res || !res.ok) {
        res = await fetch(`${BASE}events_snapshot.json`, { cache: 'no-store' });
      }
      const json: CalendarPayload = await res.json();
      setData(json);
    } catch (err) {
      console.error('Failed to load calendar:', err);
    } finally {
      setLoading(false);
    }
  }

  async function fetchFreshSnapshot(): Promise<CalendarPayload> {
    const res = await fetch(`${BASE}events_snapshot.json?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function checkRemoteSyncRun(): Promise<{ running: boolean; htmlUrl?: string }> {
    try {
      const res = await fetch(SYNC_WORKFLOW_API, { cache: 'no-store' });
      if (!res.ok) return { running: false };
      const json = await res.json();
      const latest = json.workflow_runs?.[0];
      if (!latest) return { running: false };
      const active = latest.status === 'in_progress' || latest.status === 'queued';
      return { running: active, htmlUrl: latest.html_url || SYNC_WORKFLOW_URL };
    } catch {
      return { running: false };
    }
  }

  function scheduleStaticSyncPoll(prevSyncedAt: string, attemptsLeft: number) {
    if (syncPollTimerRef.current) window.clearTimeout(syncPollTimerRef.current);
    if (attemptsLeft <= 0) return;
    syncPollTimerRef.current = window.setTimeout(async () => {
      try {
        const latest = await fetchFreshSnapshot();
        if (latest.lastSyncedAt !== prevSyncedAt) {
          setData(latest);
          setSyncNotice({
            text: `Synced! Loaded ${latest.events.length} upcoming shows across ${latest.venues.length} venues (${formatRelativeSync(latest.lastSyncedAt)}).`,
          });
          return;
        }
        const run = await checkRemoteSyncRun();
        if (run.running) {
          scheduleStaticSyncPoll(prevSyncedAt, attemptsLeft - 1);
        } else {
          setSyncNotice({
            text: `Up to date · ${latest.events.length} shows (synced ${formatRelativeSync(latest.lastSyncedAt)} · auto-syncs every 6h).`,
            actionUrl: SYNC_WORKFLOW_URL,
            actionLabel: 'Run live scrape',
          });
        }
      } catch {
        // ignore background poll errors
      }
    }, 10_000);
  }

  async function handleManualSync() {
    if (syncPollTimerRef.current) window.clearTimeout(syncPollTimerRef.current);
    const prevCount = data?.events.length || 0;
    const prevSyncedAt = data?.lastSyncedAt || '';

    try {
      setSyncing(true);
      if (!IS_STATIC) {
        const res = await fetch(`${BASE}api/sync`, { method: 'POST' });
        if (res.ok) {
          const updated: CalendarPayload = await res.json();
          setData(updated);
          const diff = updated.events.length - prevCount;
          const diffLabel = diff > 0 ? ` (+${diff} new)` : '';
          setSyncNotice({
            text: `Synced ${updated.events.length} shows across ${updated.venues.length} venues${diffLabel}.`,
          });
          return;
        }
      }

      // Static GitHub Pages (or API fallback): fetch cache-busted snapshot & check live CI sync
      const updated = await fetchFreshSnapshot();
      setData(updated);
      const isNewer = Boolean(prevSyncedAt && updated.lastSyncedAt !== prevSyncedAt);
      const diff = updated.events.length - prevCount;
      const run = await checkRemoteSyncRun();

      if (run.running) {
        setSyncNotice({
          text: 'A live venue sync is running right now — this page will refresh automatically once it publishes.',
          actionUrl: run.htmlUrl || SYNC_WORKFLOW_URL,
          actionLabel: 'Watch sync',
        });
        scheduleStaticSyncPoll(updated.lastSyncedAt, 12);
      } else if (isNewer) {
        const diffLabel = diff > 0 ? ` (+${diff} new)` : '';
        setSyncNotice({
          text: `Updated! Loaded ${updated.events.length} shows${diffLabel} (synced ${formatRelativeSync(updated.lastSyncedAt)}).`,
        });
      } else {
        setSyncNotice({
          text: `Up to date · ${updated.events.length} shows (synced ${formatRelativeSync(updated.lastSyncedAt)} · auto-syncs every 6h).`,
          actionUrl: SYNC_WORKFLOW_URL,
          actionLabel: 'Run live scrape',
        });
      }
    } catch (err) {
      console.error('Sync failed:', err);
      setSyncNotice({ text: 'Couldn’t check for updates right now. Try again in a moment.' });
    } finally {
      setSyncing(false);
    }
  }

  async function toggleAudioPreview(ev: MusicEvent) {
    const audio = audioRef.current ?? (audioRef.current = new Audio());
    const request = ++previewRequest.current;
    audio.onended = null;
    audio.pause();

    if (preview?.id === ev.id && preview.status !== 'error') {
      setPreview(null);
      return;
    }

    setPreview({ id: ev.id, status: 'loading' });
    try {
      let url = ev.previewAudioUrl;
      if (!url && ev.previewTrackId) {
        audio.src = silentClip();
        audio.play().catch(() => {});
        url = await fetchDeezerPreviewUrl(ev.previewTrackId);
      }
      if (request !== previewRequest.current) return;
      if (!url) throw new Error('No preview');
      audio.src = url;
      audio.onended = () => setPreview(null);
      await audio.play();
      if (request === previewRequest.current) setPreview({ id: ev.id, status: 'playing' });
    } catch (err) {
      console.error('Preview failed:', err);
      if (request === previewRequest.current) setPreview({ id: ev.id, status: 'error' });
    }
  }

  function toggleSpotifyEmbed(ev: MusicEvent) {
    setActiveSpotifyEmbed((prev) => (prev === ev.id ? null : ev.id));
  }

  function toggleVenueFilter(venueId: string) {
    setSelectedVenueIds((prev) =>
      prev.includes(venueId) ? prev.filter((id) => id !== venueId) : [...prev, venueId]
    );
  }

  function toggleGenreFilter(genreId: string) {
    setSelectedGenres((prev) =>
      prev.includes(genreId) ? prev.filter((id) => id !== genreId) : [...prev, genreId]
    );
  }

  function clearFilters() {
    setSelectedCorridor('ALL');
    setSelectedVenueIds([]);
    setSelectedGenres([]);
    setMaxDistance(10);
    setSearchQuery('');
    setWhen('any');
    setFreeOnly(false);
    setVenueQuery('');
  }

  function chooseWhen(next: WhenFilter) {
    const value = when === next ? 'any' : next;
    setWhen(value);
    // A few days read better as a list than as a mostly empty month
    if (value !== 'any' && viewMode === 'month') setViewMode('agenda');
    const range = whenRange(value, today);
    if (range) goToDate(range[0]);
  }

  function applyVenueList(list: VenueList) {
    setSelectedCorridor('ALL');
    setSelectedVenueIds(activeList?.id === list.id ? [] : [...list.venueIds]);
  }

  function saveVenueList(name: string, venueIds: string[], existingId?: string) {
    const ids = [...new Set(venueIds)];
    setVenueLists((prev) => {
      const next = existingId
        ? prev.map((l) => (l.id === existingId ? { ...l, name, venueIds: ids } : l))
        : [...prev, createVenueList(name, ids)];
      saveVenueLists(next);
      return next;
    });
    setSelectedCorridor('ALL');
    setSelectedVenueIds(ids);
    setListEditor(null);
  }

  function deleteVenueList(id: string) {
    setVenueLists((prev) => {
      const next = prev.filter((l) => l.id !== id);
      saveVenueLists(next);
      return next;
    });
    if (activeList?.id === id) setSelectedVenueIds([]);
    setListEditor(null);
  }

  function exportFilteredIcs() {
    const name = activeList ? activeList.name : 'Filtered shows';
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'shows';
    downloadFilteredIcs(filteredEvents, `Chicago Live Music · ${name}`, `chicago-music-${slug}.ics`);
  }

  function goToDate(dateStr: string) {
    const [y, m] = dateStr.split('-').map(Number);
    setCurrentMonth({ year: y, month: m - 1 });
    setSelectedDate(dateStr);
  }

  function selectDay(dateStr: string) {
    setSelectedDate(dateStr);
    // When the lineup is stacked far below a tall calendar, bring it into view
    requestAnimationFrame(() => {
      const el = lineupRef.current;
      if (el && el.getBoundingClientRect().top > window.innerHeight - 120) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });
  }

  // Snapshots can be hours old and some feeds list past dates; show today through the next 12 months
  const horizonEnd = data?.horizon?.endDate || addMonthsToDateStr(today, 12);
  const upcomingEvents = useMemo(
    () => (data?.events || []).filter((ev) => ev.date >= today && ev.date <= horizonEnd),
    [data, today, horizonEnd]
  );
  const horizonMonths = useMemo(() => {
    // The window ends mid-month a year out; skip that partial month until something is listed in it
    const last = upcomingEvents.reduce((max, ev) => (ev.date > max ? ev.date : max), addMonthsToDateStr(today, 11));
    return buildHorizonMonths(today, last);
  }, [today, upcomingEvents]);

  const tasteIndex = useMemo(() => buildTasteIndex(tasteProfile), [tasteProfile]);
  const matchById = useMemo(() => {
    const map = new Map<string, RecommendationMatch>();
    if (!tasteIndex) return map;
    for (const ev of upcomingEvents) {
      const match = scoreEventForUser(ev, tasteIndex);
      if (match) map.set(ev.id, match);
    }
    return map;
  }, [upcomingEvents, tasteIndex]);
  // Sharing a broad genre is a weak signal: it ranks the For you tab but doesn't badge every listing
  const strongMatchById = useMemo(
    () => new Map([...matchById].filter(([, m]) => m.kind !== 'genre')),
    [matchById]
  );
  const exactMatchTotal = useMemo(
    () => [...matchById.values()].filter((m) => m.kind === 'exact').length,
    [matchById]
  );

  const venueById = useMemo(
    () => new Map((data?.venues || []).map((v) => [v.id, v])),
    [data]
  );

  // A list is active when the venue selection is exactly that list
  const activeList = useMemo(() => {
    if (selectedVenueIds.length === 0) return null;
    const selected = new Set(selectedVenueIds);
    return (
      venueLists.find(
        (l) => l.venueIds.length === selected.size && l.venueIds.every((id) => selected.has(id))
      ) || null
    );
  }, [venueLists, selectedVenueIds]);

  const corridors = useMemo(() => [...new Set((data?.venues || []).map((v) => v.corridor))], [data]);

  const filteredVenues = useMemo(() => {
    if (!data?.venues) return [];
    return data.venues.filter((v) => {
      if (selectedCorridor !== 'ALL' && v.corridor !== selectedCorridor) return false;
      if (v.distanceMiles > maxDistance) return false;
      return true;
    });
  }, [data, selectedCorridor, maxDistance]);

  const venueGroups = useMemo(() => {
    const q = venueQuery.trim().toLowerCase();
    return corridors
      .map((corridor) => ({
        corridor,
        venues: filteredVenues
          .filter((v) => v.corridor === corridor && `${v.name} ${v.neighborhood}`.toLowerCase().includes(q))
          .sort((a, b) => a.shortName.localeCompare(b.shortName)),
      }))
      .filter((g) => g.venues.length > 0);
  }, [corridors, filteredVenues, venueQuery]);

  // Counts on genre and venue chips ignore that chip group's own selection,
  // so they show what picking another option would add
  const { filteredEvents, mapEvents, genreCounts, venueCounts } = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const filtered: MusicEvent[] = [];
    const mapEvents: MusicEvent[] = [];
    const genreCounts: Record<string, number> = {};
    const venueCounts: Record<string, number> = {};
    const range = whenRange(when, today);

    for (const ev of upcomingEvents) {
      if (selectedCorridor !== 'ALL' && ev.corridor !== selectedCorridor) continue;
      if (ev.distanceMiles > maxDistance) continue;
      if (range && (ev.date < range[0] || ev.date > range[1])) continue;
      if (freeOnly && ev.price !== 'Free') continue;
      const families = genreFamilyIds(ev.genre);
      if (q) {
        const haystack = [
          ev.headliner,
          ev.title,
          ...ev.support,
          ev.venueName,
          ev.neighborhood,
          ev.genre,
          ...families.map((id) => genreFamily(id).label),
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) continue;
      }

      const venueOk = selectedVenueIds.length === 0 || selectedVenueIds.includes(ev.venueId);
      const genreOk = selectedGenres.length === 0 || families.some((id) => selectedGenres.includes(id));

      if (venueOk) for (const id of families) genreCounts[id] = (genreCounts[id] || 0) + 1;
      if (genreOk) {
        venueCounts[ev.venueId] = (venueCounts[ev.venueId] || 0) + 1;
        mapEvents.push(ev);
      }
      if (venueOk && genreOk) filtered.push(ev);
    }
    return { filteredEvents: filtered, mapEvents, genreCounts, venueCounts };
  }, [upcomingEvents, selectedCorridor, selectedVenueIds, selectedGenres, maxDistance, searchQuery, when, freeOnly, today]);

  // Group events by YYYY-MM-DD, with shows matching the taste profile first
  const eventsByDate = useMemo(() => {
    const map: Record<string, MusicEvent[]> = {};
    for (const ev of filteredEvents) {
      if (!map[ev.date]) map[ev.date] = [];
      map[ev.date].push(ev);
    }
    if (strongMatchById.size > 0) {
      for (const day of Object.values(map)) {
        day.sort((a, b) => (strongMatchById.get(b.id)?.score || 0) - (strongMatchById.get(a.id)?.score || 0));
      }
    }
    return map;
  }, [filteredEvents, strongMatchById]);

  const monthCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const ev of filteredEvents) {
      const key = ev.date.slice(0, 7);
      counts[key] = (counts[key] || 0) + 1;
    }
    return counts;
  }, [filteredEvents]);

  const forYou = useMemo(() => {
    const exact: MusicEvent[] = [];
    const recommended: MusicEvent[] = [];
    for (const ev of filteredEvents) {
      const match = matchById.get(ev.id);
      if (!match) continue;
      (match.kind === 'exact' ? exact : recommended).push(ev);
    }
    recommended.sort(
      (a, b) => matchById.get(b.id)!.score - matchById.get(a.id)!.score || a.date.localeCompare(b.date)
    );
    return { exact, recommended };
  }, [filteredEvents, matchById]);

  const sortedDates = useMemo(() => Object.keys(eventsByDate).sort(), [eventsByDate]);

  // Build calendar cells for currentMonth
  const calendarDays = useMemo(() => {
    const { year, month } = currentMonth;
    const firstDayOfMonth = new Date(year, month, 1);
    const lastDayOfMonth = new Date(year, month + 1, 0);
    const startOffset = firstDayOfMonth.getDay();
    const totalDays = lastDayOfMonth.getDate();

    const cells: Array<{ dateStr: string; dayNum: number; inMonth: boolean }> = [];

    // Previous month padding
    const prevMonthLastDate = new Date(year, month, 0).getDate();
    for (let i = startOffset - 1; i >= 0; i--) {
      const d = prevMonthLastDate - i;
      const pm = month === 0 ? 12 : month;
      const py = month === 0 ? year - 1 : year;
      cells.push({
        dateStr: `${py}-${String(pm).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
        dayNum: d,
        inMonth: false,
      });
    }

    // Current month days
    for (let d = 1; d <= totalDays; d++) {
      cells.push({
        dateStr: `${year}-${String(month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
        dayNum: d,
        inMonth: true,
      });
    }

    // Next month padding to complete the last week row
    const remainder = (7 - (cells.length % 7)) % 7;
    for (let d = 1; d <= remainder; d++) {
      const nm = month === 11 ? 1 : month + 2;
      const ny = month === 11 ? year + 1 : year;
      cells.push({
        dateStr: `${ny}-${String(nm).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
        dayNum: d,
        inMonth: false,
      });
    }

    // Weeks that are entirely over only push tonight down the page.
    return cells.filter((_, i) => cells[i - (i % 7) + 6].dateStr >= today);
  }, [currentMonth, today]);

  const selectedDayEvents = eventsByDate[selectedDate] || [];
  const nextDateWithShows = sortedDates.find((d) => d > selectedDate) || sortedDates[0];
  const tonightCount = (eventsByDate[today] || []).length;
  const previewCount = useMemo(
    () => filteredEvents.filter((e) => e.previewAudioUrl || e.previewTrackId).length,
    [filteredEvents]
  );

  const activeFilterCount =
    selectedGenres.length +
    selectedVenueIds.length +
    (selectedCorridor !== 'ALL' ? 1 : 0) +
    (maxDistance < 10 ? 1 : 0) +
    (searchQuery.trim() ? 1 : 0) +
    (when !== 'any' ? 1 : 0) +
    (freeOnly ? 1 : 0);

  // Filters tucked inside the collapsible panel on phones
  const panelFilterCount =
    selectedGenres.length +
    (selectedVenueIds.length > 0 ? 1 : 0) +
    (selectedCorridor !== 'ALL' ? 1 : 0) +
    (maxDistance < 10 ? 1 : 0);

  const currentMonthKey = `${currentMonth.year}-${String(currentMonth.month + 1).padStart(2, '0')}`;
  const atFirstMonth = currentMonthKey <= (horizonMonths[0]?.key || '');
  const atLastMonth = currentMonthKey >= (horizonMonths[horizonMonths.length - 1]?.key || '');

  // Keep the selected month chip visible in the sideways-scrolling strip
  useEffect(() => {
    const strip = monthStripRef.current;
    const chip = strip?.querySelector<HTMLElement>('.month-chip.active');
    if (strip && chip) {
      strip.scrollLeft = chip.offsetLeft - strip.clientWidth / 2 + chip.clientWidth / 2;
    }
  }, [currentMonthKey, viewMode, data]);

  function changeMonth(delta: number) {
    setCurrentMonth((prev) => {
      let m = prev.month + delta;
      let y = prev.year;
      if (m < 0) {
        m = 11;
        y -= 1;
      } else if (m > 11) {
        m = 0;
        y += 1;
      }
      return { year: y, month: m };
    });
  }

  const monthLabel = new Date(currentMonth.year, currentMonth.month, 1).toLocaleDateString('en-US', {
    month: 'long',
    year: 'numeric',
  });

  if (loading && !data) {
    return (
      <div className="app-shell loading-screen">
        <RefreshCw size={32} className="spin" />
        <p>Loading the lineup…</p>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="app-shell loading-screen">
        <p>Couldn’t load the calendar. Refresh to try again.</p>
      </div>
    );
  }

  const cardProps = {
    activeGenres: selectedGenres,
    onTogglePreview: toggleAudioPreview,
    onToggleEmbed: toggleSpotifyEmbed,
    onToggleGenre: toggleGenreFilter,
  };

  return (
    <div className="app-shell">
      {/* Header */}
      <header className="hero">
        <div className="hero-main">
          <span className="hero-eyebrow">
            <MapPin size={13} /> Ward 1 · Wicker Park / Logan Square · within 10 mi
          </span>
          <h1>
            Chicago Live Music <em>Calendar</em>
          </h1>
          <p className="hero-subtitle">
            Every show at {data.venues.length} stages, from the Salt Shed, Empty Bottle and Thalia Hall to the
            Green Mill, Kingston Mines and the United Center.
          </p>
          <div className="hero-actions">
            <button
              className="btn"
              onClick={handleManualSync}
              disabled={syncing}
              title={
                IS_STATIC
                  ? 'Check for newly synced shows and reload the latest schedule'
                  : 'Re-scrape all Chicago venues for the latest shows'
              }
            >
              <RefreshCw size={15} className={syncing ? 'spin' : ''} />
              {syncing ? 'Syncing…' : 'Refresh shows'}
            </button>
            <button
              className="btn btn-spotify"
              onClick={() => (tasteProfile ? setViewMode('foryou') : setSpotifyOpen(true))}
            >
              <Sparkles size={15} />
              {tasteProfile ? `For you · ${strongMatchById.size}` : 'Match my Spotify'}
            </button>
            {activeFilterCount > 0 ? (
              <button
                className="btn btn-export"
                aria-label={`Export ${filteredEvents.length} shows to a calendar file`}
                onClick={exportFilteredIcs}
                disabled={filteredEvents.length === 0}
              >
                <Download size={15} />
                <span>Export {filteredEvents.length} shows</span>
              </button>
            ) : (
              <a
                className="btn btn-export"
                aria-label="Export all shows to a calendar file"
                href={IS_STATIC ? `${BASE}calendar.ics` : `${BASE}api/calendar.ics`}
                download="chicago-ward1-music.ics"
              >
                <Download size={15} />
                <span>Export .ics</span>
              </a>
            )}
            <span className="hero-updated">
              Updated{' '}
              {new Date(data.lastSyncedAt).toLocaleString('en-US', {
                month: 'short',
                day: 'numeric',
                hour: 'numeric',
                minute: '2-digit',
              })}
            </span>
          </div>
        </div>

        <dl className="hero-stats">
          <div className="stat">
            <dt>Shows</dt>
            <dd>{filteredEvents.length}</dd>
          </div>
          <div className="stat">
            <dt>Tonight</dt>
            <dd>{tonightCount}</dd>
          </div>
          <div className="stat">
            <dt>Venues</dt>
            <dd>{filteredVenues.length}</dd>
          </div>
          <div className="stat">
            <dt>Previews</dt>
            <dd>{previewCount}</dd>
          </div>
        </dl>
      </header>

      {syncNotice && (
        <div className="notice-bar notice-sync" role="status">
          <span>{syncNotice.text}</span>
          <div className="notice-actions">
            {syncNotice.actionUrl && syncNotice.actionLabel && (
              <a
                className="btn btn-sm"
                href={syncNotice.actionUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                {syncNotice.actionLabel}
                <ExternalLink size={12} />
              </a>
            )}
            <button className="link-btn" onClick={() => setSyncNotice(null)} aria-label="Dismiss">
              <X size={14} />
            </button>
          </div>
        </div>
      )}

      {spotifyNotice && (
        <div className="notice-bar" role="status">
          <span>{spotifyNotice}</span>
          <button className="link-btn" onClick={() => setSpotifyNotice(null)} aria-label="Dismiss">
            <X size={14} />
          </button>
        </div>
      )}

      {/* Filter Bar */}
      <section className="toolbar">
        <div className="toolbar-top">
          <div className="search-box">
            <Search size={16} className="search-icon" />
            <input
              type="search"
              placeholder="Search artist, venue or genre"
              aria-label="Search artist, venue or genre"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery && (
              <button className="search-clear" onClick={() => setSearchQuery('')} aria-label="Clear search">
                <X size={15} />
              </button>
            )}
          </div>

          <div className="view-switch" role="tablist" aria-label="View">
            <button
              role="tab"
              aria-selected={viewMode === 'month'}
              className={viewMode === 'month' ? 'active' : ''}
              onClick={() => setViewMode('month')}
            >
              <CalendarIcon size={15} /> Calendar
            </button>
            <button
              role="tab"
              aria-selected={viewMode === 'agenda'}
              className={viewMode === 'agenda' ? 'active' : ''}
              onClick={() => setViewMode('agenda')}
            >
              <List size={15} /> Lineup
            </button>
            <button
              role="tab"
              aria-selected={viewMode === 'foryou'}
              className={viewMode === 'foryou' ? 'active' : ''}
              onClick={() => setViewMode('foryou')}
            >
              <Sparkles size={15} /> For you
            </button>
            <button
              role="tab"
              aria-selected={viewMode === 'radar'}
              className={viewMode === 'radar' ? 'active' : ''}
              onClick={() => setViewMode('radar')}
            >
              <Compass size={15} /> Map
            </button>
          </div>
        </div>

        <div className="quick-row">
          <div className="quick-chips" role="group" aria-label="When">
            {WHEN_OPTIONS.map((o) => (
              <button
                key={o.id}
                className={`pill ${when === o.id ? 'active' : ''}`}
                aria-pressed={when === o.id}
                onClick={() => chooseWhen(o.id)}
              >
                {o.label}
              </button>
            ))}
            <button
              className={`pill ${freeOnly ? 'active' : ''}`}
              aria-pressed={freeOnly}
              onClick={() => setFreeOnly((f) => !f)}
            >
              Free
            </button>
          </div>
          <button
            className={`btn filters-toggle ${filtersOpen ? 'open' : ''}`}
            aria-expanded={filtersOpen}
            aria-controls="filter-panel"
            onClick={() => setFiltersOpen((o) => !o)}
          >
            <SlidersHorizontal size={15} /> {filtersOpen ? 'Hide filters' : 'More filters'}
            {panelFilterCount > 0 && <span className="filters-count">{panelFilterCount}</span>}
          </button>
        </div>

        <div id="filter-panel" className={`filter-panel ${filtersOpen ? 'open' : ''}`}>
        <div className="filter-group">
          <span className="filter-label">Genre</span>
          <div className="chip-row">
            {[...GENRE_FAMILIES, OTHER_GENRE].map((g) => {
              const count = genreCounts[g.id] || 0;
              const active = selectedGenres.includes(g.id);
              if (count === 0 && !active) return null;
              return (
                <button
                  key={g.id}
                  className={`pill ${active ? 'active' : ''}`}
                  style={{ '--chip-color': g.color } as React.CSSProperties}
                  aria-pressed={active}
                  onClick={() => toggleGenreFilter(g.id)}
                >
                  <span className="dot" style={{ backgroundColor: g.color }} />
                  {g.label}
                  <span className="count">{count}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="filter-group">
          <span className="filter-label">Area</span>
          <div className="chip-row">
            {['ALL', ...corridors].map((corr) => (
              <button
                key={corr}
                className={`pill ${selectedCorridor === corr ? 'active' : ''}`}
                aria-pressed={selectedCorridor === corr}
                onClick={() => {
                  setSelectedCorridor(corr);
                  setSelectedVenueIds([]);
                }}
              >
                {corr === 'ALL' ? 'Everywhere' : corr}
              </button>
            ))}
          </div>
        </div>

        <div className="filter-group">
          <span className="filter-label">My lists</span>
          <div className="chip-row">
            {venueLists.map((list) => {
              const active = activeList?.id === list.id;
              const showCount = list.venueIds.reduce((n, id) => n + (venueCounts[id] || 0), 0);
              const venueNames = list.venueIds.map((id) => venueById.get(id)?.shortName || id).join(', ');
              return (
                <span key={list.id} className={`list-pill ${active ? 'active' : ''}`}>
                  <button
                    className="list-pill-main"
                    aria-pressed={active}
                    onClick={() => applyVenueList(list)}
                    title={venueNames}
                  >
                    <Star size={13} className="list-star" />
                    {list.name}
                    <span className="count">{showCount}</span>
                  </button>
                  <button
                    className="list-pill-edit"
                    aria-label={`Edit ${list.name}`}
                    onClick={() => setListEditor({ list })}
                  >
                    <Pencil size={12} />
                  </button>
                </span>
              );
            })}
            <button className="pill pill-dashed" onClick={() => setListEditor({ list: null })}>
              <Plus size={14} />
              {selectedVenueIds.length > 0 && !activeList
                ? `Save ${selectedVenueIds.length} venues as a list`
                : 'New list'}
            </button>
          </div>
        </div>

        <div className="filter-group">
          <span className="filter-label">Venues</span>
          <div className="venue-controls">
            <button
              className={`pill ${selectedVenueIds.length > 0 ? 'active' : ''}`}
              aria-expanded={venuesOpen}
              onClick={() => setVenuesOpen((o) => !o)}
            >
              {activeList
                ? `${activeList.name} · ${selectedVenueIds.length}`
                : selectedVenueIds.length > 0
                ? `${selectedVenueIds.length} selected`
                : `All ${filteredVenues.length} venues`}
              <ChevronDown size={14} className={venuesOpen ? 'flip' : ''} />
            </button>
            <label className="distance-control">
              <span>
                Within <strong>{maxDistance} mi</strong>
              </span>
              <input
                type="range"
                min={1}
                max={10}
                step={0.5}
                value={maxDistance}
                onChange={(e) => setMaxDistance(parseFloat(e.target.value))}
              />
            </label>
          </div>
        </div>

        {venuesOpen && (
          <div className="venue-picker">
            <input
              type="search"
              className="text-input text-input-sm"
              placeholder={`Find one of ${filteredVenues.length} venues`}
              aria-label="Find a venue"
              value={venueQuery}
              onChange={(e) => setVenueQuery(e.target.value)}
            />
            {venueGroups.length === 0 && <p className="venue-picker-none">No venue matches “{venueQuery}”.</p>}
            {venueGroups.map((group) => (
              <div key={group.corridor} className="venue-group">
                <h3>{group.corridor}</h3>
                <div className="venue-group-chips">
                  {group.venues.map((v) => {
                    const active = selectedVenueIds.includes(v.id);
                    return (
                      <button
                        key={v.id}
                        className={`venue-chip ${active ? 'active' : ''}`}
                        aria-pressed={active}
                        onClick={() => toggleVenueFilter(v.id)}
                        title={`${v.name} • ${v.address} (${v.distanceMiles} mi from Ward 1)`}
                      >
                        <span className="dot" style={{ backgroundColor: v.color }} />
                        {v.shortName}
                        <span className="count">{venueCounts[v.id] || 0}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
        </div>

        <div className="filter-summary">
          <span>
            <strong>{filteredEvents.length}</strong> {filteredEvents.length === 1 ? 'show' : 'shows'}
            {activeFilterCount > 0 ? ' match' : ' coming up'}
          </span>
          {activeFilterCount > 0 && (
            <button className="link-btn" onClick={clearFilters}>
              <X size={13} /> Clear filters
            </button>
          )}
        </div>
      </section>

      {/* Workspace: Calendar / Agenda / Radar + Daily Lineup */}
      <div
        className={`main-workspace ${viewMode === 'agenda' || viewMode === 'foryou' ? 'single' : ''}`}
      >
        <div className="calendar-panel">
          {viewMode === 'month' && (
            <>
              <div className="calendar-nav">
                <div className="month-stepper">
                  <button
                    className="btn btn-icon"
                    onClick={() => changeMonth(-1)}
                    disabled={atFirstMonth}
                    aria-label="Previous month"
                  >
                    <ChevronLeft size={18} />
                  </button>
                  <h2 className="month-title">{monthLabel}</h2>
                  <button
                    className="btn btn-icon"
                    onClick={() => changeMonth(1)}
                    disabled={atLastMonth}
                    aria-label="Next month"
                  >
                    <ChevronRight size={18} />
                  </button>
                </div>
                <button className="btn" onClick={() => goToDate(today)}>
                  Today
                </button>
              </div>

              <div className="month-strip" ref={monthStripRef} aria-label="Next 12 months">
                {horizonMonths.map((m) => {
                  const active = m.key === currentMonthKey;
                  const count = monthCounts[m.key] || 0;
                  return (
                    <button
                      key={m.key}
                      className={`month-chip ${active ? 'active' : ''} ${count === 0 ? 'empty' : ''}`}
                      aria-pressed={active}
                      onClick={() => setCurrentMonth({ year: m.year, month: m.month })}
                    >
                      <span className="month-chip-label">
                        {m.shortLabel}
                        {m.yearSuffix}
                      </span>
                      <span className="month-chip-count">{count}</span>
                    </button>
                  );
                })}
              </div>

              <div className="weekday-header">
                {WEEKDAYS.map((d) => (
                  <div key={d} className="weekday-cell">
                    {d}
                  </div>
                ))}
              </div>

              <div className="month-grid">
                {calendarDays.map((cell) => {
                  const dayEvents = eventsByDate[cell.dateStr] || [];
                  const isSelected = selectedDate === cell.dateStr;
                  const isToday = cell.dateStr === today;
                  const visibleBadges = dayEvents.slice(0, 3);
                  const hiddenCount = dayEvents.length - visibleBadges.length;

                  return (
                    <button
                      key={cell.dateStr}
                      className={`day-cell ${!cell.inMonth ? 'outside-month' : ''} ${
                        isSelected ? 'selected-day' : ''
                      } ${isToday ? 'today' : ''} ${cell.dateStr < today ? 'past' : ''}`}
                      aria-label={`${formatDate(cell.dateStr, { month: 'long', day: 'numeric' })}, ${
                        dayEvents.length
                      } shows`}
                      aria-pressed={isSelected}
                      onClick={() => selectDay(cell.dateStr)}
                    >
                      <span className="day-cell-header">
                        <span className="day-number">{cell.dayNum}</span>
                        {dayEvents.length > 0 && (
                          <span className="day-show-count">
                            {dayEvents.length}
                            <span className="day-show-word"> {dayEvents.length === 1 ? 'show' : 'shows'}</span>
                          </span>
                        )}
                      </span>

                      {visibleBadges.map((ev) => (
                        <span
                          key={ev.id}
                          className={`event-badge ${strongMatchById.get(ev.id)?.kind === 'exact' ? 'is-favorite' : ''}`}
                          style={{ borderLeftColor: ev.venueColor }}
                        >
                          <span className="event-badge-artist">
                            {strongMatchById.has(ev.id) && <Sparkles size={9} className="badge-spark" />}
                            {ev.headliner}
                          </span>
                          <span className="event-badge-venue">{ev.venueShort}</span>
                        </span>
                      ))}
                      {hiddenCount > 0 && <span className="more-shows-pill">+{hiddenCount} more</span>}

                      {/* Compact marker row used instead of badges on small screens */}
                      {dayEvents.length > 0 && (
                        <span className="day-dots">
                          {visibleBadges.map((ev) => (
                            <span key={ev.id} className="dot" style={{ backgroundColor: ev.venueColor }} />
                          ))}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </>
          )}

          {viewMode === 'agenda' && (
            <div className="agenda-list">
              {sortedDates.length === 0 && (
                <div className="empty-state">
                  No shows match these filters.
                  <button className="link-btn" onClick={clearFilters}>
                    Clear filters
                  </button>
                </div>
              )}
              {sortedDates.slice(0, agendaDays).map((dateStr) => {
                const dayEvs = eventsByDate[dateStr];
                return (
                  <section key={dateStr} className="agenda-day-group">
                    <h3 className="agenda-day-header">
                      <span>
                        {dateStr === today
                          ? 'Tonight · '
                          : ''}
                        {formatShowDate(dateStr, today)}
                      </span>
                      <span className="agenda-day-count">
                        {dayEvs.length} {dayEvs.length === 1 ? 'show' : 'shows'}
                      </span>
                    </h3>
                    <div className="agenda-cards-grid">
                      {dayEvs.map((ev) => (
                        <ShowCard
                          key={ev.id}
                          ev={ev}
                          previewStatus={preview?.id === ev.id ? preview.status : 'idle'}
                          embedOpen={activeSpotifyEmbed === ev.id}
                          match={strongMatchById.get(ev.id)}
                          {...cardProps}
                        />
                      ))}
                    </div>
                  </section>
                );
              })}
              {sortedDates.length > agendaDays && (
                <button className="btn load-more" onClick={() => setAgendaDays((n) => n + AGENDA_PAGE_DAYS)}>
                  Show more days
                </button>
              )}
            </div>
          )}

          {viewMode === 'foryou' && (
            <div className="foryou-panel">
              {!tasteProfile ? (
                <div className="foryou-empty">
                  <Sparkles size={28} />
                  <h3>Shows picked for your taste</h3>
                  <p>
                    Connect Spotify to pull your top and followed artists, or type in a few artists you
                    like. Their Chicago dates and similar acts over the next 12 months show up here.
                  </p>
                  <button className="btn btn-spotify-solid" onClick={() => setSpotifyOpen(true)}>
                    <Headphones size={15} /> Connect Spotify or add artists
                  </button>
                </div>
              ) : (
                <>
                  <div className="foryou-head">
                    <div>
                      <h3>
                        {tasteProfile.mode === 'spotify' && tasteProfile.displayName
                          ? `For ${tasteProfile.displayName}`
                          : 'Picked for you'}
                      </h3>
                      <p>
                        Based on {tasteProfile.artists.length} artists
                        {activeFilterCount > 0 ? ' · within your current filters' : ''}
                      </p>
                    </div>
                    <button className="btn btn-spotify" onClick={() => setSpotifyOpen(true)}>
                      <Headphones size={14} /> Manage
                    </button>
                  </div>

                  <section className="foryou-section">
                    <h4 className="foryou-section-title">
                      Your artists in Chicago <span>{forYou.exact.length}</span>
                    </h4>
                    {forYou.exact.length === 0 ? (
                      <p className="foryou-none">
                        None of your artists have a listed date in the next 12 months yet.
                      </p>
                    ) : (
                      <div className="agenda-cards-grid">
                        {forYou.exact.map((ev) => (
                          <ShowCard
                            key={ev.id}
                            ev={ev}
                            previewStatus={preview?.id === ev.id ? preview.status : 'idle'}
                            embedOpen={activeSpotifyEmbed === ev.id}
                            match={matchById.get(ev.id)}
                            dateLabel={formatShowDate(ev.date, today, 'short')}
                            {...cardProps}
                          />
                        ))}
                      </div>
                    )}
                  </section>

                  <section className="foryou-section">
                    <h4 className="foryou-section-title">
                      You might like <span>{forYou.recommended.length}</span>
                    </h4>
                    {forYou.recommended.length === 0 ? (
                      <p className="foryou-none">
                        No similar-artist matches yet. Adding more artists widens the net.
                      </p>
                    ) : (
                      <div className="agenda-cards-grid">
                        {forYou.recommended.slice(0, forYouLimit).map((ev) => (
                          <ShowCard
                            key={ev.id}
                            ev={ev}
                            previewStatus={preview?.id === ev.id ? preview.status : 'idle'}
                            embedOpen={activeSpotifyEmbed === ev.id}
                            match={matchById.get(ev.id)}
                            dateLabel={formatShowDate(ev.date, today, 'short')}
                            {...cardProps}
                          />
                        ))}
                      </div>
                    )}
                    {forYou.recommended.length > forYouLimit && (
                      <button className="btn load-more" onClick={() => setForYouLimit((n) => n + FOR_YOU_PAGE)}>
                        Show more picks
                      </button>
                    )}
                  </section>
                </>
              )}
            </div>
          )}

          {viewMode === 'radar' && (
            <VenueMap
              venues={filteredVenues}
              wardCenter={data.wardCenter}
              selectedVenueIds={selectedVenueIds}
              venueCounts={venueCounts}
              events={mapEvents}
              selectedDate={selectedDate}
              maxDistance={maxDistance}
              onToggleVenue={toggleVenueFilter}
              onFocusVenueCalendar={(id) => {
                setSelectedVenueIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
                setViewMode('month');
              }}
            />
          )}
        </div>

        {/* Sidebar: selected date lineup */}
        {(viewMode === 'month' || viewMode === 'radar') && (
          <aside className="lineup-sidebar" ref={lineupRef}>
            <div className="lineup-header">
              <span className="filter-label">{selectedDate === today ? 'Tonight' : 'Lineup'}</span>
              <h2>{formatShowDate(selectedDate, today)}</h2>
              <p>
                {selectedDayEvents.length} {selectedDayEvents.length === 1 ? 'show' : 'shows'}
                {activeFilterCount > 0 ? ' matching your filters' : ''}
              </p>
            </div>

            {selectedDayEvents.length === 0 ? (
              <div className="empty-state">
                {activeFilterCount > 0 ? 'Nothing matches your filters on this date.' : 'No shows listed on this date.'}
                {nextDateWithShows && (
                  <button className="btn" onClick={() => goToDate(nextDateWithShows)}>
                    Jump to {formatShowDate(nextDateWithShows, today, 'short')}
                  </button>
                )}
                {activeFilterCount > 0 && (
                  <button className="link-btn" onClick={clearFilters}>
                    Clear filters
                  </button>
                )}
              </div>
            ) : (
              selectedDayEvents.map((ev) => (
                <ShowCard
                  key={ev.id}
                  ev={ev}
                  previewStatus={preview?.id === ev.id ? preview.status : 'idle'}
                  embedOpen={activeSpotifyEmbed === ev.id}
                  match={strongMatchById.get(ev.id)}
                  {...cardProps}
                />
              ))
            )}
          </aside>
        )}
      </div>

      {listEditor && (
        <VenueListModal
          venues={data.venues}
          initialList={listEditor.list}
          preselectedVenueIds={listEditor.list ? [] : selectedVenueIds}
          onSave={saveVenueList}
          onDelete={deleteVenueList}
          onClose={() => setListEditor(null)}
        />
      )}

      {spotifyOpen && (
        <SpotifySyncModal
          profile={tasteProfile}
          exactMatchCount={exactMatchTotal}
          recommendedCount={matchById.size}
          onProfileChange={setTasteProfile}
          onClose={() => setSpotifyOpen(false)}
        />
      )}

      <footer className="site-footer">
        Listings pulled from Ticketmaster, TicketWeb, DICE, <a href="https://do312.com" target="_blank" rel="noreferrer">Do312</a> and venue sites. Check the venue before you
        head out.
      </footer>
    </div>
  );
}
