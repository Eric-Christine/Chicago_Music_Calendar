// Do312 (do312.com) lists shows across the city, including rooms that publish no feed of their own.
// It loads last: where a venue's own source has the same show, Do312 only fills in what's missing.
import { makeEvent } from './sources.js';
import { chicagoParts, cleanArtistName, decodeEntities, fetchText, getTwelveMonthHorizon, nameKey } from './util.js';
import { VENUES } from './venues.js';

export const DO312_SOURCE = 'Do312';
const ORIGIN = 'https://do312.com';
const LISTINGS = ['live-music', 'parties-djs'];
const PAGE_SIZE = 50; // the most the site returns per page
const MAX_PAGES = 120;
const CONCURRENCY = 4;

// Do312's venue ids → ours. Anything else in its listings is outside the 10-mile radius
// (suburbs, Milwaukee, Indiana) or isn't a music room, and is ignored.
const VENUE_BY_DO312_ID = {
  473400: 'salt-shed', 511193: 'three-top-lounge', 496303: 'outset', 7447: 'hideout', 7444: 'subterranean',
  278143: 'chop-shop', 265887: 'concord-music-hall', 483175: 'smoke-and-mirrors', 12895: 'coles-bar',
  7450: 'the-whistler', 7445: 'the-burlington', 415910: 'sleeping-village', 431186: 'avondale-music-hall',
  7419: 'empty-bottle', 7409: 'bottom-lounge', 9231: 'cobra-lounge', 461010: 'epiphany-center',
  512305: 'garcias-chicago', 452651: 'radius', 476588: 'cermak-hall', 273829: 'thalia-hall',
  495339: 'ramova-theatre', 7438: 'reggies', 497643: 'reggies', 7429: 'lincoln-hall', 7441: 'schubas',
  7432: 'metro', 432995: 'metro', 7455: 'vic-theatre', 7435: 'park-west', 7404: 'aragon-ballroom',
  9244: 'riviera-theatre', 7426: 'house-of-blues', 9680: 'navy-pier', 484307: 'color-club',
  12914: 'rosas-lounge', 12889: 'elastic-arts', 521644: 'the-checkout', 7405: 'beat-kitchen',
  7442: 'smart-bar', 194914: 'gman-tavern', 7431: 'martyrs', 7434: 'old-town-school', 7446: 'green-mill',
  12527: 'carols-pub', 7428: 'kingston-mines', 7414: 'cubby-bear', 23276: 'wrigley-field',
  144120: 'copernicus-center', 536230: 'copernicus-center', 11401: 'joes-on-weed', 476618: 'judson-moore',
  510098: 'lemon', 137982: 'city-winery', 9247: 'united-center', 9245: 'credit-union-1-arena',
  408812: 'wintrust-arena', 9339: 'soldier-field', 9426: 'northerly-island', 12707: 'arie-crown',
  317142: 'buddy-guys', 7403: 'andys-jazz-club', 9598: 'spybar', 7411: 'chicago-theatre',
  176961: 'symphony-center', 9620: 'auditorium-theatre', 353446: 'harris-theater', 19170: 'space-evanston',
  12876: 'fitzgeralds',
  // Rooms known only through Do312
  7454: 'constellation', 9938: 'hungry-brain', 159413: 'gallery-cabaret', 9236: 'liars-club',
  471818: 'podlasie-club', 386241: 'prysm', 9507: 'sound-bar', 401266: 'winters-jazz-club',
  7407: 'blue-chicago', 492614: 'tin-roof', 491600: 'friendly-music-community', 507050: 'artango',
  278801: 'artango', 380347: 'tack-room', 437861: 'guarneri-hall', 509413: 'broken-hearts',
  522923: 'wild-hare', 511481: 'bookclub', 180776: 'logan-center', 502499: 'logan-center',
  511061: 'mandel-hall', 258787: 'rockefeller-chapel', 428489: 'tao-chicago', 516093: 'galeria',
  456578: 'le-nocturne', 9242: 'california-clipper', 13206: 'uncommon-ground', 268149: 'pianoforte',
  485382: 'distro-music-hall',
};

// Community rooms file classes and meetups under Live Music too
const NOT_MUSIC =
  /^closed\b|\b(yoga|tai chi|art by|meetup|write in|life lifing|meditation|urban hike|auditions?|poker|bingo|trivia|quiz|karaoke|comedy|stand[ -]?up|workshop|lunch program|the long walk|variety show|tournament|national \w+ day|game night|gameday|(?:fan|court|backstage) pass|replica|globetrotters|wrestl\w+|championships|dinner at|wine series|in conversation|conversation with|improv|forum|summit|closing reception|open for special|welcome to night vale|mst3 ?k)\b/i;

// The page data is a JavaScript literal, not JSON: bare keys and "void 0". It is converted, never evaluated.
function literalToJson(text) {
  return text.replace(/"(?:[^"\\]|\\.)*"|void 0|([{,])\s*([A-Za-z_$][\w$]*):/g, (match, lead, key) => {
    if (key) return `${lead}"${key}":`;
    return match === 'void 0' ? 'null' : match;
  });
}

function objectAt(text, start) {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i += 1) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i += 1;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth += 1;
    else if (c === '}' && (depth -= 1) === 0) return text.slice(start, i + 1);
  }
  throw new Error('page data cut short');
}

export function parseDo312Page(html) {
  const meta = html.match(/_meta:\{total:(\d+),page:\d+,page_size:\d+,[^}]*?total_pages:(\d+)/);
  if (!meta) throw new Error('listing data not found');
  const rows = [];
  const opener = /\{id:\d+,type:"event",/g;
  for (let m = opener.exec(html); m; m = opener.exec(html)) {
    const literal = objectAt(html, m.index);
    rows.push(JSON.parse(literalToJson(literal)));
    opener.lastIndex = m.index + literal.length;
  }
  return { total: Number(meta[1]), pages: Number(meta[2]), rows };
}

// "Act + Opener" and "Act, Opener, Opener". A single comma is ambiguous ("Mandy, Indiana"), so it isn't split.
function splitBill(title) {
  const separator = (title.match(/, /g) || []).length > 1 && !/earth, wind/i.test(title) ? /\s+[+/]\s*|,\s+/ : /\s+[+/]\s*/;
  const parts = title.split(separator).map((p) => p.trim()).filter(Boolean);
  const act = (parts[0] || title).replace(/^an? (?:evening|night) with\s+/i, '').replace(/\s+(?:solo(?: acoustic)?|acoustic|live)$/i, '');
  return {
    headliner: cleanArtistName(act) || title,
    support: parts.slice(1).filter((p) => p.length < 60 && !/^tba/i.test(p)),
  };
}

export function toDo312Event(row) {
  const venueId = VENUE_BY_DO312_ID[row.venue?.id];
  // begin_time is UTC without saying so; only the adjusted stamp carries its offset.
  // Recurring rows point at their first date, so the next occurrence is used for those.
  const start = row.tz_adjusted_begin_time;
  if (!venueId || !start || row.event_type === 'multi_day') return null;
  const title = decodeEntities(row.title);
  if (!title || NOT_MUSIC.test(title)) return null;
  const { date, time } = chicagoParts(start);
  return makeEvent(venueId, DO312_SOURCE, {
    title,
    ...splitBill(title),
    date: (row.event_type !== 'single_day' && row.occurrence_date) || date,
    // Midnight is what the site stores when nobody entered a time
    time: time === '12:00 AM' ? null : time,
    ticketUrl: `${ORIGIN}${row.permalink}`,
    imageUrl: row.image_url,
    genre: row.genres?.length ? row.genres.join(' / ') : row.category === 'Parties & DJs' ? 'DJ / Dance' : 'Live Music',
  });
}

const GENERIC_WORDS = new Set(
  'with from live tour band night show shows presents featuring feat special guest guests music party tribute performed year years eve chicago evening world open the and trio quartet quintet orchestra dance anniversary album release first second july january february march april december 2026 2027'.split(' ')
);

const distinctiveWords = (ev) =>
  new Set(
    [ev.title, ev.headliner, ...ev.support]
      .join(' ')
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length >= 4 && !GENERIC_WORDS.has(w))
  );

// Smaller rooms that ticketing feeds file under the main one; Do312 names the actual room
const MAIN_ROOM = { 'cermak-hall': 'radius', 'tack-room': 'thalia-hall' };

const GENERIC_ACT = /new year|\bnye\b|open mic|\beve\b|\bjam\b|\bnight\b|\bevening\b/i;

function sameAct(a, b) {
  const names = [a.headliner, b.headliner].map((n) => (GENERIC_ACT.test(n) ? '' : nameKey(n)));
  if (names[0].length >= 4 && names[0] === names[1]) return true;
  return (
    (names[0].length >= 7 && nameKey(b.title).includes(names[0])) || (names[1].length >= 7 && nameKey(a.title).includes(names[1]))
  );
}

/**
 * Fits Do312's listings around the other sources' shows. Returns the Do312 events that are new, after
 * filling gaps in (mergeInto) or correcting the room of (moveTo) the shows we already had.
 */
export function reconcileDo312(shows, do312Events, { mergeInto, moveTo }) {
  const byDate = new Map();
  for (const s of shows) byDate.set(s.date, [...(byDate.get(s.date) || []), s]);
  return do312Events.filter((ev) => {
    const sameDate = byDate.get(ev.date) || [];
    const words = distinctiveWords(ev);
    const sharesWord = (s) => [...distinctiveWords(s)].some((w) => words.has(w));

    const inMainRoom = sameDate.find((s) => s.venueId === MAIN_ROOM[ev.venueId] && sharesWord(s));
    if (inMainRoom) {
      moveTo(inMainRoom, ev.venueId);
      mergeInto(inMainRoom, ev);
      return false;
    }

    // Do312 rewords titles, so one shared name is enough on the same night in the same place. Failing
    // that, an identical start time means the same show, except beside an open mic in a side room.
    const here = sameDate.filter((s) => s.venueId === ev.venueId);
    const twin = here.find(sharesWord) || here.find((s) => s.time && s.time === ev.time && !/open mic/i.test(s.title));
    if (twin) {
      mergeInto(twin, ev);
      return false;
    }

    // The same act elsewhere that night means the show moved and Do312 still has the old room
    return !sameDate.some((s) => s.venueId !== ev.venueId && sameAct(ev, s));
  });
}

// Theaters and arenas also book comedians and podcasts, which Do312 can file under Music without a genre.
// There, an unlabeled act (or any act, in rooms where music is the exception) has to have a real following on a music service.
const MUSIC_FANS_MIN = 2000;
const MUSIC_ONLY = new Set(VENUES.filter((v) => v.tmSegments === 'music-only').map((v) => v.id));
const MIXED_VENUES = new Set(['park-west', ...VENUES.filter((v) => v.tmSegments && v.id !== 'city-winery').map((v) => v.id)]);

export const needsArtistCheck = (ev) =>
  ev.source === DO312_SOURCE &&
  (MUSIC_ONLY.has(ev.venueId) || (ev.genre === 'Live Music' && MIXED_VENUES.has(ev.venueId)));

export const passesArtistCheck = (ev) => !needsArtistCheck(ev) || (ev.artistFans || 0) >= MUSIC_FANS_MIN;

async function loadListing(category) {
  const load = async (page) => parseDo312Page(await fetchText(`${ORIGIN}/events/${category}/all?page_size=${PAGE_SIZE}&page=${page}`));
  const first = await load(1);
  if (first.pages > MAX_PAGES) throw new Error(`${category}: unexpected ${first.pages} pages`);
  const rows = [...first.rows];
  const queue = Array.from({ length: first.pages - 1 }, (_, i) => i + 2);
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (queue.length) {
        const page = queue.shift();
        rows.push(...(await load(page).catch(() => load(page))).rows);
      }
    })
  );
  // A partial pull would quietly empty the rooms only Do312 covers; failing keeps the last good listings
  if (rows.length < first.total * 0.95) throw new Error(`${category}: got ${rows.length} of ${first.total} listings`);
  return rows;
}

export async function fetchDo312Events() {
  const rows = [];
  for (const category of LISTINGS) rows.push(...(await loadListing(category)));
  const { startDate, endDate } = getTwelveMonthHorizon();
  return [...new Map(rows.map((r) => [r.permalink, r])).values()]
    .map(toDo312Event)
    .filter((ev) => ev && ev.date >= startDate && ev.date <= endDate);
}
