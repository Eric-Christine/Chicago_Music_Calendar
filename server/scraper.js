import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { VENUES, WARD_1_CENTER } from './venues.js';
import { DIRECT_SOURCES, VENUE_DEFAULT_GENRE_SOURCES } from './sources.js';
import { DO312_SOURCE, fetchDo312Events, needsArtistCheck, passesArtistCheck, reconcileDo312 } from './do312.js';
import {
  cleanArtistName,
  decodeEntities,
  format24To12,
  getTwelveMonthHorizon,
  nameKey,
  normalizeAge,
  normalizeDateString,
  normalizeTime,
  showTimeFrom,
} from './util.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CACHE_FILE = path.join(__dirname, 'events_cache.json');
const TM_SOURCE = 'Ticketmaster / TicketWeb';
const ARTIST_CACHE_FILE = path.join(__dirname, 'artist_cache.json');

function saysFree(ev) {
  const notes = `${ev.info || ''} ${ev.pleaseNote || ''}`;
  return (
    /\bfree (mon|tues|wednes|thurs|fri|satur|sun)day\b/i.test(ev.name) ||
    /\bfree,? (show|admission|event|concert|all[- ]ages)\b|\bfree entry\b(?! for)|\/ free\b|\bno cover\b/i.test(notes) ||
    /\bFREE!/.test(`${ev.name} ${notes}`)
  );
}

// 1. Ticketmaster & TicketWeb Discovery API (paginated across the next 12 months)
// Ticketmaster answers a venueId query with events filed under other ids for the same room, so
// ids in the response can't be trusted to identify a venue. One request per venue keeps every
// show attributed to the venue that was asked for.
async function tmPage(url) {
  for (let attempt = 0; ; attempt += 1) {
    const res = await fetch(url, { signal: AbortSignal.timeout(25_000) }).catch((err) => ({ ok: false, status: err.message }));
    if (res.ok) return res.json();
    if (attempt >= 3) throw new Error(`Ticketmaster ${res.status}`);
    await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
  }
}

async function fetchTicketmasterEvents(failedVenueIds) {
  const events = [];
  const claimed = new Map(); // Ticketmaster event id -> index in events
  const { startIso, endIso } = getTwelveMonthHorizon();

  for (const venue of VENUES) {
    if (!venue.tmVenueIds?.length) continue;
    if (!venue.tmApiKey) {
      failedVenueIds.add(venue.id);
      continue;
    }
    let page = 0;
    let totalPages = 1;
      while (page < totalPages && page < 5) {
        const url = `https://app.ticketmaster.com/discovery/v2/events.json?apikey=${venue.tmApiKey}&venueId=${venue.tmVenueIds.join(',')}&startDateTime=${encodeURIComponent(startIso)}&endDateTime=${encodeURIComponent(endIso)}&size=200&page=${page}&sort=date,asc`;
        try {
          await new Promise((r) => setTimeout(r, 220));
          const data = await tmPage(url);
          totalPages = Math.min(data.page?.totalPages || 1, 5);
          const rawEvents = data._embedded?.events || [];
          if (rawEvents.length === 0) break;

          for (const ev of rawEvents) {
            if (ev.dates?.status?.code === 'cancelled') continue;
            const listedAt = ev._embedded?.venues?.[0];
            // Two of our venues can share a building; the one that owns the listed id wins
            const exact = venue.tmVenueIds.includes(listedAt?.id);
            if (claimed.has(ev.id) && !exact) continue;
            const segmentName = ev.classifications?.[0]?.segment?.name;
            // Arenas and theaters also list sports, tours and stage shows
            const unlabeled = !segmentName || segmentName === 'Undefined';
            if (/^(sports|film)$/i.test(segmentName || '')) continue;
            if (venue.tmSegments === 'music-only' && segmentName !== 'Music') continue;
            if (venue.tmSegments === 'music' && segmentName !== 'Music' && !unlabeled) continue;
            const date = ev.dates?.start?.localDate;
            if (!date) continue;

            const attractions = ev._embedded?.attractions || [];
            const primaryAttr = attractions[0];
            const headliner = primaryAttr?.name || cleanArtistName(ev.name);
            const support = attractions.slice(1).map((a) => a.name);

            const spotifyUrl =
              primaryAttr?.externalLinks?.spotify?.[0]?.url ||
              `https://open.spotify.com/search/${encodeURIComponent(headliner)}`;

            let spotifyArtistId = null;
            const spMatch = spotifyUrl.match(/open\.spotify\.com\/(?:intl-[a-z-]+\/)?artist\/([a-zA-Z0-9]+)/i);
            if (spMatch) spotifyArtistId = spMatch[1];

            const imgObj =
              ev.images?.find((im) => im.ratio === '16_9' && im.width >= 600) ||
              ev.images?.[0];

            const subGenre = ev.classifications?.[0]?.subGenre?.name;
            const mainGenre = ev.classifications?.[0]?.genre?.name;
            const genre =
              (subGenre && !/^(undefined|other)$/i.test(subGenre) ? subGenre : null) ||
              (mainGenre && !/^(undefined|other)$/i.test(mainGenre) ? mainGenre : null) ||
              'Live Music';

            const priceRange = ev.priceRanges?.[0];
            // TicketWeb venues report $0 for any price they haven't shared, so $0 alone isn't "Free"
            const priceStr = priceRange?.max
              ? `$${Math.round(priceRange.min)}${priceRange.max !== priceRange.min ? `–$${Math.round(priceRange.max)}` : ''}`
              : priceRange && saysFree(ev)
              ? 'Free'
              : null;

            const publicSale = ev.sales?.public?.startDateTime;
            const notYetOnSale = publicSale && new Date(publicSale) > new Date();
            const offsite = venue.tmOffsite?.[listedAt?.id];
            const slot = claimed.get(ev.id) ?? events.length;
            claimed.set(ev.id, slot);
            events[slot] = {
              id: `tm-${ev.id}`,
              title: ev.name,
              headliner,
              support,
              date,
              time: ev.dates?.start?.localTime && !ev.dates.start.timeTBA ? format24To12(ev.dates.start.localTime) : null,
              venueId: venue.id,
              venueName: venue.name,
              venueShort: venue.shortName,
              corridor: venue.corridor,
              neighborhood: offsite ? `Off-site: ${offsite.name}` : venue.neighborhood,
              address: offsite?.address || venue.address,
              distanceMiles: venue.distanceMiles,
              lat: offsite?.lat ?? venue.lat,
              lng: offsite?.lng ?? venue.lng,
              venueColor: venue.color,
              ticketUrl: ev.url || venue.website,
              imageUrl: imgObj?.url || null,
              genre,
              price: priceStr,
              ageRestriction: normalizeAge(ev.name),
              soldOut: ev.dates?.status?.code === 'offsale' && !notYetOnSale,
              source: TM_SOURCE,
              spotifyUrl,
              spotifyArtistId,
              spotifyTrackUrl: null,
              previewAudioUrl: null,
              previewTrackTitle: null,
            };
          }
          page += 1;
        } catch (err) {
          console.error(`Ticketmaster failed for ${venue.id}:`, err.message);
          failedVenueIds.add(venue.id);
          break;
        }
      }
  }
  return events;
}

// 2. DICE.fm Partner API (filtered to our tracked venues & paginated across all pages)
async function fetchDiceEvents() {
  const events = [];
  const apiKey = 'gc1iKklO05HOTvSuQyoH7dhPJTrWIWO3Dlhwkqc6';
  const base = 'https://partners-endpoint.dice.fm/api/v2/events';
  const diceVenues = VENUES.flatMap((v) => v.diceNames || []);
  const firstUrl = new URL(base);
  firstUrl.searchParams.set('page[size]', '100');
  firstUrl.searchParams.set('types', 'linkout,event');
  for (const name of diceVenues) {
    firstUrl.searchParams.append('filter[venues][]', name);
  }

  let nextUrl = firstUrl.toString();
  let pageCount = 0;

  while (nextUrl && pageCount < 12) {
    try {
      const res = await fetch(nextUrl, { headers: { 'x-api-key': apiKey } });
      if (!res.ok) break;
      const data = await res.json();
      const rawList = data.data || [];
      if (rawList.length === 0) break;
      pageCount += 1;

      for (const ev of rawList) {
        if (ev.status === 'cancelled') continue;
        const venue = VENUES.find(
          (v) =>
            v.diceNames?.some((dn) => dn.trim().toLowerCase() === (ev.venue || '').trim().toLowerCase()) ||
            v.name.toLowerCase() === (ev.venue || '').trim().toLowerCase()
        );
        if (!venue) continue;

        const dObj = new Date(ev.date);
        const chicagoDate = dObj.toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
        const chicagoTime = dObj.toLocaleTimeString('en-US', {
          timeZone: 'America/Chicago',
          hour: 'numeric',
          minute: '2-digit',
        });

        const artists = ev.artists || [];
        const headliner = artists[0] || cleanArtistName(ev.name);
        const support = artists.slice(1);

        const spTrack = ev.spotify_tracks?.[0];
        const appleTrack = ev.apple_music_tracks?.[0];

        const genreRaw = ev.genre_tags?.[0] || ev.tags?.[0] || 'Indie / Club';
        const genre = genreRaw.replace(/^music:/i, '').replace(/-/g, ' ');

        const rawPrice =
          typeof ev.price === 'number'
            ? ev.price
            : typeof ev.price?.amount === 'number'
            ? ev.price.amount
            : typeof ev.ticket_types?.[0]?.price === 'number'
            ? ev.ticket_types[0].price
            : typeof ev.ticket_types?.[0]?.price?.total === 'number'
            ? ev.ticket_types[0].price.total
            : null;
        const priceStr =
          rawPrice != null && !Number.isNaN(rawPrice)
            ? rawPrice === 0
              ? 'Free'
              : `$${(rawPrice / 100).toFixed(0)}`
            : null;

        events.push({
          id: `dice-${ev.id || ev.hash}`,
          title: ev.name,
          headliner,
          support,
          date: chicagoDate,
          time: chicagoTime,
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
          ticketUrl: ev.url || `https://dice.fm/event/${ev.perm_name}`,
          imageUrl: ev.event_images?.landscape || ev.event_images?.square || ev.images?.[0] || null,
          genre: genre.charAt(0).toUpperCase() + genre.slice(1),
          price: priceStr,
          ageRestriction: ev.age_limit || '21+',
          soldOut: Boolean(ev.sold_out),
          source: 'DICE.fm',
          spotifyUrl:
            spTrack?.open_url || `https://open.spotify.com/search/${encodeURIComponent(headliner)}`,
          spotifyArtistId: null,
          spotifyTrackUrl: spTrack?.open_url || null,
          previewAudioUrl: spTrack?.preview_url || appleTrack?.preview_url || null,
          previewTrackTitle: spTrack?.title || appleTrack?.title || null,
        });
      }

      // Dice's links.next points to events-api.dice.fm; keep query string on partners-endpoint.dice.fm
      if (data.links?.next && data.links.next.includes('?')) {
        nextUrl = `${base}${data.links.next.substring(data.links.next.indexOf('?'))}`;
      } else {
        nextUrl = null;
      }
    } catch (err) {
      console.error('Dice fetch error:', err.message);
      break;
    }
  }
  return events;
}

// 3. Radius Chicago Direct HTML parser
async function scrapeRadiusDirect() {
  const events = [];
  const radiusVenue = VENUES.find((v) => v.id === 'radius');
  const cermakVenue = VENUES.find((v) => v.id === 'cermak-hall');
  try {
    const res = await fetch('https://www.radius-chicago.com/events', {
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
    });
    const html = await res.text();
    const blocks = html.split(/<div class="entry\s+[^"]*clearfix\s*">/i).slice(1);

    for (const block of blocks) {
      const titleMatch = block.match(/<h3 class="carousel_item_title_small">[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i);
      const title = decodeEntities(titleMatch?.[1]);
      const supportMatch = block.match(/<h4 class="supporting[^"]*">([\s\S]*?)<\/h4>/i);
      const supporting = decodeEntities(supportMatch?.[1]);
      const dateMatch = block.match(/<span class="date">[\s\S]*?<\/span>\s*([\s\S]*?)<\/span>/i);
      const dateRaw = decodeEntities(dateMatch?.[1]);
      const timeMatch = block.match(/<span class="time">[\s\S]*?<\/span>\s*([\s\S]*?)<\/span>/i);
      const timeRaw = decodeEntities(timeMatch?.[1]);
      const imgMatch = block.match(/<img\s+src="([^"]+)"/i);
      const ticketMatch = block.match(/<a\s+href="([^"]+)"[^>]*class="btn-tickets/i);

      const date = normalizeDateString(dateRaw);
      if (!title || !date) continue;

      const isCermak = title.toLowerCase().includes('cermak hall') || block.toLowerCase().includes('cermak hall');
      const venue = isCermak && cermakVenue ? cermakVenue : radiusVenue;
      const headliner = cleanArtistName(title);
      const support = supporting
        ? supporting
            .split(/[,+]/)
            .map((s) => s.trim())
            .filter(Boolean)
        : [];

      events.push({
        id: `radius-${date}-${headliner.toLowerCase().replace(/[^a-z0-9]/g, '')}`,
        title,
        headliner,
        support,
        date,
        time: normalizeTime(timeRaw),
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
        ticketUrl: ticketMatch?.[1] || venue.website,
        imageUrl: imgMatch?.[1] || null,
        genre: 'Electronic / House / Techno',
        price: null,
        ageRestriction: '18+',
        soldOut: false,
        source: 'Radius Direct / AXS',
        spotifyUrl: `https://open.spotify.com/search/${encodeURIComponent(headliner)}`,
        spotifyArtistId: null,
        spotifyTrackUrl: null,
        previewAudioUrl: null,
        previewTrackTitle: null,
      });
    }
  } catch (err) {
    console.error('Radius scrape error:', err.message);
  }
  return events;
}

// 4. Lincoln Hall & Schubas Tavern Direct HTML parser
async function scrapeLhStDirect() {
  const events = [];
  const lhVenue = VENUES.find((v) => v.id === 'lincoln-hall');
  const schubasVenue = VENUES.find((v) => v.id === 'schubas');
  try {
    const res = await fetch('https://lh-st.com/', {
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
    });
    const html = await res.text();
    const cards = html.split(/<!-- Card Body -->/i).slice(1);

    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      const prevChunk = html.split(/<!-- Card Body -->/i)[i] || '';
      const imgMatch = prevChunk.slice(-600).match(/<img[^>]+src="([^"]+)"/i);
      const titleMatch = card.match(/<h4 class="card-title">([\s\S]*?)<\/h4>/i);
      const title = decodeEntities(titleMatch?.[1]);
      const linkMatch = card.match(/href="(https:\/\/lh-st\.com\/shows\/[^"]+)"/i);
      const showLink = linkMatch?.[1] || '';
      const dateMatch = card.match(/<span class="date">([\s\S]*?)<\/span>/i);
      const dateSpan = decodeEntities(dateMatch?.[1]);
      const supMatch = card.match(/<div class="tessera-additionalArtists">([\s\S]*?)<\/div>/i);
      const supportText = decodeEntities(supMatch?.[1]);
      const timeMatch = card.match(/<div class="tessera-showTime">Show\s*<b>([\s\S]*?)<\/b>/i);
      const showTime = decodeEntities(timeMatch?.[1]);
      const venueMatch = card.match(/<span class="tessera-venue">([\s\S]*?)<\/span>/i);
      const venueText = decodeEntities(venueMatch?.[1]);

      const date = normalizeDateString(showLink) || normalizeDateString(dateSpan);
      if (!title || !date) continue;

      const isSchubas = venueText.toLowerCase().includes('schubas');
      const venue = isSchubas ? schubasVenue : lhVenue;
      if (!venue) return events;

      const headliner = cleanArtistName(title);
      const support = supportText
        ? supportText
            .split(/[,•\/]/)
            .map((s) => s.trim())
            .filter(Boolean)
        : [];

      events.push({
        id: `lhst-${venue.id}-${date}-${headliner.toLowerCase().replace(/[^a-z0-9]/g, '')}`,
        title,
        headliner,
        support,
        date,
        time: normalizeTime(showTime),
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
        ticketUrl: showLink || venue.website,
        imageUrl: imgMatch?.[1] || null,
        genre: 'Indie / Rock / Folk',
        price: null,
        ageRestriction: '18+',
        soldOut: card.toLowerCase().includes('sold out'),
        source: 'Audiotree / LH+ST Direct',
        spotifyUrl: `https://open.spotify.com/search/${encodeURIComponent(headliner)}`,
        spotifyArtistId: null,
        spotifyTrackUrl: null,
        previewAudioUrl: null,
        previewTrackTitle: null,
      });
    }
  } catch (err) {
    console.error('LH-ST scrape error:', err.message);
  }
  return events;
}

// 5. Concord Music Hall (Milwaukee Ave) Direct HTML parser
async function scrapeConcordDirect() {
  const events = [];
  const venue = VENUES.find((v) => v.id === 'concord-music-hall');
  if (!venue) return events;
  try {
    const res = await fetch('https://concordmusichall.com/calendar/', {
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    const html = await res.text();
    const articles = html.split(/<article class="show[^"]*">/i).slice(1);

    for (const art of articles) {
      const titleMatch = art.match(/<h1>([\s\S]*?)<\/h1>/i);
      const title = decodeEntities(titleMatch?.[1]);
      const supMatch = art.match(/<h2>([\s\S]*?)<\/h2>/i);
      const support = supMatch?.[1]
        ? supMatch[1]
            .split(/<br\s*\/?>|,/i)
            .map((s) => decodeEntities(s))
            .filter(Boolean)
        : [];
      const dateMatch = art.match(/<p class="date">([\s\S]*?)<\/p>/i);
      const doorsMatch = art.match(/<p class="doors">([\s\S]*?)<\/p>/i);
      const priceMatch = art.match(/<p class="price">([\s\S]*?)<\/p>/i);
      const linkMatch = art.match(/<a href="(https:\/\/concordmusichall\.com\/calendar\/[^"]+)"/i);
      const bgMatch = art.match(/background-image:url\(['"]?([^'")]+)['"]?\)/i);

      const date = normalizeDateString(decodeEntities(dateMatch?.[1]));
      if (!title || !date) continue;

      const headliner = cleanArtistName(title);
      events.push({
        id: `concord-${date}-${headliner.toLowerCase().replace(/[^a-z0-9]/g, '')}`,
        title,
        headliner,
        support,
        date,
        time: normalizeTime(decodeEntities(doorsMatch?.[1])),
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
        ticketUrl: linkMatch?.[1] || venue.website,
        imageUrl: bgMatch?.[1] || null,
        genre: 'Electronic / Bass / Live',
        price: decodeEntities(priceMatch?.[1]) || null,
        ageRestriction: '18+',
        soldOut: art.toLowerCase().includes('sold out'),
        source: 'Concord Direct',
        spotifyUrl: `https://open.spotify.com/search/${encodeURIComponent(headliner)}`,
        spotifyArtistId: null,
        spotifyTrackUrl: null,
        previewAudioUrl: null,
        previewTrackTitle: null,
      });
    }
  } catch (err) {
    console.error('Concord scrape error:', err.message);
  }
  return events;
}

// 6. Cole's Bar (Milwaukee Ave) Direct HTML parser
async function scrapeColesDirect() {
  const events = [];
  const venue = VENUES.find((v) => v.id === 'coles-bar');
  if (!venue) return events;
  try {
    const res = await fetch('https://colesbarchicago.com/', {
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    const html = await res.text();
    const cards = html.split(/<article class="evcard"/i).slice(1);

    for (const card of cards) {
      const titleMatch = card.match(/<h3 class="evcard-title"[^>]*>([\s\S]*?)<\/h3>/i);
      const title = decodeEntities(titleMatch?.[1]);
      const linkMatch = card.match(/href="(\/shows\/[^"]+)"/i);
      const link = linkMatch?.[1] || '';
      const dateMatch = card.match(/<div class="evcard-header"[^>]*>([\s\S]*?)<\/div>/i);
      const imgMatch = card.match(/<img src="([^"]+)"[^>]*class="evcard-image"/i);

      const date = normalizeDateString(link) || normalizeDateString(decodeEntities(dateMatch?.[1]));
      if (!title || !date) continue;

      const parts = title.split(/\s*\/\s*/).map((s) => s.trim()).filter(Boolean);
      const headliner = parts[0] || cleanArtistName(title);
      const support = parts.slice(1);

      events.push({
        id: `coles-${date}-${headliner.toLowerCase().replace(/[^a-z0-9]/g, '')}`,
        title,
        headliner,
        support,
        date,
        time: showTimeFrom(decodeEntities(card.match(/<p class="evcard-time"[^>]*>([\s\S]*?)<\/p>/i)?.[1])),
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
        ticketUrl: link ? `https://colesbarchicago.com${link}` : venue.website,
        imageUrl: imgMatch?.[1] || null,
        genre: 'Indie / Garage / Local',
        price: null,
        ageRestriction: '21+',
        soldOut: false,
        source: "Cole's Bar Direct",
        spotifyUrl: `https://open.spotify.com/search/${encodeURIComponent(headliner)}`,
        spotifyArtistId: null,
        spotifyTrackUrl: null,
        previewAudioUrl: null,
        previewTrackTitle: null,
      });
    }
  } catch (err) {
    console.error("Cole's Bar scrape error:", err.message);
  }
  return events;
}

// 7. The Whistler (Milwaukee Ave) JSON feed
async function scrapeWhistlerDirect() {
  const events = [];
  const venue = VENUES.find((v) => v.id === 'the-whistler');
  if (!venue) return events;
  try {
    const res = await fetch('https://whistlerchicago.com/events?format=json', {
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (!res.ok) return events;
    const data = await res.json();
    const upcoming = data.upcoming || [];

    for (const item of upcoming) {
      const dObj = new Date(item.startDate);
      const date = dObj.toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
      const time = dObj.toLocaleTimeString('en-US', {
        timeZone: 'America/Chicago',
        hour: 'numeric',
        minute: '2-digit',
      });
      const title = item.title?.trim();
      if (!title || !date) continue;

      const headliner = cleanArtistName(title);
      events.push({
        id: `whistler-${item.id || date}`,
        title,
        headliner,
        support: [],
        date,
        time,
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
        ticketUrl: item.fullUrl ? `https://whistlerchicago.com${item.fullUrl}` : venue.website,
        imageUrl: item.assetUrl || null,
        genre: 'DJ / Jazz / Experimental',
        price: 'Free',
        ageRestriction: '21+',
        soldOut: false,
        source: 'The Whistler Direct',
        spotifyUrl: `https://open.spotify.com/search/${encodeURIComponent(headliner)}`,
        spotifyArtistId: null,
        spotifyTrackUrl: null,
        previewAudioUrl: null,
        previewTrackTitle: null,
      });
    }
  } catch (err) {
    console.error('Whistler scrape error:', err.message);
  }
  return events;
}

// 9. The Hideout Direct HTML parser
async function scrapeHideoutDirect() {
  const events = [];
  const venue = VENUES.find((v) => v.id === 'hideout');
  if (!venue) return events;
  try {
    const res = await fetch('https://hideoutchicago.com/events/', {
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    const html = await res.text();
    const items = html.split(/class="show-collection-item/i).slice(1);

    for (const item of items) {
      const nameMatch = item.match(/<div class="show-name">([\s\S]*?)<\/div>/i);
      const dateMatch = item.match(/<div class="show-start-date">([\s\S]*?)<\/div>/i);
      const slugMatch = item.match(/<div class="show-slug">([\s\S]*?)<\/div>/i);

      const title = decodeEntities(nameMatch?.[1]);
      const date = normalizeDateString(decodeEntities(dateMatch?.[1]));
      const slug = decodeEntities(slugMatch?.[1]);
      if (!title || !date || /^closed$/i.test(title.trim())) continue;

      const headliner = cleanArtistName(title);
      events.push({
        id: `hideout-${slug || date}`,
        title,
        headliner,
        support: [],
        date,
        time: null, // the listing page doesn't publish times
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
        ticketUrl: slug ? `https://hideoutchicago.com/event/${slug}` : venue.website,
        imageUrl: null,
        genre: 'Indie / Americana / Eclectic',
        price: null,
        ageRestriction: '21+',
        soldOut: false,
        source: 'The Hideout Direct',
        spotifyUrl: `https://open.spotify.com/search/${encodeURIComponent(headliner)}`,
        spotifyArtistId: null,
        spotifyTrackUrl: null,
        previewAudioUrl: null,
        previewTrackTitle: null,
      });
    }
  } catch (err) {
    console.error('Hideout scrape error:', err.message);
  }
  return events;
}

// 10. Navy Pier Concerts Direct (WordPress REST Concerts category + event-info-bar dates)
async function scrapeNavyPierDirect() {
  const events = [];
  const venue = VENUES.find((v) => v.id === 'navy-pier');
  if (!venue) return events;
  try {
    const listRes = await fetch(
      'https://navypier.org/wp-json/wp/v2/navy_pier_events?tax_navy_pier_event_category=721&per_page=25&_embed',
      { headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' } }
    );
    if (!listRes.ok) return events;
    const items = await listRes.json();
    if (!Array.isArray(items)) return events;

    const batchSize = 5;
    for (let i = 0; i < items.length; i += batchSize) {
      const batch = items.slice(i, i + batchSize);
      await Promise.all(
        batch.map(async (it) => {
          try {
            const title = decodeEntities(it.title?.rendered);
            if (!title || !it.link) return;
            const pageRes = await fetch(it.link, {
              headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
            });
            if (!pageRes.ok) return;
            const html = await pageRes.text();

            const barRaw = html.match(/<div class="event-info-bar">([\s\S]{0,1600}?)(?:<div class="right-info|<\/section>)/i)?.[1]
              || html.match(/<div class="event-info-bar">([\s\S]{0,1000})/i)?.[1]
              || '';
            const barText = decodeEntities(barRaw);

            // Extract explicit year from the date bar so multi-day dates like "Fri, Jan 29 & Sat, Jan 30, 2027" keep the same year
            const explicitYear = barText.match(/\b(20\d{2})\b/)?.[1] || '';
            const dateMatches = [
              ...barText.matchAll(/\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:,?\s*20\d{2})?/gi),
            ];
            const dates = [];
            for (const m of dateMatches) {
              const raw = /\b20\d{2}\b/.test(m[0]) || !explicitYear ? m[0] : `${m[0]}, ${explicitYear}`;
              const norm = normalizeDateString(raw);
              if (norm && !dates.includes(norm)) dates.push(norm);
            }
            if (dates.length === 0) return;

            const timeMatch = barText.match(/(\d{1,2}(?::\d{2})?\s*(?:am|pm))/i);
            const time = timeMatch
              ? timeMatch[1].replace(/\s+/g, ' ').toUpperCase()
              : null;

            const tixrMatch = html.match(/https?:\/\/[^"'\s]*tixr\.com\/groups\/navypiereventcenter\/events\/[^"'\s?&]+/i);
            const ticketUrl = tixrMatch ? decodeEntities(tixrMatch[0]) : it.link;

            const imageUrl =
              it._embedded?.['wp:featuredmedia']?.[0]?.source_url ||
              it.yoast_head_json?.og_image?.[0]?.url ||
              null;

            const excerptText = decodeEntities(it.excerpt?.rendered || '');
            const combined = `${title} ${excerptText}`.toLowerCase();
            let genre = 'Live Music';
            if (/house\b|rave|electronic|\bdj\b|360 show|open to close|techno|bass|edm/i.test(combined)) {
              genre = 'Electronic / House / DJ';
            } else if (/jazz|blues|soul/i.test(combined)) {
              genre = 'Jazz / Soul';
            } else if (/latin|banda|caribe|salsa|cumbia|noche/i.test(combined)) {
              genre = 'Latin / World';
            }

            const headliner = cleanArtistName(title.replace(/\s+presents\b.*$/i, '')) || title;
            const isFree = /\bfree\b|no ticket required/i.test(`${barText} ${excerptText}`);

            for (const date of dates) {
              events.push({
                id: `navypier-${date}-${headliner.toLowerCase().replace(/[^a-z0-9]/g, '')}`,
                title,
                headliner,
                support: [],
                date,
                time,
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
                ticketUrl,
                imageUrl,
                genre,
                price: isFree ? 'Free' : null,
                ageRestriction: /18\+/i.test(combined) ? '18+' : 'All Ages',
                soldOut: /sold out/i.test(barText),
                source: 'Navy Pier Direct',
                spotifyUrl: `https://open.spotify.com/search/${encodeURIComponent(headliner)}`,
                spotifyArtistId: null,
                spotifyTrackUrl: null,
                previewAudioUrl: null,
                previewTrackTitle: null,
              });
            }
          } catch {
            // Skip individual malformed event page
          }
        })
      );
    }
  } catch (err) {
    console.error('Navy Pier scrape error:', err.message);
  }
  return events;
}

// 11. Dorian's Through The Record Shop (Wicker Park) Direct HTML parser
async function scrapeDoriansDirect() {
  const events = [];
  const venue = VENUES.find((v) => v.id === 'dorians');
  if (!venue) return events;
  try {
    const res = await fetch('https://throughtherecordshop.com/events/', {
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (!res.ok) return events;
    const html = await res.text();
    const cards = html.split(/<div class="column">/i).slice(1);

    for (const card of cards) {
      const linkMatch = card.match(/<a href="([^"]+)"/i);
      const dateMatch = card.match(/<h3 class="date-time">([\s\S]*?)<\/h3>/i);
      const titleMatch = card.match(/<h2 class="title">([\s\S]*?)<\/h2>/i);
      const imgMatch = card.match(/class="poster-image"[^>]*src="([^"]+)"/i);
      const descMatch = card.match(/<div class="description">([\s\S]*?)<\/div>/i);

      const title = decodeEntities(titleMatch?.[1]);
      const date = normalizeDateString(decodeEntities(dateMatch?.[1]));
      if (!title || !date) continue;

      const desc = decodeEntities(descMatch?.[1] || '');

      const timeMatch =
        desc.match(/(?:show|live|music|set)\s*(?:at|@)?\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm))/i) ||
        desc.match(/\b(\d{1,2}(?::\d{2})?\s*(?:am|pm))\s*(?:\$|free|cover|no\s+cover)/i);
      let time = null;
      if (timeMatch) {
        const raw = timeMatch[1].replace(/\s+/g, '').toUpperCase();
        const tm = raw.match(/^(\d{1,2})(?::(\d{2}))?(AM|PM)$/);
        if (tm) time = `${tm[1]}:${tm[2] || '00'} ${tm[3]}`;
      }

      let price = null;
      if (/\bfree\b|\bno\s+cover\b/i.test(desc)) {
        price = 'Free';
      } else {
        const coverMatch = desc.match(/\$(\d+)(?:\s*cover)?/i);
        if (coverMatch) price = `$${coverMatch[1]}`;
      }

      let headliner = '';
      let support = [];
      const hostedMatch = title.match(/(?:jazz happy hour|sound obsession|listening[^w]*party)\s*(?:w\/|with)\s*(.+)$/i);
      if (hostedMatch) {
        const guest = hostedMatch[1].replace(/\s+of\s+.+$/i, '').trim();
        headliner = cleanArtistName(guest) || guest;
      } else if (/\s+\+\s+/.test(title)) {
        const parts = title.split(/\s+\+\s+/).map((p) => p.trim()).filter(Boolean);
        headliner = cleanArtistName(parts[0]) || parts[0];
        support = parts.slice(1);
      } else {
        headliner = cleanArtistName(title) || title;
      }

      const combined = `${title} ${desc}`.toLowerCase();
      let genre = 'Jazz / Soul / Vinyl';
      if (/afro[\s-]?cuban|latin|salsa|cumbia/i.test(combined)) {
        genre = 'Latin / Afro-Cuban / Jazz';
      } else if (/\bdj\b|vinyl|boogie|house|disco|electronic/i.test(combined) && !/\bjazz\b/i.test(combined)) {
        genre = 'DJ / Vinyl / Funk';
      } else if (/hip[\s-]?hop|rap|r&b/i.test(combined)) {
        genre = 'Hip-Hop / Soul / Jazz';
      }

      const slug = (linkMatch?.[1] || '').replace(/\/$/, '').split('/').pop() || '';
      events.push({
        id: `dorians-${date}-${slug || headliner.toLowerCase().replace(/[^a-z0-9]/g, '')}`,
        title,
        headliner,
        support,
        date,
        time,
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
        ticketUrl: linkMatch?.[1] || venue.website,
        imageUrl: imgMatch?.[1] || null,
        genre,
        price,
        ageRestriction: '21+',
        soldOut: /sold out/i.test(`${title} ${desc}`),
        source: "Dorian's Direct",
        spotifyUrl: `https://open.spotify.com/search/${encodeURIComponent(headliner)}`,
        spotifyArtistId: null,
        spotifyTrackUrl: null,
        previewAudioUrl: null,
        previewTrackTitle: null,
      });
    }
  } catch (err) {
    console.error("Dorian's scrape error:", err.message);
  }
  return events;
}

const GENERIC_GENRE = /^(other|live music|undefined|music)$/i;

function minutesOf(time) {
  const m = String(time || '').match(/^(\d+):(\d+) ([AP])M$/);
  return m ? (Number(m[1]) % 12) * 60 + Number(m[2]) + (m[3] === 'P' ? 720 : 0) : 24 * 60;
}

// Titles carry venue boilerplate such as "(18 and Over with Valid Government ID)" or "*SOLD OUT*"
const AGE_NOTE =
  /\s*[-–]?\s*\((?=[^)]*(?:\d\d\s*(?:\+|and over)|all ages|minors|under 18|legal guardian))[^)]*\)|\s+-?\s*(?:ages?\s*)?\d\d\s*(?:\+|and over)\s*$/gi;
const SOLD_OUT_NOTE = /^[\s*[(]*sold out[\s*\])!:-]*|[\s*[(]+sold out[\s*\])!]*$/i;

function stripNotes(text) {
  const clean = decodeEntities(text).replace(AGE_NOTE, '').replace(SOLD_OUT_NOTE, '').trim();
  return clean || decodeEntities(text);
}

/** Brings every source's titles, times, ages and prices to one format. */
export function polishEvent(ev) {
  const title = stripNotes(ev.title);
  let headliner = stripNotes(ev.headliner);
  // "A Night With …" loses its artist when the title is split on "with"
  if (/^(an? )?(night|evening|tribute|celebration)$/i.test(headliner)) headliner = title;
  const price = /^\$0(\.00)?$/.test(ev.price || '')
    ? 'Free'
    : ev.price?.replace(/\$(\d+\.\d+)/g, (_, n) => `$${Math.round(Number(n))}`).replace(/\s+(to|-)\s+/, '–') || null;
  return {
    ...ev,
    title,
    headliner,
    support: (ev.support || []).map(stripNotes).filter((s) => s && !/^tba\.?$/i.test(s)),
    time: normalizeTime(ev.time),
    ageRestriction: normalizeAge(ev.ageRestriction) || normalizeAge(ev.title),
    price,
    soldOut: ev.soldOut || SOLD_OUT_NOTE.test(decodeEntities(ev.title)),
    genreIsVenueDefault: VENUE_DEFAULT_GENRE_SOURCES.has(ev.source) || undefined,
    spotifyUrl: ev.spotifyUrl?.includes('/search/')
      ? `https://open.spotify.com/search/${encodeURIComponent(headliner)}`
      : ev.spotifyUrl,
  };
}

function sameShow(a, b) {
  const [ha, hb] = [nameKey(a.headliner), nameKey(b.headliner)];
  if (ha === hb) return true;
  if (Math.min(ha.length, hb.length) >= 5 && (ha.startsWith(hb) || hb.startsWith(ha))) return true;
  // One source files the show under the act, the other under the party or tour name
  if (a.source === b.source) return false;
  const [ta, tb] = [nameKey(a.title), nameKey(b.title)];
  let shared = 0;
  while (shared < Math.min(ta.length, tb.length) && ta[shared] === tb[shared]) shared += 1;
  if (shared >= 6 && a.time && a.time === b.time) return true;
  return (hb.length >= 6 && nameKey(a.title).includes(hb)) || (ha.length >= 6 && nameKey(b.title).includes(ha));
}

function mergeInto(existing, ev) {
  if (!existing.previewAudioUrl && ev.previewAudioUrl) {
    existing.previewAudioUrl = ev.previewAudioUrl;
    existing.previewTrackTitle = ev.previewTrackTitle;
  }
  if (!existing.spotifyArtistId && ev.spotifyArtistId) {
    existing.spotifyArtistId = ev.spotifyArtistId;
    existing.spotifyUrl = ev.spotifyUrl;
  }
  for (const field of ['imageUrl', 'price', 'time', 'ageRestriction']) {
    if (!existing[field] && ev[field]) existing[field] = ev[field];
  }
  const weakGenre = (e) => GENERIC_GENRE.test(e.genre || '') || e.genreIsVenueDefault;
  if ((GENERIC_GENRE.test(existing.genre || '') && !GENERIC_GENRE.test(ev.genre || '')) || (weakGenre(existing) && !weakGenre(ev))) {
    existing.genre = ev.genre;
    existing.genreIsVenueDefault = ev.genreIsVenueDefault;
  }
  if (existing.support.length === 0 && ev.support.length > 0) existing.support = ev.support;
  existing.soldOut = existing.soldOut || ev.soldOut;
}

export function deduplicateEvents(allEvents) {
  const byVenueDate = new Map();
  for (const ev of allEvents) {
    const key = `${ev.venueId}|${ev.date}`;
    const shows = byVenueDate.get(key) || [];
    const existing = shows.find((s) => sameShow(s, ev));
    if (existing) mergeInto(existing, ev);
    else shows.push(ev);
    byVenueDate.set(key, shows);
  }
  return [...byVenueDate.values()]
    .flat()
    .sort((a, b) => a.date.localeCompare(b.date) || minutesOf(a.time) - minutesOf(b.time) || a.venueName.localeCompare(b.venueName));
}

// Venue calendars also list closures, private rentals, exhibits and add-ons, which aren't shows
const NOT_A_SHOW =
  /^(we are |we're )?closed\b|we are closed|private (event|rental|party)|\[private\]|pop-up box office|opening reception|^parking\b|parking pass|new years? eve package|^tbd\b|^\W*cancell?ed\b/i;
const MULTI_DAY_PASS = /\b((\d|two|three)[\s-]?day|weekend|quantum|festival|season)\b.*\bpass\b/i;

// A weekly residency can be listed a year out; past this window it only buries one-off shows
const RESIDENCY_MIN_DATES = 8;
const RESIDENCY_WINDOW_DAYS = 60;

export function dropNonShows(events) {
  const shows = events.filter((ev) => !NOT_A_SHOW.test(ev.title) && !NOT_A_SHOW.test(ev.headliner));
  const daysWithShows = new Set(shows.filter((e) => !MULTI_DAY_PASS.test(e.title)).map((e) => `${e.venueId}|${e.date}`));
  const counts = new Map();
  const seriesKey = (ev) => `${ev.venueId}|${nameKey(ev.title)}`;
  for (const ev of shows) counts.set(seriesKey(ev), (counts.get(seriesKey(ev)) || 0) + 1);
  const cutoff = new Date(Date.now() + RESIDENCY_WINDOW_DAYS * 864e5).toISOString().slice(0, 10);
  return shows.filter((ev) => {
    if (MULTI_DAY_PASS.test(ev.title) && daysWithShows.has(`${ev.venueId}|${ev.date}`)) return false;
    return counts.get(seriesKey(ev)) < RESIDENCY_MIN_DATES || ev.date <= cutoff;
  });
}

// Ticketmaster keeps selling the old room after a show moves, so the same night turns up twice.
// The old listing either says so in its title or is missing from that venue's own calendar.
const MOVED_TO = /\W*\bmoved to (the )?[^*\-–]+(\*|\s[-–]\s|$)\s*/i;

export function dropMovedShows(events) {
  const hasOwnCalendar = new Set(events.filter((e) => / Direct\b/.test(e.source)).map((e) => e.venueId));
  const night = (ev) => `${ev.date}|${nameKey(ev.headliner)}`;
  const venuesByNight = new Map();
  for (const ev of events) {
    if (!nameKey(ev.headliner)) continue;
    if (!venuesByNight.has(night(ev))) venuesByNight.set(night(ev), new Set());
    venuesByNight.get(night(ev)).add(ev.venueId);
  }
  return events
    .filter((ev) => {
      if ((venuesByNight.get(night(ev))?.size || 0) < 2) return true;
      if (MOVED_TO.test(ev.title)) return false;
      return !(ev.source === TM_SOURCE && hasOwnCalendar.has(ev.venueId));
    })
    .map((ev) => {
      const title = ev.title.replace(MOVED_TO, '').trim();
      return title && title !== ev.title ? { ...ev, title } : ev;
    });
}

function moveTo(ev, venueId) {
  const v = VENUES.find((venue) => venue.id === venueId);
  Object.assign(ev, {
    venueId: v.id,
    venueName: v.name,
    venueShort: v.shortName,
    corridor: v.corridor,
    neighborhood: v.neighborhood,
    address: v.address,
    distanceMiles: v.distanceMiles,
    lat: v.lat,
    lng: v.lng,
    venueColor: v.color,
  });
}

export function combineShows(polished) {
  const isDo312 = (ev) => ev.source === DO312_SOURCE;
  const settle = (events) => dropMovedShows(dropNonShows(deduplicateEvents(events)));
  const known = settle(polished.filter((ev) => !isDo312(ev)));
  const extra = reconcileDo312(known, dropNonShows(deduplicateEvents(polished.filter(isDo312))), { mergeInto, moveTo });
  return deduplicateEvents([...known, ...extra]);
}

// When a source is down, keep showing what it last reported instead of emptying the venue,
// but not for so long that cancelled shows linger
const MAX_CARRY_DAYS = 5;

export function carryOver(previous, results, failedTmVenueIds) {
  if (!previous?.events) return [];
  const failed = new Set(results.filter((r) => r.events.length === 0).map((r) => r.source));
  return previous.events
    .filter((ev) => failed.has(ev.source) || (ev.source === TM_SOURCE && failedTmVenueIds.has(ev.venueId)))
    .map((ev) => ({ ...ev, carriedSince: ev.carriedSince || previous.lastSyncedAt }))
    .filter((ev) => Date.now() - Date.parse(ev.carriedSince) < MAX_CARRY_DAYS * 864e5);
}

// Deezer allows 50 requests per 5 seconds; each artist lookup is two requests
const DEEZER_BATCH_SIZE = 8;
const DEEZER_BATCH_PAUSE_MS = 2000;
const ARTIST_LOOKUP_LIMIT = Number(process.env.ARTIST_LOOKUP_LIMIT) || 120;

async function deezerJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Deezer HTTP ${res.status}`);
  const data = await res.json();
  // Quota errors come back as HTTP 200 with an error body
  if (data.error) throw new Error(data.error.message || 'Deezer error');
  return data;
}

function artistNameKey(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/^the\s+/, '')
    .replace(/[^a-z0-9]/g, '');
}

async function lookupDeezerArtist(artistName) {
  const search = await deezerJson(
    `https://api.deezer.com/search/artist?q=${encodeURIComponent(artistName)}&limit=1`
  );
  const artist = search.data?.[0];
  // Search always returns its closest guess, so require the name to actually match
  if (!artist || artistNameKey(artist.name) !== artistNameKey(artistName)) {
    return { notFound: true };
  }
  const top = await deezerJson(`https://api.deezer.com/artist/${artist.id}/top?limit=1`);
  const topTrack = top.data?.[0];
  return {
    artistImage: artist.picture_big || artist.picture_medium || null,
    fans: artist.nb_fan || 0,
    topTrackTitle: topTrack ? `${artist.name} – ${topTrack.title}` : null,
    // Deezer preview URLs are signed and expire within minutes, so only the track id is kept;
    // the browser asks Deezer for a fresh URL when someone presses play
    previewTrackId: topTrack?.preview ? topTrack.id : null,
  };
}

async function enrichArtistsWithPreviews(events) {
  let artistCache = {};
  try {
    const raw = await fs.readFile(ARTIST_CACHE_FILE, 'utf-8');
    artistCache = JSON.parse(raw);
  } catch {
    artistCache = {};
  }

  const uncachedHeadliners = [
    ...new Set(
      // Shows waiting on the artist check go first; the rest only gain a preview
      [...events.filter(needsArtistCheck), ...events]
        .filter((e) => !e.previewAudioUrl && e.headliner && !artistCache[e.headliner.toLowerCase()])
        .map((e) => e.headliner)
    ),
  ].slice(0, ARTIST_LOOKUP_LIMIT);

  let updatedCache = false;
  for (let i = 0; i < uncachedHeadliners.length; i += DEEZER_BATCH_SIZE) {
    if (i > 0) await new Promise((resolve) => setTimeout(resolve, DEEZER_BATCH_PAUSE_MS));
    await Promise.all(
      uncachedHeadliners.slice(i, i + DEEZER_BATCH_SIZE).map(async (artistName) => {
        try {
          artistCache[artistName.toLowerCase()] = await lookupDeezerArtist(artistName);
          updatedCache = true;
        } catch {
          // Leave uncached so the next sync retries
        }
      })
    );
  }

  if (updatedCache) {
    try {
      await fs.writeFile(ARTIST_CACHE_FILE, JSON.stringify(artistCache, null, 2));
    } catch {
      // ignore
    }
  }

  for (const ev of events) {
    const cached = artistCache[ev.headliner?.toLowerCase()];
    if (cached && !cached.notFound) {
      if (!ev.previewAudioUrl && cached.previewTrackId) {
        ev.previewTrackId = cached.previewTrackId;
        ev.previewTrackTitle = cached.topTrackTitle;
      }
      if (!ev.imageUrl && cached.artistImage) {
        ev.imageUrl = cached.artistImage;
      }
      ev.artistFans = cached.fans || null;
    }
  }

  return events;
}

async function readPreviousPayload() {
  for (const file of [CACHE_FILE, path.join(__dirname, '..', 'public', 'events_snapshot.json')]) {
    try {
      return JSON.parse(await fs.readFile(file, 'utf-8'));
    } catch {
      // Try the next copy
    }
  }
  return null;
}

export async function syncAllChicagoMusicEvents() {
  const startedAt = new Date().toISOString();
  const previous = await readPreviousPayload();
  const failedTmVenueIds = new Set();

  // Earlier sources win when two list the same show, so ticketing feeds go first
  const sources = [
    { source: TM_SOURCE, load: () => fetchTicketmasterEvents(failedTmVenueIds) },
    { source: 'DICE.fm', load: fetchDiceEvents },
    { source: 'Radius Direct / AXS', load: scrapeRadiusDirect },
    { source: 'Audiotree / LH+ST Direct', load: scrapeLhStDirect },
    { source: 'Concord Direct', load: scrapeConcordDirect },
    { source: "Cole's Bar Direct", load: scrapeColesDirect },
    { source: 'The Whistler Direct', load: scrapeWhistlerDirect },
    { source: 'The Hideout Direct', load: scrapeHideoutDirect },
    { source: 'Navy Pier Direct', load: scrapeNavyPierDirect },
    { source: "Dorian's Direct", load: scrapeDoriansDirect },
    ...DIRECT_SOURCES,
    { source: DO312_SOURCE, load: fetchDo312Events },
  ];
  const results = await Promise.all(
    sources.map(async ({ source, load }) => {
      try {
        return { source, events: await load() };
      } catch (err) {
        console.error(`${source} failed:`, err.message);
        return { source, events: [] };
      }
    })
  );

  const carried = carryOver(previous, results, failedTmVenueIds);
  const emptySources = results.filter((r) => r.events.length === 0).map((r) => r.source);
  if (emptySources.length || failedTmVenueIds.size) {
    console.warn(
      `Sources with no data: ${[...emptySources, ...[...failedTmVenueIds].map((id) => `Ticketmaster/${id}`)].join(', ')}; kept ${carried.length} earlier listings.`
    );
  }

  const { startDate, endDate } = getTwelveMonthHorizon();
  const polished = [...results.flatMap((r) => r.events), ...carried]
    .filter((ev) => ev.date >= startDate && ev.date <= endDate)
    .map(polishEvent);
  const shows = combineShows(polished);

  const enriched = (await enrichArtistsWithPreviews(shows)).filter(passesArtistCheck);

  const payload = {
    lastSyncedAt: new Date().toISOString(),
    startedAt,
    horizon: { startDate, endDate, months: 12 },
    wardCenter: WARD_1_CENTER,
    sourceBreakdown: {
      ...Object.fromEntries(results.map((r) => [r.source, r.events.length])),
      carriedOver: carried.length,
      uniqueEvents: enriched.length,
    },
    // Ticketmaster keys stay server-side; the payload is published as a static snapshot
    venues: VENUES.map(({ tmApiKey, tmOffsite, ...venue }) => venue),
    events: enriched,
  };

  if (enriched.length > 0) {
    try {
      await fs.writeFile(CACHE_FILE, JSON.stringify(payload, null, 2));
      // Also write to public/events_snapshot.json so Vite static frontend always has the latest snapshot
      const publicDir = path.join(__dirname, '..', 'public');
      await fs.mkdir(publicDir, { recursive: true });
      await fs.writeFile(path.join(publicDir, 'events_snapshot.json'), JSON.stringify(payload, null, 2));
    } catch (err) {
      console.error('Failed to write cache:', err.message);
    }
  } else {
    console.warn('Sync returned 0 events; keeping existing cache and snapshot untouched.');
  }

  return payload;
}

export async function getCachedOrSyncEvents(force = false) {
  if (!force) {
    try {
      const raw = await fs.readFile(CACHE_FILE, 'utf-8');
      const data = JSON.parse(raw);
      if (data?.events?.length > 0) return data;
    } catch {
      // Cache doesn't exist yet
    }
  }
  return syncAllChicagoMusicEvents();
}
