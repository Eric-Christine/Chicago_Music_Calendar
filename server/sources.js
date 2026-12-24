// Direct venue feeds, one parser per platform. Each entry in DIRECT_SOURCES returns raw events;
// throwing (or returning nothing) makes the sync fall back to that source's last good listings.
import { VENUES } from './venues.js';
import {
  chicagoParts,
  cleanArtistName,
  decodeEntities,
  fetchText,
  getChicagoToday,
  nameKey,
  normalizeAge,
  normalizeDateString,
  normalizeTime,
  showTimeFrom,
} from './util.js';

const venueById = new Map(VENUES.map((v) => [v.id, v]));

export function makeEvent(venueId, source, fields) {
  const venue = venueById.get(venueId);
  const headliner = fields.headliner || cleanArtistName(fields.title) || fields.title;
  return {
    id: `${venueId}-${fields.date}-${nameKey(headliner).slice(0, 40)}`,
    title: fields.title,
    headliner,
    support: fields.support || [],
    date: fields.date,
    time: fields.time || null,
    venueId: venue.id,
    venueName: venue.name,
    venueShort: venue.shortName,
    corridor: venue.corridor,
    neighborhood: venue.neighborhood,
    address: venue.address,
    distanceMiles: venue.distanceMiles,
    lat: venue.lat,
    lng: venue.lng,
    venueColor: venue.color,
    ticketUrl: fields.ticketUrl || venue.website,
    imageUrl: fields.imageUrl || null,
    genre: fields.genre || 'Live Music',
    price: fields.price || null,
    ageRestriction: fields.age || null,
    soldOut: Boolean(fields.soldOut),
    source,
    spotifyUrl: `https://open.spotify.com/search/${encodeURIComponent(headliner)}`,
    spotifyArtistId: null,
    spotifyTrackUrl: null,
    previewAudioUrl: null,
    previewTrackTitle: null,
  };
}

function splitNames(text, separator = /\s*[,•]\s*|\s+\/+\s+/) {
  return String(text || '')
    .replace(/^(with|w\/|featuring|feat\.?)\s+/i, '')
    .split(separator)
    .map((s) => s.replace(/^and\s+/i, '').trim())
    .filter(Boolean);
}

// --- Opendate-powered venue sites: the event list ships as JSON in an Astro island's props ---

// Astro serializes values as [type, value]; type 1 is an array, type 0 a plain value or object
function unpackAstro(node) {
  if (!Array.isArray(node)) return node;
  const [type, value] = node;
  if (type === 1) return value.map(unpackAstro);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unpackAstro(v)]));
  }
  return value;
}

async function opendate(venueId, source, origin, genre) {
  const html = await fetchText(`${origin}/events/`);
  const props = [...html.matchAll(/\sprops="([^"]*)"/g)].map((m) => m[1]).find((p) => p.includes('&quot;events&quot;'));
  if (!props) throw new Error('event list not found');
  const json = props.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  return unpackAstro(JSON.parse(json).events)
    .filter((e) => e.title && e.date && !e.canceledAt && !(e.tags || []).includes('rentals'))
    .map((e) => {
      const { date } = chicagoParts(e.date);
      const title = decodeEntities(e.title);
      const performers = (e.performers || []).map((p) => decodeEntities(p.name)).filter(Boolean);
      // Performer order isn't billing order; the act named in the title is the headliner
      const billed = performers.find((p) => nameKey(title).startsWith(nameKey(p)));
      const headliner = billed || cleanArtistName(title) || title;
      return makeEvent(venueId, source, {
        title,
        headliner,
        support: performers.filter((p) => nameKey(p) !== nameKey(headliner)),
        date,
        time: e.startTime ? chicagoParts(e.startTime).time : normalizeTime(e.time),
        ticketUrl: e.ticketUrl || `${origin}/shows/${e.showSlug}/`,
        imageUrl: e.image,
        genre: /comedy/i.test(title) ? 'Comedy' : /bluegrass/i.test(title) ? 'Bluegrass' : genre,
        price: e.priceRange,
        age: normalizeAge(e.ageRestriction),
        soldOut: e.soldOut,
      });
    });
}

// --- Rockhouse Partners (RHP) WordPress plugin: Metro, Smart Bar, GMan Tavern, Buddy Guy's ---

const RHP_ROOMS = {
  metro: /^(metro|top-note|all-building)/,
  'smart-bar': /^(smart-?bar|all-building)/,
};

function parseRhpCards(html, venueId, source, genre) {
  const events = [];
  const cards = html.split(/class\s*=\s*"col-12 eventWrapper rhpSingleEvent/i).slice(1);
  for (const card of cards) {
    const pick = (re) => decodeEntities(card.match(re)?.[1]);
    const title = pick(/id\s*=\s*"eventTitle"[^>]*title="([^"]+)"/i);
    const date = normalizeDateString(pick(/singleEventDate[^>]*>([\s\S]*?)<\/div>/i));
    if (!title || !date) continue;
    // Metro, Smart Bar and GMan share an owner and cross-list; the link names the room
    const room = card.match(/id\s*=\s*"eventTitle"[^>]*href="[^"]*\/event\/[^/"]+\/([^/"]+)\//i)?.[1];
    if (RHP_ROOMS[venueId] && room && !RHP_ROOMS[venueId].test(room)) continue;
    const text = decodeEntities(card);
    events.push(
      makeEvent(venueId, source, {
        title: venueId === 'buddy-guys' ? softenCaps(title) : title,
        support: splitNames(pick(/id="evSubHead"[^>]*>([\s\S]*?)<\/h4>/i)).filter((s) => s.length < 60),
        date,
        time: showTimeFrom(text.match(/(?:Doors|Show)\s*:.{0,50}/i)?.[0]),
        ticketUrl: card.match(/id\s*=\s*"eventTitle"[^>]*href="([^"]+)"/i)?.[1],
        imageUrl: card.match(/<img\s+src="([^"]+)"/i)?.[1],
        genre,
        price: text.match(/\$\d+(?:\.\d{2})?(?:\s*[-–]\s*\$?\d+(?:\.\d{2})?)?/)?.[0],
        age: normalizeAge(text),
        soldOut: /sold out/i.test(text),
      })
    );
  }
  return events;
}

async function rhp(venueId, source, url, genre, pages = 1) {
  const events = parseRhpCards(await fetchText(url), venueId, source, genre);
  for (let page = 2; page <= pages; page += 1) {
    const more = await fetchText(`${url}page/${page}/`).then((h) => parseRhpCards(h, venueId, source, genre)).catch(() => []);
    events.push(...more);
  }
  return events;
}

// --- schema.org Event JSON-LD ---

function jsonLdEvents(html) {
  const found = [];
  const walk = (node) => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (node && typeof node === 'object') {
      if (/Event$/.test(node['@type'] || '')) found.push(node);
      else Object.values(node).forEach(walk);
    }
  };
  for (const m of html.matchAll(/<script[^>]*ld\+json[^>]*>([\s\S]*?)<\/script>/g)) {
    try {
      walk(JSON.parse(m[1]));
    } catch {
      // Skip malformed blocks
    }
  }
  return found;
}

// Rosa's lists each set as its own UTC-stamped event; the first set of the night is kept
async function rosas() {
  const rows = jsonLdEvents(await fetchText('https://www.rosaslounge.com/events'))
    .filter((e) => e.name && e.startDate)
    .sort((a, b) => a.startDate.localeCompare(b.startDate));
  const nights = new Set();
  const events = [];
  for (const e of rows) {
    const title = decodeEntities(e.name).replace(/\s*[–-]\s*\d{1,2}:\d{2}\s*[AP]M$/i, '');
    const { date, time } = chicagoParts(e.startDate);
    if (nights.has(`${date}|${title}`)) continue;
    nights.add(`${date}|${title}`);
    events.push(
      makeEvent('rosas-lounge', "Rosa's Direct", { title, date, time, ticketUrl: e.url, imageUrl: e.image, genre: 'Blues', age: '21+' })
    );
  }
  return events;
}

// Andy's sells "1st Set", "2nd Set" and "The Late Set" separately; one card per act per night.
// Its links carry the local clock time encoded as if it were UTC.
async function andys() {
  const rows = jsonLdEvents(await fetchText('https://andysjazzclub.com/music-calendar/'))
    .map((e) => ({ ...e, stamp: Number(decodeEntities(e.url).match(/time=(\d+)/)?.[1]) || 0 }))
    .sort((a, b) => a.stamp - b.stamp);
  const seen = new Set();
  const events = [];
  for (const e of rows) {
    const title = decodeEntities(e.name).replace(/\s*[-–]?\s*(?:the\s+)?(?:1st|2nd|3rd|first|second|third|late|early)\s+set\b.*$/i, '');
    const date = normalizeDateString(e.startDate);
    if (!title || !date || seen.has(`${date}|${title}`)) continue;
    seen.add(`${date}|${title}`);
    const time = e.stamp
      ? new Date(e.stamp * 1000).toLocaleTimeString('en-US', { timeZone: 'UTC', hour: 'numeric', minute: '2-digit' }).replace(/\u202f/g, ' ')
      : null;
    events.push(
      makeEvent('andys-jazz-club', "Andy's Direct", {
        title,
        date,
        time,
        ticketUrl: decodeEntities(e.url),
        imageUrl: typeof e.image === 'string' ? e.image : null,
        genre: 'Jazz',
        price: Number(e.offers?.price) > 0 ? `$${Number(e.offers.price)}` : null,
      })
    );
  }
  return events;
}

// --- Squarespace event collections (?format=json) ---

async function squarespace(venueId, source, url, genre) {
  const origin = new URL(url).origin;
  const data = JSON.parse(await fetchText(`${url}?format=json`));
  const events = [];
  for (const item of data.upcoming || []) {
    const start = chicagoParts(item.startDate);
    const end = chicagoParts(item.endDate || item.startDate);
    // A listing that spans several days is a run of nightly shows
    const startMs = Date.parse(`${start.date}T12:00:00Z`);
    const lateNight = / AM$/.test(end.time) ? 1 : 0;
    const nights = Math.min(10, Math.max(1, Math.round((Date.parse(`${end.date}T12:00:00Z`) - startMs) / 864e5) + 1 - lateNight));
    for (let n = 0; n < nights; n += 1) {
      events.push(
        makeEvent(venueId, source, {
          title: decodeEntities(item.title),
          date: new Date(startMs + n * 864e5).toISOString().slice(0, 10),
          time: start.time,
          ticketUrl: item.fullUrl ? `${origin}${item.fullUrl}` : null,
          imageUrl: item.assetUrl,
          genre,
        })
      );
    }
  }
  return events;
}

// --- One-off sites ---

async function greenMill() {
  const events = [];
  const [year, month] = getChicagoToday().split('-').map(Number);
  for (let i = 0; i < 3; i += 1) {
    const mo = ((month - 1 + i) % 12) + 1;
    const yr = year + Math.floor((month - 1 + i) / 12);
    const html = await fetchText(`https://greenmilljazz.com/calendar/?mo=${mo}&yr=${yr}`);
    const rows = html.matchAll(
      /<li><a href="(https:\/\/greenmilljazz\.com\/events\/[^"]+)">([^<]+)<\/a>\s*<div id="caltime">([\s\S]*?)<\/div>[\s\S]*?dates=(\d{4})(\d{2})(\d{2})T/g
    );
    for (const [, url, rawTitle, details, y, m, d] of rows) {
      const title = softenCaps(decodeEntities(rawTitle).replace(/^\([^)]*\)\s*/, ''));
      const info = decodeEntities(details);
      events.push(
        makeEvent('green-mill', 'Green Mill Direct', {
          title,
          date: `${y}-${m}-${d}`,
          time: normalizeTime(info),
          ticketUrl: url,
          genre: 'Jazz',
          price: info.match(/\$\d+/)?.[0],
          age: '21+',
        })
      );
    }
  }
  return events;
}

async function martyrs() {
  const html = await fetchText('https://martyrslive.com/calendar');
  const events = [];
  for (const block of html.split('views-field-field-show-schedule-value').slice(1)) {
    const schedule = decodeEntities(block.match(/field-content">([\s\S]*?)<\/span>/)?.[1]);
    const bandsHtml = block.split('views-field-field-show-bands-nid')[1]?.split('</table>')[0] || '';
    const bands = [...bandsHtml.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)]
      .map((m) => decodeEntities(m[1]))
      .filter((b) => b && !/click here|tip the/i.test(b));
    const date = normalizeDateString(schedule);
    if (!date || bands.length === 0) continue;
    events.push(
      makeEvent('martyrs', "Martyrs' Direct", {
        title: bands.join(' / '),
        headliner: cleanArtistName(bands[0]) || bands[0],
        support: bands.slice(1),
        date,
        time: showTimeFrom(schedule),
        ticketUrl: 'https://martyrslive.com/calendar',
        price: /no cover/i.test(schedule) ? 'Free' : schedule.match(/\$\d+/)?.[0],
        age: '21+',
        soldOut: /sold out/i.test(schedule),
      })
    );
  }
  return events;
}

async function oldTown() {
  const html = await fetchText('https://www.oldtownschool.org/concerts/');
  const events = [];
  for (const row of html.split(/class='upcoming-event /).slice(1)) {
    const when = decodeEntities(row.match(/<p>([\s\S]*?)<\/p>/)?.[1]);
    const heading = row.match(/<h3[^>]*><a href='([^']+)'>([\s\S]*?)<\/a>/);
    const date = normalizeDateString(when);
    if (!heading || !date) continue;
    const image = row.match(/<img src='([^']+)'/)?.[1];
    events.push(
      makeEvent('old-town-school', 'Old Town School Direct', {
        title: decodeEntities(heading[2]),
        date,
        time: normalizeTime(when),
        ticketUrl: `https://www.oldtownschool.org${heading[1]}`,
        imageUrl: image ? `https://www.oldtownschool.org${image}` : null,
        genre: 'Folk / World',
        age: 'All ages',
        soldOut: /sold out/i.test(row),
      })
    );
  }
  return events;
}

// Avondale's Wix page formats dates correctly for display but tags them with the wrong timezone,
// so the display strings are the ones to trust
async function avondale() {
  const html = await fetchText('https://www.avondalemusichall.com/events');
  const rows = html.matchAll(
    /"startDateFormatted":"([^"]+)","startTimeFormatted":"([^"]*)"[^}]*\},"title":"((?:[^"\\]|\\.)*)"[\s\S]*?"slug":"([^"]+)"/g
  );
  return [...rows].map(([, day, time, title, slug]) =>
    makeEvent('avondale-music-hall', 'Avondale Direct', {
      title: decodeEntities(JSON.parse(`"${title}"`)),
      date: normalizeDateString(day),
      time: normalizeTime(time),
      ticketUrl: `https://www.avondalemusichall.com/events/${slug}`,
    })
  );
}

// Live Wire embeds a working Google calendar that also holds bar shifts and bills. Shows are the
// one-off, all-day entries; anything recurring or timed is housekeeping.
async function liveWire() {
  const ics = (
    await fetchText('https://calendar.google.com/calendar/ical/beiv4nnn7h9lcm30prnmfs7a98%40group.calendar.google.com/public/basic.ics')
  ).replace(/\r?\n[ \t]/g, '');
  const events = [];
  for (const entry of ics.split('BEGIN:VEVENT').slice(1)) {
    const day = entry.match(/^DTSTART;VALUE=DATE:(\d{4})(\d{2})(\d{2})/m);
    const summary = entry.match(/^SUMMARY:(.*)$/m)?.[1]?.replace(/\\([,;])/g, '$1').trim();
    if (!day || !summary || /^RRULE/m.test(entry) || /^STATUS:CANCELLED/m.test(entry)) continue;
    if (/\b(rent|bill|happy hour|movie|closed|private|payroll|inspection|meeting)\b|\$\s?\d{3,}/i.test(summary)) continue;
    const clean = summary.replace(/\s*-?\s*\d{1,2}(?::\d{2})?\s*[ap]m\b.*$/i, '').trim();
    const acts = clean.split(/\s*\/\s*/).filter(Boolean);
    if (acts.length === 0) continue;
    events.push(
      makeEvent('live-wire-lounge', 'Live Wire Direct', {
        title: clean,
        headliner: cleanArtistName(acts[0]) || acts[0],
        support: acts.slice(1),
        date: day.slice(1).join('-'),
        time: normalizeTime(summary),
        genre: 'Punk / Metal',
        age: '21+',
      })
    );
  }
  return events;
}

// Some sites shout every listing; acts elsewhere may be stylized in caps on purpose, so this is opt-in
function softenCaps(text) {
  if (text !== text.toUpperCase()) return text.replace(/\b[A-Z]{4,}\b/g, (w) => w[0] + w.slice(1).toLowerCase());
  return text.toLowerCase().replace(/(^|[\s(/&"-])([a-z])/g, (_, pre, c) => pre + c.toUpperCase());
}

export const DIRECT_SOURCES = [
  { source: 'Metro Direct', load: () => rhp('metro', 'Metro Direct', 'https://metrochicago.com/events/', 'Indie / Alternative / Rock') },
  { source: 'Smart Bar Direct', load: () => rhp('smart-bar', 'Smart Bar Direct', 'https://smartbarchicago.com/events/', 'House / Techno') },
  { source: 'GMan Direct', load: () => rhp('gman-tavern', 'GMan Direct', 'https://gmantavern.com/events/', 'Indie / Rock') },
  { source: "Buddy Guy's Direct", load: () => rhp('buddy-guys', "Buddy Guy's Direct", 'https://buddyguy.com/events/', 'Blues', 4) },
  { source: 'Subterranean Direct', load: () => opendate('subterranean', 'Subterranean Direct', 'https://www.subt.net', 'Indie / Rock') },
  { source: 'Beat Kitchen Direct', load: () => opendate('beat-kitchen', 'Beat Kitchen Direct', 'https://www.beatkitchen.com', 'Indie / Rock') },
  { source: 'Bottom Lounge Direct', load: () => opendate('bottom-lounge', 'Bottom Lounge Direct', 'https://bottomlounge.com', 'Rock / Punk') },
  { source: "Rosa's Direct", load: rosas },
  { source: "Andy's Direct", load: andys },
  { source: 'Jazz Showcase Direct', load: () => squarespace('jazz-showcase', 'Jazz Showcase Direct', 'https://www.jazzshowcase.com/nowplaying', 'Jazz') },
  { source: 'Elastic Arts Direct', load: () => squarespace('elastic-arts', 'Elastic Arts Direct', 'https://elasticarts.org/events', 'Jazz / Experimental') },
  { source: 'Green Mill Direct', load: greenMill },
  { source: "Martyrs' Direct", load: martyrs },
  { source: 'Old Town School Direct', load: oldTown },
  { source: 'Avondale Direct', load: avondale },
  { source: 'Live Wire Direct', load: liveWire },
];

// These feeds carry no genre, so their shows get the room's usual one. Good enough to browse by,
// not evidence of what the act plays.
export const VENUE_DEFAULT_GENRE_SOURCES = new Set([
  'Metro Direct',
  'GMan Direct',
  'Subterranean Direct',
  'Beat Kitchen Direct',
  'Bottom Lounge Direct',
  'Live Wire Direct',
  'Old Town School Direct',
  'Radius Direct / AXS',
  'Audiotree / LH+ST Direct',
  'Concord Direct',
  "Cole's Bar Direct",
  'The Whistler Direct',
  'The Hideout Direct',
]);
