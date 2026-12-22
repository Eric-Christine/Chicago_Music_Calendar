function escapeIcs(str) {
  return String(str || '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');
}

// Local Chicago clock times. Shows without a published time become all-day entries.
function eventTimes(ev) {
  const day = ev.date.replace(/-/g, '');
  const m = (ev.time || '').match(/^(\d+):(\d+) ([AP])M$/);
  if (!m) return [`DTSTART;VALUE=DATE:${day}`];
  const hour = (Number(m[1]) % 12) + (m[3] === 'P' ? 12 : 0);
  return [`DTSTART;TZID=America/Chicago:${day}T${String(hour).padStart(2, '0')}${m[2]}00`, 'DURATION:PT3H'];
}

export function buildIcs(data, { venueFilter = null, corridorFilter = null } = {}) {
  let events = data.events || [];
  if (venueFilter) {
    events = events.filter((e) => venueFilter.includes(e.venueId));
  }
  if (corridorFilter && corridorFilter !== 'ALL') {
    events = events.filter((e) => e.corridor === corridorFilter);
  }

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Ward 1 Chicago Music Calendar//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:Chicago Ward 1 Live Music Calendar',
    'X-WR-TIMEZONE:America/Chicago',
    'BEGIN:VTIMEZONE',
    'TZID:America/Chicago',
    'BEGIN:DAYLIGHT',
    'TZOFFSETFROM:-0600',
    'TZOFFSETTO:-0500',
    'DTSTART:20070311T020000',
    'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU',
    'END:DAYLIGHT',
    'BEGIN:STANDARD',
    'TZOFFSETFROM:-0500',
    'TZOFFSETTO:-0600',
    'DTSTART:20071104T020000',
    'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU',
    'END:STANDARD',
    'END:VTIMEZONE',
  ];

  for (const ev of events.slice(0, 5000)) {
    const desc = [
      `Headliner: ${ev.headliner}`,
      ev.support?.length ? `Support: ${ev.support.join(', ')}` : '',
      `Venue: ${ev.venueName} (${ev.distanceMiles} mi from Ward 1)`,
      ev.time ? `Showtime: ${ev.time}` : 'Showtime: see tickets link',
      ev.price ? `Price: ${ev.price}` : '',
      `Tickets: ${ev.ticketUrl}`,
      `Spotify: ${ev.spotifyUrl}`,
    ]
      .filter(Boolean)
      .join('\\n');

    lines.push(
      'BEGIN:VEVENT',
      `UID:${ev.id}@chicagomusiccalendar.local`,
      `DTSTAMP:${new Date().toISOString().replace(/[-:]/g, '').split('.')[0]}Z`,
      ...eventTimes(ev),
      `SUMMARY:${escapeIcs(`${ev.headliner} @ ${ev.venueShort}`)}`,
      `LOCATION:${escapeIcs(`${ev.venueName}, ${ev.address}`)}`,
      `DESCRIPTION:${desc}`,
      `URL:${ev.ticketUrl}`,
      'END:VEVENT'
    );
  }

  lines.push('END:VCALENDAR');
  return lines.join('\r\n');
}
