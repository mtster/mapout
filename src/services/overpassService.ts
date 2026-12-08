import {
  LatLng,
  OpeningHoursEvaluation,
  VenueCategoryGroup,
  VenuePlace,
} from '../types';
import { calculateHaversineDistance } from './turfMathService';

export interface MapViewportBounds {
  south: number;
  west: number;
  north: number;
  east: number;
}

const OVERPASS_ENDPOINTS = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
];

const photoCache = new Map<string, string[]>();
const overpassResultCache = new Map<string, { timestamp: number; places: VenuePlace[] }>();
const OVERPASS_CACHE_TTL_MS = 2 * 60 * 1000;

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const DAY_NAMES_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const OSM_DAY_MAP: Record<string, number> = {
  su: 0,
  mo: 1,
  tu: 2,
  we: 3,
  th: 4,
  fr: 5,
  sa: 6,
};

const DISPLAY_DAY_ORDER = [1, 2, 3, 4, 5, 6, 0]; // Mon -> Sun

function parseTimeToMinutes(hhmm: string): number | null {
  const m = hhmm.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  if (h < 0 || h > 24 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function formatMinutesHHMM(totalMinutes: number): string {
  const norm = ((totalMinutes % 1440) + 1440) % 1440;
  const h = Math.floor(norm / 60);
  const m = norm % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function expandDayToken(dayExpr: string): number[] {
  const clean = dayExpr.trim().toLowerCase();
  if (!clean || clean === 'daily' || clean === 'every day') {
    return [0, 1, 2, 3, 4, 5, 6];
  }
  const result = new Set<number>();
  const parts = clean.split(',');
  for (const part of parts) {
    const p = part.trim();
    const rangeMatch = p.match(/^(mo|tu|we|th|fr|sa|su)\s*-\s*(mo|tu|we|th|fr|sa|su)$/);
    if (rangeMatch) {
      const start = OSM_DAY_MAP[rangeMatch[1]];
      const end = OSM_DAY_MAP[rangeMatch[2]];
      let d = start;
      for (let guard = 0; guard < 7; guard++) {
        result.add(d);
        if (d === end) break;
        d = (d + 1) % 7;
      }
      continue;
    }
    const singleMatch = p.match(/^(mo|tu|we|th|fr|sa|su)$/);
    if (singleMatch) {
      result.add(OSM_DAY_MAP[singleMatch[1]]);
    }
  }
  return Array.from(result);
}

/**
 * Evaluates standard OpenStreetMap `opening_hours` strings client-side (e.g. "24/7",
 * "Mo-Fr 09:00-22:00; Sa-Su 10:00-23:00", "08:00-02:00") into current open/closed status
 * plus a normalized Mon-Sun schedule.
 */
export function evaluateOsmOpeningHours(raw?: string): OpeningHoursEvaluation | undefined {
  if (!raw || !raw.trim()) return undefined;
  const trimmed = raw.trim();

  if (/^24\s*\/\s*7$/i.test(trimmed)) {
    return {
      isOpen: true,
      statusLabel: 'Open 24 hours',
      detailLabel: 'Open 24/7',
      raw: trimmed,
      schedule: DISPLAY_DAY_ORDER.map((d) => ({
        day: DAY_NAMES_SHORT[d],
        hours: 'Open 24 hours',
      })),
    };
  }

  const dayRanges: Record<number, { start: number; end: number; label: string }[]> = {
    0: [],
    1: [],
    2: [],
    3: [],
    4: [],
    5: [],
    6: [],
  };
  const dayClosed = new Set<number>();

  const rules = trimmed.split(';').map((s) => s.trim()).filter(Boolean);
  let parsedAny = false;

  for (const rule of rules) {
    // Ignore public holiday overrides for base weekly table unless standalone
    if (/^PH\b/i.test(rule) && rules.length > 1) continue;

    // Match optional day prefix + time ranges or off/closed
    const match = rule.match(
      /^(?:((?:(?:mo|tu|we|th|fr|sa|su)(?:\s*-\s*(?:mo|tu|we|th|fr|sa|su))?)(?:\s*,\s*(?:mo|tu|we|th|fr|sa|su)(?:\s*-\s*(?:mo|tu|we|th|fr|sa|su))?)*|daily)\s+)?(.+)$/i
    );
    if (!match) continue;

    const daysPart = match[1];
    const timesPart = match[2].trim();
    const days = daysPart ? expandDayToken(daysPart) : [0, 1, 2, 3, 4, 5, 6];
    if (days.length === 0) continue;

    if (/^(off|closed)$/i.test(timesPart)) {
      days.forEach((d) => {
        dayRanges[d] = [];
        dayClosed.add(d);
      });
      parsedAny = true;
      continue;
    }

    const intervals: { start: number; end: number; label: string }[] = [];
    const timeSegments = timesPart.split(',').map((t) => t.trim());

    for (const seg of timeSegments) {
      const tm = seg.match(/^(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2}|\+)$/);
      if (!tm) continue;
      const startMin = parseTimeToMinutes(tm[1]);
      if (startMin === null) continue;
      let endMin = tm[2] === '+' ? 1440 : parseTimeToMinutes(tm[2]);
      if (endMin === null) continue;
      if (endMin <= startMin) {
        // Overnight shift e.g. 18:00-02:00
        endMin += 1440;
      }
      intervals.push({
        start: startMin,
        end: endMin,
        label: `${formatMinutesHHMM(startMin)}–${formatMinutesHHMM(endMin)}`,
      });
    }

    if (intervals.length > 0) {
      days.forEach((d) => {
        dayClosed.delete(d);
        dayRanges[d] = [...intervals];
      });
      parsedAny = true;
    }
  }

  const schedule = DISPLAY_DAY_ORDER.map((d) => {
    const ranges = dayRanges[d];
    if (ranges && ranges.length > 0) {
      return {
        day: DAY_NAMES_SHORT[d],
        hours: ranges.map((r) => r.label).join(', '),
      };
    }
    if (dayClosed.has(d)) {
      return { day: DAY_NAMES_SHORT[d], hours: 'Closed' };
    }
    return { day: DAY_NAMES_SHORT[d], hours: parsedAny ? 'Closed' : trimmed };
  });

  if (!parsedAny) {
    return {
      isOpen: null,
      statusLabel: 'Hours listed',
      detailLabel: trimmed,
      raw: trimmed,
      schedule: [],
    };
  }

  const now = new Date();
  const today = now.getDay();
  const yesterday = (today + 6) % 7;
  const nowMin = now.getHours() * 60 + now.getMinutes();

  // Check if yesterday's overnight shift spans into today
  for (const rng of dayRanges[yesterday] || []) {
    if (rng.end > 1440 && nowMin < rng.end - 1440) {
      const closesAt = formatMinutesHHMM(rng.end);
      return {
        isOpen: true,
        statusLabel: 'Open now',
        detailLabel: `Closes ${closesAt}`,
        raw: trimmed,
        schedule,
      };
    }
  }

  // Check today's intervals
  const todayRanges = [...(dayRanges[today] || [])].sort((a, b) => a.start - b.start);
  for (const rng of todayRanges) {
    if (nowMin >= rng.start && nowMin < rng.end) {
      const closesAt = rng.end === 1440 ? '24:00' : formatMinutesHHMM(rng.end);
      return {
        isOpen: true,
        statusLabel: 'Open now',
        detailLabel: `Closes ${closesAt}`,
        raw: trimmed,
        schedule,
      };
    }
  }

  // Currently closed — find next opening window
  const nextToday = todayRanges.find((r) => r.start > nowMin);
  if (nextToday) {
    return {
      isOpen: false,
      statusLabel: 'Closed',
      detailLabel: `Opens ${formatMinutesHHMM(nextToday.start)}`,
      raw: trimmed,
      schedule,
    };
  }

  for (let offset = 1; offset <= 7; offset++) {
    const checkDay = (today + offset) % 7;
    const ranges = [...(dayRanges[checkDay] || [])].sort((a, b) => a.start - b.start);
    if (ranges.length > 0) {
      const dayLabel = offset === 1 ? 'tomorrow' : DAY_NAMES_SHORT[checkDay];
      return {
        isOpen: false,
        statusLabel: 'Closed',
        detailLabel: `Opens ${dayLabel} ${formatMinutesHHMM(ranges[0].start)}`,
        raw: trimmed,
        schedule,
      };
    }
  }

  return {
    isOpen: false,
    statusLabel: 'Closed',
    detailLabel: trimmed,
    raw: trimmed,
    schedule,
  };
}

function classifyOsmCategory(tags: Record<string, string>): {
  label: string;
  group: VenueCategoryGroup;
} {
  const amenity = (tags.amenity || '').toLowerCase();
  const shop = (tags.shop || '').toLowerCase();
  const tourism = (tags.tourism || '').toLowerCase();
  const leisure = (tags.leisure || '').toLowerCase();

  if (amenity === 'cafe' || amenity === 'coffee_shop') {
    return { label: 'Cafe & Coffee', group: 'cafe' };
  }
  if (amenity === 'fast_food') {
    return { label: 'Fast Food', group: 'food' };
  }
  if (amenity === 'restaurant') {
    return { label: 'Restaurant', group: 'food' };
  }
  if (amenity === 'bar' || amenity === 'pub') {
    return { label: amenity === 'pub' ? 'Pub' : 'Bar', group: 'food' };
  }
  if (amenity === 'food_court') {
    return { label: 'Food Court', group: 'food' };
  }
  if (amenity === 'fuel') {
    return { label: 'Gas Station', group: 'fuel' };
  }
  if (amenity === 'charging_station') {
    return { label: 'EV Charger', group: 'fuel' };
  }
  if (amenity === 'pharmacy') {
    return { label: 'Pharmacy', group: 'health' };
  }
  if (amenity === 'hospital' || amenity === 'clinic' || amenity === 'doctors') {
    return {
      label: amenity === 'hospital' ? 'Hospital' : 'Clinic',
      group: 'health',
    };
  }
  if (amenity === 'bank' || amenity === 'atm') {
    return { label: amenity === 'atm' ? 'ATM' : 'Bank', group: 'bank' };
  }
  if (shop) {
    const cleanShop = shop.replace(/_/g, ' ');
    return {
      label: cleanShop.charAt(0).toUpperCase() + cleanShop.slice(1),
      group: 'shop',
    };
  }
  if (leisure === 'park' || leisure === 'garden' || leisure === 'nature_reserve') {
    return {
      label: leisure === 'garden' ? 'Garden' : 'Park',
      group: 'park',
    };
  }
  if (tourism === 'hotel' || tourism === 'hostel' || tourism === 'guest_house') {
    return {
      label: tourism.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
      group: 'hotel',
    };
  }

  const fallback = (amenity || leisure || tourism || tags.building || 'Place')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());

  return { label: fallback, group: 'place' };
}

function escapeOverpassRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildBrandSpellingPattern(query: string): string {
  const lower = query.toLowerCase().trim();
  // Common real-world brand typos / bilingual equivalents for seamless matching
  if (/^ma?cdonald'?s?$/.test(lower) || lower.includes('მაკდონალდ')) {
    return "McDonald'?s?|MacDonald'?s?|მაკდონალდს";
  }
  if (/^starbucks?$/.test(lower) || lower.includes('სტარბაქს')) {
    return 'Starbucks|სტარბაქს';
  }
  if (/^kfc$/.test(lower) || lower.includes('ქეიეფსი')) {
    return 'KFC|Kentucky Fried Chicken|ქეიეფსი';
  }
  if (/^wendy'?s?$/.test(lower) || lower.includes('ვენდი')) {
    return "Wendy'?s?|ვენდი";
  }
  if (/^carrefour$/.test(lower) || lower.includes('კარფურ')) {
    return 'Carrefour|კარფურ';
  }
  if (/^spar$/.test(lower) || lower.includes('სპარ')) {
    return 'Spar|SPAR|სპარ';
  }
  if (/^nikora$/.test(lower) || lower.includes('ნიკორა')) {
    return 'Nikora|ნიკორა';
  }
  if (/^wissol$/.test(lower) || lower.includes('ვისოლ')) {
    return 'Wissol|ვისოლ';
  }
  if (/^gulf$/.test(lower) || lower.includes('გალფ')) {
    return 'Gulf|გალფ';
  }
  if (/^rompetrol$/.test(lower) || lower.includes('რომპეტროლ')) {
    return 'Rompetrol|რომპეტროლ';
  }
  if (/^socar$/.test(lower) || lower.includes('სოკარ')) {
    return 'Socar|SOCAR|სოკარ';
  }
  if (/^aversi$/.test(lower) || lower.includes('ავერს')) {
    return 'Aversi|ავერს';
  }
  if (/^psp$/.test(lower) || lower.includes('პსპ')) {
    return 'PSP|პსპ';
  }
  return escapeOverpassRegex(query.trim());
}

function buildOverpassQuery(query: string, bbox: string): string {
  const lower = query.toLowerCase().trim();

  if (
    lower === 'coffee' ||
    lower === 'cafe' ||
    lower === 'coffee cafe' ||
    lower === 'კაფე' ||
    lower === 'ყავა'
  ) {
    return `[out:json][timeout:14][bbox:${bbox}];
(
  nw["amenity"~"^(cafe|coffee_shop)$"];
);
out center tags 35;`;
  }

  if (
    lower === 'restaurant food' ||
    lower === 'food' ||
    lower === 'restaurant' ||
    lower === 'restaurants' ||
    lower === 'რესტორანი'
  ) {
    return `[out:json][timeout:14][bbox:${bbox}];
(
  nw["amenity"~"^(restaurant|fast_food|cafe|food_court|pub|bar)$"];
);
out center tags 35;`;
  }

  if (
    lower === 'gas station ev charger' ||
    lower === 'fuel' ||
    lower === 'gas' ||
    lower === 'gas station' ||
    lower === 'ev' ||
    lower === 'ev charger' ||
    lower === 'ბენზინი'
  ) {
    return `[out:json][timeout:14][bbox:${bbox}];
(
  nw["amenity"~"^(fuel|charging_station)$"];
);
out center tags 35;`;
  }

  if (
    lower === 'supermarket grocery' ||
    lower === 'groceries' ||
    lower === 'grocery' ||
    lower === 'supermarket' ||
    lower === 'მარკეტი'
  ) {
    return `[out:json][timeout:14][bbox:${bbox}];
(
  nw["shop"~"^(supermarket|convenience|grocery|department_store|greengrocer)$"];
);
out center tags 35;`;
  }

  if (
    lower === 'park nature' ||
    lower === 'park' ||
    lower === 'parks' ||
    lower === 'nature' ||
    lower === 'პარკი'
  ) {
    return `[out:json][timeout:14][bbox:${bbox}];
(
  nw["leisure"~"^(park|garden|nature_reserve|playground)$"];
);
out center tags 35;`;
  }

  if (lower === 'pharmacy' || lower === 'drugstore' || lower === 'აფთიაქი') {
    return `[out:json][timeout:14][bbox:${bbox}];
(
  nw["amenity"="pharmacy"];
);
out center tags 35;`;
  }

  if (lower === 'hotel' || lower === 'hotels' || lower === 'სასტუმრო') {
    return `[out:json][timeout:14][bbox:${bbox}];
(
  nw["tourism"~"^(hotel|hostel|guest_house|apartment)$"];
);
out center tags 35;`;
  }

  if (lower === 'atm' || lower === 'bank' || lower === 'banks' || lower === 'ბანკი') {
    return `[out:json][timeout:14][bbox:${bbox}];
(
  nw["amenity"~"^(bank|atm)$"];
);
out center tags 35;`;
  }

  if (lower === 'hospital' || lower === 'clinic' || lower === 'კლინიკა') {
    return `[out:json][timeout:14][bbox:${bbox}];
(
  nw["amenity"~"^(hospital|clinic|doctors)$"];
);
out center tags 35;`;
  }

  if (lower === 'gym' || lower === 'fitness' || lower === 'სპორტდარბაზი' || lower === 'ფიტნესი') {
    return `[out:json][timeout:14][bbox:${bbox}];
(
  nw["leisure"~"^(fitness_centre|sports_centre)$"];
);
out center tags 35;`;
  }

  if (lower === 'bakery' || lower === 'საცხობი') {
    return `[out:json][timeout:14][bbox:${bbox}];
(
  nw["shop"="bakery"];
);
out center tags 35;`;
  }

  if (lower === 'parking' || lower === 'პარკინგი') {
    return `[out:json][timeout:14][bbox:${bbox}];
(
  nw["amenity"="parking"];
);
out center tags 35;`;
  }

  if (lower === 'car wash' || lower === 'carwash' || lower === 'ავტოსამრეცხაო') {
    return `[out:json][timeout:14][bbox:${bbox}];
(
  nw["amenity"="car_wash"];
);
out center tags 35;`;
  }

  if (lower === 'dentist' || lower === 'სტომატოლოგი') {
    return `[out:json][timeout:14][bbox:${bbox}];
(
  nw["amenity"="dentist"];
);
out center tags 35;`;
  }

  const pattern = buildBrandSpellingPattern(query);
  // IMPORTANT: Avoid key-regex filters like [~"^(name|brand)$"~"..."] which bypass Overpass indexes
  // and cause full-bbox tag scans (504 timeouts). Filter on exact indexed keys & POI way tags instead.
  return `[out:json][timeout:14][bbox:${bbox}];
(
  node["name"~"${pattern}",i];
  node["brand"~"${pattern}",i];
  node["name:en"~"${pattern}",i];
  node["cuisine"~"${pattern}",i];
  way["amenity"]["name"~"${pattern}",i];
  way["amenity"]["brand"~"${pattern}",i];
  way["shop"]["name"~"${pattern}",i];
  way["shop"]["brand"~"${pattern}",i];
  way["tourism"]["name"~"${pattern}",i];
  way["leisure"]["name"~"${pattern}",i];
);
out center tags 35;`;
}

const DENSE_CATEGORY_TERMS = new Set([
  'coffee', 'cafe', 'coffee cafe', 'კაფე', 'ყავა',
  'restaurant food', 'food', 'restaurant', 'restaurants', 'რესტორანი',
  'gas station ev charger', 'fuel', 'gas', 'gas station', 'ev', 'ev charger', 'ბენზინი',
  'supermarket grocery', 'groceries', 'grocery', 'supermarket', 'მარკეტი',
  'park nature', 'park', 'parks', 'nature', 'პარკი',
  'pharmacy', 'drugstore', 'აფთიაქი',
  'hotel', 'hotels', 'სასტუმრო',
  'atm', 'bank', 'banks', 'ბანკი',
  'hospital', 'clinic', 'კლინიკა',
  'gym', 'fitness', 'სპორტდარბაზი', 'ფიტნესი',
  'bakery', 'საცხობი',
  'parking', 'პარკინგი',
  'car wash', 'carwash', 'ავტოსამრეცხაო',
  'dentist', 'სტომატოლოგი',
]);

function buildBoundsForTier(
  bounds: MapViewportBounds,
  minLatSpan: number,
  minLngSpan: number,
  maxLatSpan: number,
  maxLngSpan: number,
  userCoords?: LatLng
): MapViewportBounds {
  const rawLatSpan = Math.abs(bounds.north - bounds.south);
  const rawLngSpan = Math.abs(bounds.east - bounds.west);

  // If the map is zoomed out to country/globe level (> 1.5 deg) and we have GPS,
  // anchor adaptive search around the user's real location just like Google Maps.
  const useGpsAnchor = !!userCoords && (rawLatSpan > 1.5 || rawLngSpan > 1.5);
  const centerLat = useGpsAnchor ? userCoords[0] : (bounds.south + bounds.north) * 0.5;
  const centerLng = useGpsAnchor ? userCoords[1] : (bounds.west + bounds.east) * 0.5;

  const latSpan = Math.min(Math.max(rawLatSpan, minLatSpan), maxLatSpan);
  const lngSpan = Math.min(Math.max(rawLngSpan, minLngSpan), maxLngSpan);

  return {
    south: Math.max(-85, centerLat - latSpan * 0.5),
    north: Math.min(85, centerLat + latSpan * 0.5),
    west: centerLng - lngSpan * 0.5,
    east: centerLng + lngSpan * 0.5,
  };
}

async function fetchOverpassEndpoint(
  endpoint: string,
  ql: string,
  callerSignal?: AbortSignal,
  timeoutMs = 15000
): Promise<any> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  const onCallerAbort = () => controller.abort();
  if (callerSignal) {
    if (callerSignal.aborted) {
      clearTimeout(timeoutId);
      throw new DOMException('Aborted', 'AbortError');
    }
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        // Keep headers strictly CORS-safelisted and avoid Accept: application/json (406 on some mirrors)
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      },
      body: `data=${encodeURIComponent(ql)}`,
      signal: controller.signal,
    });

    if (!res.ok) {
      throw new Error(`Overpass HTTP ${res.status} (${endpoint})`);
    }

    const rawText = await res.text();
    const trimmedText = rawText.trim();
    if (!trimmedText.startsWith('{')) {
      throw new Error(`Overpass returned non-JSON response (${endpoint})`);
    }

    const parsed = JSON.parse(trimmedText);
    if (!parsed || !Array.isArray(parsed.elements)) {
      throw new Error(`Overpass missing elements array (${endpoint})`);
    }
    // Note: if Overpass hit a partial remark/timeout with 0 elements, treat as retryable failure
    if (parsed.remark && parsed.elements.length === 0) {
      throw new Error(`Overpass remark: ${parsed.remark}`);
    }
    return parsed;
  } catch (err: any) {
    if (callerSignal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (err?.name === 'AbortError') {
      throw new Error(`Overpass timeout after ${timeoutMs}ms (${endpoint})`);
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}

async function runOverpassWithFallback(
  ql: string,
  startOffset = 0,
  signal?: AbortSignal
): Promise<any> {
  let data: any = null;
  let lastError: unknown = null;

  const orderedEndpoints = [
    ...OVERPASS_ENDPOINTS.slice(startOffset % OVERPASS_ENDPOINTS.length),
    ...OVERPASS_ENDPOINTS.slice(0, startOffset % OVERPASS_ENDPOINTS.length),
  ];

  for (const endpoint of orderedEndpoints) {
    if (signal?.aborted) return null;
    try {
      data = await fetchOverpassEndpoint(endpoint, ql, signal, 15000);
      break;
    } catch (err: any) {
      if (err?.name === 'AbortError' || signal?.aborted) return null;
      lastError = err;
    }
  }

  // If all mirrors hit transient rate-limits/504s, back off briefly and retry primary mirror once
  if (!data && !signal?.aborted) {
    try {
      await sleepWithSignal(1800, signal);
      data = await fetchOverpassEndpoint(OVERPASS_ENDPOINTS[0], ql, signal, 15000);
    } catch (err: any) {
      if (err?.name === 'AbortError' || signal?.aborted) return null;
      lastError = err;
    }
  }

  if (!data || !Array.isArray(data.elements)) {
    if (lastError) throw lastError;
    return { elements: [] };
  }

  return data;
}

/**
 * Searches matching real-world venues using the free OpenStreetMap Overpass API.
 * Behaves like Google Maps: independent of zoom level, it searches nearby first and
 * automatically expands outward across the wider district / whole city if needed.
 * When `isStrictArea` is true ("Search this area"), it honors the visible area bounds directly.
 */
export async function searchPlacesInBounds(
  query: string,
  bounds: MapViewportBounds,
  userCoords?: LatLng,
  signal?: AbortSignal,
  options?: { isStrictArea?: boolean }
): Promise<VenuePlace[]> {
  const trimmed = query.trim();
  if (!trimmed || trimmed.length < 2) return [];
  if (signal?.aborted) return [];

  const isDenseCat = DENSE_CATEGORY_TERMS.has(trimmed.toLowerCase());
  const isStrict = options?.isStrictArea === true;

  // Build progressive search radii:
  // - Strict ("Search this area"): honor framed viewport (min ~850m, max ~18km)
  // - Dense categories ("Coffee", "Food", etc.): ~3km neighborhood first -> auto-expand ~18km city-wide if 0 found
  // - Named brands / text ("McDonald's", "Carrefour", etc.): ~7km district first -> auto-expand ~18km city-wide if 0 found
  const tiers: MapViewportBounds[] = isStrict
    ? [buildBoundsForTier(bounds, 0.008, 0.01, 0.16, 0.22, userCoords)]
    : isDenseCat
    ? [
        buildBoundsForTier(bounds, 0.028, 0.036, 0.14, 0.18, userCoords),
        buildBoundsForTier(bounds, 0.16, 0.22, 0.16, 0.22, userCoords),
      ]
    : [
        buildBoundsForTier(bounds, 0.065, 0.09, 0.16, 0.22, userCoords),
        buildBoundsForTier(bounds, 0.16, 0.22, 0.16, 0.22, userCoords),
      ];

  let data: any = null;
  let activeBounds = tiers[0];
  let cacheKey = '';
  let prevBboxStr = '';

  for (let i = 0; i < tiers.length; i++) {
    if (signal?.aborted) return [];
    activeBounds = tiers[i];
    const bboxStr = `${activeBounds.south.toFixed(5)},${activeBounds.west.toFixed(5)},${activeBounds.north.toFixed(5)},${activeBounds.east.toFixed(5)}`;
    if (bboxStr === prevBboxStr) continue;
    prevBboxStr = bboxStr;

    cacheKey = `${trimmed.toLowerCase()}|${activeBounds.south.toFixed(2)},${activeBounds.west.toFixed(2)},${activeBounds.north.toFixed(2)},${activeBounds.east.toFixed(2)}`;
    const cached = overpassResultCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < OVERPASS_CACHE_TTL_MS) {
      if (cached.places.length > 0 || i === tiers.length - 1) {
        return cached.places;
      }
      continue;
    }

    const ql = buildOverpassQuery(trimmed, bboxStr);
    // Rotate endpoint on expansion pass to avoid tripping same-mirror rapid-burst limits
    const resData = await runOverpassWithFallback(ql, i, signal);
    if (signal?.aborted || !resData) return [];

    data = resData;
    if (data.elements && data.elements.length > 0) {
      break;
    }
  }

  if (!data || !Array.isArray(data.elements)) {
    return [];
  }

  const refCenter: LatLng = userCoords || [
    (activeBounds.south + activeBounds.north) * 0.5,
    (activeBounds.west + activeBounds.east) * 0.5,
  ];

  const seenCoords = new Set<string>();
  const venues: VenuePlace[] = [];

  for (const el of data.elements) {
    const tags: Record<string, string> = el.tags || {};
    const lat = typeof el.lat === 'number' ? el.lat : el.center?.lat;
    const lng = typeof el.lon === 'number' ? el.lon : el.center?.lon;
    if (typeof lat !== 'number' || typeof lng !== 'number') continue;

    // Require at least a meaningful name, brand, or recognizable POI category
    const primaryName =
      tags['name:en'] || tags.name || tags['brand:en'] || tags.brand || tags.operator;
    const categoryInfo = classifyOsmCategory(tags);
    const displayName = primaryName || categoryInfo.label;

    const dedupKey = `${displayName.toLowerCase()}-${lat.toFixed(4)}-${lng.toFixed(4)}`;
    if (seenCoords.has(dedupKey)) continue;
    seenCoords.add(dedupKey);

    const localName =
      tags.name && primaryName && tags.name.toLowerCase() !== primaryName.toLowerCase()
        ? tags.name
        : undefined;

    const street = tags['addr:street'] || tags['addr:place'] || undefined;
    const housenumber = tags['addr:housenumber'] || undefined;
    const suburb = tags['addr:suburb'] || tags['addr:district'] || tags['addr:quarter'] || undefined;
    const city = tags['addr:city'] || tags['addr:town'] || undefined;

    const streetLine = street
      ? housenumber
        ? `${housenumber} ${street}`
        : street
      : undefined;
    const address = [streetLine, suburb, city].filter(Boolean).join(', ') || undefined;

    const openingHours = evaluateOsmOpeningHours(tags.opening_hours);
    const distanceMeters = calculateHaversineDistance(refCenter, [lat, lng]);

    const phone = tags.phone || tags['contact:phone'] || tags['mobile'] || undefined;
    const rawWebsite =
      tags.website || tags['contact:website'] || tags['brand:website'] || tags.url || undefined;
    const website =
      rawWebsite && /^https?:\/\//i.test(rawWebsite)
        ? rawWebsite
        : rawWebsite && /^[\w.-]+\.[a-z]{2,}/i.test(rawWebsite)
        ? `https://${rawWebsite}`
        : undefined;

    const labelParts = [
      categoryInfo.label,
      streetLine || suburb || city,
      openingHours?.isOpen === true ? openingHours.statusLabel : undefined,
    ].filter(Boolean);

    venues.push({
      id: `osm-${el.type}-${el.id}`,
      osmType: el.type,
      osmId: el.id,
      name: displayName,
      localName,
      label: address || labelParts.join(' · ') || `${lat.toFixed(4)}, ${lng.toFixed(4)}`,
      lat,
      lng,
      category: tags.amenity || tags.shop || tags.leisure || tags.tourism || 'place',
      categoryLabel: categoryInfo.label,
      categoryGroup: categoryInfo.group,
      city,
      country: tags['addr:country'],
      distanceMeters,
      address,
      street,
      housenumber,
      openingHours,
      phone,
      website,
      brand: tags.brand || tags['brand:en'],
      cuisine: tags.cuisine ? tags.cuisine.replace(/;/g, ', ').replace(/_/g, ' ') : undefined,
      wheelchair: tags.wheelchair,
      wifi: tags.internet_access,
      outdoorSeating: tags.outdoor_seating === 'yes',
      takeaway: tags.takeaway === 'yes' || tags.takeaway === 'only',
      driveThrough: tags.drive_through === 'yes',
      delivery: tags.delivery === 'yes',
      imageTag: tags.image,
      wikimediaCommons: tags.wikimedia_commons,
      wikidata: tags.wikidata,
      wikipedia: tags.wikipedia,
      tags,
    });
  }

  venues.sort((a, b) => (a.distanceMeters ?? 999999) - (b.distanceMeters ?? 999999));
  const finalPlaces = venues.slice(0, 35);
  overpassResultCache.set(cacheKey, { timestamp: Date.now(), places: finalPlaces });
  return finalPlaces;
}

/**
 * Lazily resolves free public photos for an OSM venue using Wikimedia Commons / Wikidata / `image` tags.
 * Completely serverless & zero API keys; safely ignores invalid or non-HTTPS URLs.
 */
export async function fetchVenuePhotosFromOSM(
  venue: VenuePlace,
  signal?: AbortSignal
): Promise<string[]> {
  const cached = photoCache.get(venue.id);
  if (cached) return cached;

  const urls: string[] = [];
  const pushUnique = (u: string | undefined) => {
    if (!u || !u.startsWith('https://')) return;
    if (!urls.includes(u) && urls.length < 4) {
      urls.push(u);
    }
  };

  // 1. Direct Wikimedia Commons File tag -> Special:FilePath thumbnail URL
  if (venue.wikimediaCommons) {
    const val = venue.wikimediaCommons.trim();
    if (/^File:/i.test(val)) {
      const fileName = encodeURIComponent(val.replace(/^File:/i, '').trim().replace(/\s+/g, '_'));
      pushUnique(`https://commons.wikimedia.org/wiki/Special:FilePath/${fileName}?width=800`);
    } else if (/^Category:/i.test(val)) {
      try {
        const api = `https://commons.wikimedia.org/w/api.php?action=query&list=categorymembers&cmtitle=${encodeURIComponent(
          val
        )}&cmtype=file&cmlimit=4&format=json&origin=*`;
        const res = await fetch(api, { signal });
        if (res.ok) {
          const d = await res.json();
          const members = d?.query?.categorymembers || [];
          for (const m of members) {
            if (m.title && /^File:/i.test(m.title)) {
              const fn = encodeURIComponent(
                m.title.replace(/^File:/i, '').trim().replace(/\s+/g, '_')
              );
              pushUnique(`https://commons.wikimedia.org/wiki/Special:FilePath/${fn}?width=800`);
            }
          }
        }
      } catch {
        // ignore Wikimedia API errors
      }
    }
  }

  // 2. Direct OSM `image` tag if it points to a Wikimedia Commons file or safe HTTPS image
  if (venue.imageTag) {
    const img = venue.imageTag.trim();
    if (/^File:/i.test(img)) {
      const fn = encodeURIComponent(img.replace(/^File:/i, '').trim().replace(/\s+/g, '_'));
      pushUnique(`https://commons.wikimedia.org/wiki/Special:FilePath/${fn}?width=800`);
    } else if (/^https:\/\/(upload\.wikimedia\.org|commons\.wikimedia\.org)\//i.test(img)) {
      pushUnique(img);
    }
  }

  // 3. Wikidata Q-ID P18 image claim lookup (if still empty and venue has wikidata)
  if (urls.length === 0 && venue.wikidata && /^Q\d+$/i.test(venue.wikidata.trim())) {
    try {
      const qid = venue.wikidata.trim().toUpperCase();
      const wdUrl = `https://www.wikidata.org/wiki/Special:EntityData/${qid}.json`;
      const res = await fetch(wdUrl, { signal });
      if (res.ok) {
        const data = await res.json();
        const claims = data?.entities?.[qid]?.claims;
        const p18 = claims?.P18?.[0]?.mainsnak?.datavalue?.value;
        if (typeof p18 === 'string' && p18.trim()) {
          const fn = encodeURIComponent(p18.trim().replace(/\s+/g, '_'));
          pushUnique(`https://commons.wikimedia.org/wiki/Special:FilePath/${fn}?width=800`);
        }
      }
    } catch {
      // ignore Wikidata lookup failure
    }
  }

  if (!signal?.aborted) {
    photoCache.set(venue.id, urls);
  }
  return urls;
}
