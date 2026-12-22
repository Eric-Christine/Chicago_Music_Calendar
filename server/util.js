// Parsing helpers shared by every scraper
const MONTHS = {
  jan: '01', january: '01',
  feb: '02', february: '02',
  mar: '03', march: '03',
  apr: '04', april: '04',
  may: '05',
  jun: '06', june: '06',
  jul: '07', july: '07',
  aug: '08', august: '08',
  sep: '09', sept: '09', september: '09',
  oct: '10', october: '10',
  nov: '11', november: '11',
  dec: '12', december: '12',
};

const NAMED_ENTITIES = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ', middot: '·', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', hellip: '…' };

function decodeOnce(str) {
  return str
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n) => NAMED_ENTITIES[n.toLowerCase()] ?? m);
}

export function decodeEntities(str) {
  if (!str) return '';
  // Some feeds double-encode ("&amp;#8211;"), hence two passes
  return decodeOnce(decodeOnce(str))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function getChicagoToday() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
}

export function getTwelveMonthHorizon() {
  const now = new Date();
  const end = new Date(now);
  end.setFullYear(end.getFullYear() + 1);
  return {
    startDate: getChicagoToday(),
    endDate: end.toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }),
    startIso: now.toISOString().split('.')[0] + 'Z',
    endIso: end.toISOString().split('.')[0] + 'Z',
  };
}

export function normalizeDateString(raw, referenceDate = getChicagoToday()) {
  if (!raw) return null;
  const clean = raw.replace(/\s+/g, ' ').trim();

  const isoMatch = clean.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;

  const urlDateMatch = clean.match(/(\d{2})-(\d{2})-(\d{4})/);
  if (urlDateMatch) return `${urlDateMatch[3]}-${urlDateMatch[1]}-${urlDateMatch[2]}`;

  const mMatch = clean.match(/([A-Za-z]+)[.,]?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?/);
  if (mMatch) {
    const mKey = mMatch[1].toLowerCase().slice(0, 3);
    const month = MONTHS[mKey];
    if (month) {
      const day = String(mMatch[2]).padStart(2, '0');
      const refYear = Number(referenceDate.slice(0, 4));
      let year = mMatch[3] ? Number(mMatch[3]) : refYear;
      if (!mMatch[3]) {
        // Without an explicit year, any date more than 3 days before today belongs to next year
        const candidate = `${year}-${month}-${day}`;
        const cutoff = new Date(`${referenceDate}T12:00:00Z`);
        cutoff.setUTCDate(cutoff.getUTCDate() - 3);
        const cutoffStr = cutoff.toISOString().slice(0, 10);
        if (candidate < cutoffStr) {
          year = refYear + 1;
        }
      }
      return `${year}-${month}-${day}`;
    }
  }
  return null;
}

export function cleanArtistName(title) {
  if (!title) return '';
  return decodeEntities(title)
    // Needs a spaced dash or a colon, so hyphenated names ("Rosa's All-Star Band") survive
    .replace(/(?:\s+[-–—]\s*|:\s+).*\b(tour|presents|live|anniversary|album|benefit|night|experience)\b.*$/i, '')
    .replace(/\s*\((18\+|21\+|17\+|all ages|sold out|rescheduled|late show|early show).*?\)/gi, '')
    .replace(/\s*-\s*Ages\s*\d+\+/gi, '')
    .replace(/^(Audiotree Presents|Riot Fest Presents|React Presents|Empty Bottle Presents|Collectiv Presents|1833 Presents|Kickstand Productions Presents)\s*[:\-–]?\s*/i, '')
    .split(/\s+(?:w\/|with|feat\.|featuring|\/|\+)\s+/i)[0]
    .trim();
}

export function format24To12(timeStr) {
  const [hStr, mStr] = timeStr.split(':');
  let h = parseInt(hStr, 10);
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return `${h}:${mStr} ${ampm}`;
}


/** Normalizes "8pm", "8:00PM", "Doors @ 8 pm" to "8:00 PM"; returns null when no clock time is present. */
export function normalizeTime(raw) {
  const m = String(raw || '').match(/(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\b/i);
  if (!m || Number(m[1]) < 1 || Number(m[1]) > 12) return null;
  return `${Number(m[1])}:${m[2] || '00'} ${m[3].toUpperCase()}M`;
}

/** Prefers the show time over the doors time in strings like "Doors: 7 pm // Show: 8 pm". */
export function showTimeFrom(text) {
  const show = String(text || '').match(/show\s*:?\s*(\d{1,2}(?::\d{2})?\s*[ap]\.?m)/i);
  return normalizeTime(show?.[1] || text);
}

/** Reduces the sources' free-text age rules to "21+", "18+", "17+" … or "All ages"; null when unknown. */
export function normalizeAge(raw) {
  const text = String(raw || '');
  if (/all[\s-]ages/i.test(text)) return 'All ages';
  const m = text.match(/\b(1[4-9]|2[0-9]|30)\s*(?:\+|and (?:over|up|older))/i);
  return m ? `${m[1]}+` : null;
}

export function chicagoParts(value) {
  const d = new Date(value);
  return {
    date: d.toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }),
    time: d.toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' }).replace(/\u202f/g, ' '),
  };
}

export function nameKey(name) {
  return String(name || '')
    .replace(/ł/gi, 'l')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/^the\s+/, '')
    .replace(/[^a-z0-9]/g, '');
}

export async function fetchText(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
    signal: AbortSignal.timeout(25_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.text();
}
