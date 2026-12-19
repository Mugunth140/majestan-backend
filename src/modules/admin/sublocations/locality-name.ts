// Locality names typed or pasted into the master list. Staff often paste them
// from a builder's address ('Sarjapur Road,', 'Whitefield, Bangalore'), which
// left stray commas, the city name and near-copies of existing localities in
// the list. The CRM applies the same rule before sending
// (crm-frontend/src/lib/locality-name.ts); keep the two in step.

/** Other names a city goes by, keyed by Majestan's own name in lower case. */
const CITY_ALIASES: Record<string, string[]> = {
  bangalore: ['bengaluru', 'bangaluru'],
  chennai: ['madras'],
  coimbatore: ['kovai'],
};

/** Words that make '<word> <city>' a place of its own, e.g. 'North Chennai'. */
const OWN_PLACE = new Set([
  'north',
  'south',
  'east',
  'west',
  'central',
  'new',
  'old',
  'greater',
  'outer',
]);

const EDGE_PUNCT = /^[\s,.;:|/\-–]+|[\s,.;:|/\-–]+$/g;

/**
 * The name to save: single spaces, no punctuation at either end and no
 * trailing city name ('Sarjapur Road,' and 'Whitefield, Bangalore' become
 * 'Sarjapur Road' and 'Whitefield'). Returns the trimmed input when nothing
 * would be left.
 */
export function cleanLocalityName(
  name: string,
  cityName?: string | null,
): string {
  const trimmed = name.replace(/\s+/g, ' ').trim();
  let out = trimmed.replace(EDGE_PUNCT, '');
  const city = (cityName ?? '').trim().toLowerCase();
  const cityNames = city ? [city, ...(CITY_ALIASES[city] ?? [])] : [];
  for (;;) {
    const lower = out.toLowerCase();
    const hit = cityNames.find(
      (c) =>
        lower.endsWith(c) &&
        /[\s,.;:|/\-–]/.test(lower.charAt(lower.length - c.length - 1)),
    );
    if (!hit) break;
    const rest = out.slice(0, out.length - hit.length).replace(EDGE_PUNCT, '');
    if (!rest || OWN_PLACE.has(rest.toLowerCase())) break;
    out = rest;
  }
  return out || trimmed;
}

/** Letters and digits only: 'J. P. Nagar' and 'JP Nagar' share a key. */
export function localityKey(name: string, cityName?: string | null): string {
  return cleanLocalityName(name, cityName)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 3;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = cur;
  }
  return prev[b.length];
}

/**
 * Localities of the same city that look like the same place as `name`: the
 * same letters once spaces and punctuation go ('JP Nagar'), or one or two
 * letters apart ('Battarahall', 'Kanathur').
 */
export function similarLocalities(
  name: string,
  cityName: string | null | undefined,
  existing: string[],
): string[] {
  const key = localityKey(name, cityName);
  if (key.length < 3) return [];
  const allowed = key.length >= 9 ? 2 : 1;
  return [...new Set(existing)].filter((other) => {
    const otherKey = localityKey(other, cityName);
    return (
      otherKey === key ||
      (otherKey.length >= 3 && editDistance(key, otherKey) <= allowed)
    );
  });
}
