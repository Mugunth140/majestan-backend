import { BadRequestException } from '@nestjs/common';
import { exposeSeoFields } from './seo-fields';
import { resaleConditionSql } from '../properties/resale-filters';

export const PROPERTY_TYPES = [
  'apartment',
  'villa',
  'individual_portion',
  'portion',
  'plot',
  'farmland',
  'farm_house',
  'commercial',
  'industrial',
  'coworking',
];
export const TYPE_SLUGS: Record<string, string> = {
  apartment: 'apartments',
  villa: 'villas',
  individual_portion: 'independent-houses',
  portion: 'individual-portions',
  plot: 'plots',
  farmland: 'farmlands',
  farm_house: 'farm-houses',
  commercial: 'commercial-spaces',
  industrial: 'industrial-spaces',
  coworking: 'coworking',
};
export const TYPE_LABELS: Record<string, string> = {
  apartment: 'Apartments',
  villa: 'Villas',
  individual_portion: 'Independent Houses',
  portion: 'Individual Portions',
  plot: 'Plots',
  farmland: 'Farmlands',
  farm_house: 'Farm Houses',
  commercial: 'Commercial Spaces',
  industrial: 'Industrial Spaces',
  coworking: 'Co-Working Spaces',
};
export const SITE = 'https://www.majestanrealty.com';
export function pathValue(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length > 512 ||
    !/^\/(?:[a-z0-9%._~!$&'()+,;=@/-]*)$/.test(value) ||
    value.startsWith('//') ||
    /%(?:2f|5c|00|2e)/i.test(value)
  ) {
    throw new BadRequestException(
      'Use an absolute lowercase site path, for example /apartments-for-sale-in-coimbatore',
    );
  }
  const path = value.replace(/\/+$/, '') || '/';
  if (
    path.includes('//') ||
    path.split('/').some((s) => s === '.' || s === '..') ||
    /^\/(admin|api|_next|seo-route|seo-section)(\/|$)/.test(path)
  )
    throw new BadRequestException('Reserved or invalid path');
  return path;
}
/** Project and property URLs are one lowercase segment of letters, digits and hyphens. */
export function isInventorySlugPath(path: string): boolean {
  return /^\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(path);
}
export function slug(value: string) {
  return value
    .toLowerCase()
    .trim()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}
/**
 * A locality as it reads in a listing URL and title: Master Registry names sometimes carry the city
 * or a trailing comma ("Medavakkam, Chennai", "Electronic City,"), which would repeat the city in
 * the URL and split one area into two pages.
 */
export function localityLabel(name: string, city: string) {
  const cleaned = name.trim().replace(/[,\s]+$/, '');
  const withoutCity = cleaned.replace(
    new RegExp(`\\s*,\\s*${city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'),
    '',
  );
  return withoutCity.trim() || cleaned;
}
/**
 * A place name for titles and headings. Some registry rows are stored all in
 * lowercase ("peelamedu"); those get each word capitalised. Names typed with
 * any capitals ("RS Puram", "R.S. Puram") are kept as written.
 */
/**
 * A place name as headings show it: every word starts upper case ("Saibaba
 * colony" → "Saibaba Colony"). A shouted name ("RACE COURSE", "GOBALAPURAM")
 * is title-cased; a short one-word acronym ("SIDCO", "OMR") is kept.
 */
export function displayName(name: string) {
  if (!name) return name;
  const shouted = name === name.toUpperCase() && /[A-Z]{6}|[A-Z]\s+[A-Z]/.test(name);
  return (shouted ? name.toLowerCase() : name).replace(
    /(^|[\s\-(./])([a-z])/g,
    (_, before, letter) => before + letter.toUpperCase(),
  );
}
export function json<T>(value: unknown, fallback: T): T {
  if (value == null) return fallback;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return fallback;
    }
  }
  return value as T;
}
// Rent listings are fully automatic: a stored config only keeps the public
// URL. Hand-written text stays in the table but is never served.
export function urlOnlyConfig(config: any) {
  if (!config) return config;
  const autoRedirect = config.settings?.auto_redirect;
  return {
    id: config.id,
    config_key: config.config_key,
    scope: config.scope,
    property_id: config.property_id,
    project_id: config.project_id,
    public_path: config.public_path,
    revision: config.revision,
    robots_index: config.robots_index,
    robots_follow: config.robots_follow,
    highlights: [],
    faqs: [],
    schema_overrides: {},
    image_alt_overrides: {},
    section_seo: {},
    settings: autoRedirect === undefined ? {} : { auto_redirect: autoRedirect },
  };
}
// SQL: listings whose stored SEO is ignored (see urlOnlyConfig).
export const AUTO_ONLY_PROPERTY = "p.listing_type='Rent'";
export function hydrate(row: any) {
  if (!row) return null;
  for (const key of [
    'settings',
    'highlights',
    'faqs',
    'schema_overrides',
    'image_alt_overrides',
    'section_seo',
  ])
    row[key] = json(row[key], key === 'faqs' || key === 'highlights' ? [] : {});
  return exposeSeoFields(row);
}
export function renderTemplate(
  input: string | null,
  variables: Record<string, string | number>,
) {
  return (input || '')
    .replace(/\{([A-Za-z_]+)\}/g, (_, key) => String(variables[key] ?? ''))
    .replace(/\s+/g, ' ')
    .replace(/^\s+|\s+$/g, '');
}
/** Longest title Google shows in full, about 600 px. */
export const TEMPLATE_TITLE_MAX = 65;
/**
 * A title template filled in, shortened while it runs over the limit: the
 * brand goes first, then "for Sale", then the city, then the starting price.
 * Each step is a no-op when the template lacks that part.
 */
export function renderTitleTemplate(
  input: string | null,
  variables: Record<string, string | number>,
  max = TEMPLATE_TITLE_MAX,
) {
  const steps: ((t: string) => string)[] = [
    (t) => t.replace(/\s*\|\s*Majestan Realty\s*$/i, ''),
    (t) => t.replace(/\s+for\s+(Sale|Rent|Resale)(?=\s+from\s+\{)/i, ''),
    (t) => t.replace(/,\s*\{City\}/, ''),
    (t) => t.replace(/\s+from\s+\{(Min_Price|Price)\}/i, ''),
  ];
  let template = input || '';
  // No price: drop "from {Min_Price}" rather than leave "from |".
  if (!String(variables.Min_Price ?? '').trim())
    template = template.replace(/\s+from\s+\{Min_Price\}/i, '');
  // No locality: Sub_Locality is the city, so "in Bangalore, Bangalore".
  if (String(variables.Sub_Locality ?? '') === String(variables.City ?? ''))
    template = template.replace(/(\{Sub_Locality\}),\s*\{City\}/, '$1');
  let title = renderTemplate(template, variables);
  for (const step of steps) {
    if (title.length <= max) break;
    template = step(template);
    title = renderTemplate(template, variables);
  }
  return title;
}
export function intentWhere(intent: string) {
  if (intent === 'resale')
    return `p.listing_type='Sell' AND ${resaleConditionSql('p.property_condition', 'p.transaction_type')}`;
  return intent === 'rent' ? "p.listing_type='Rent'" : "p.listing_type='Sell'";
}
export function xml(value: unknown) {
  return String(value ?? '').replace(
    /[<>&"']/g,
    (c) =>
      ({
        '<': '&lt;',
        '>': '&gt;',
        '&': '&amp;',
        '"': '&quot;',
        "'": '&apos;',
      })[c]!,
  );
}

export const SINGULAR_TYPES: Record<string, string> = {
  apartment: 'Apartment',
  villa: 'Villa',
  individual_portion: 'Independent House',
  portion: 'Individual Portion',
  plot: 'Plot',
  farmland: 'Farmland',
  farm_house: 'Farm House',
  commercial: 'Commercial Space',
  industrial: 'Industrial Space',
  coworking: 'Co-Working Space',
};
export function priceLabel(value: unknown) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 'Price on request';
  const trim = (v: number) => Number(v.toFixed(2)).toLocaleString('en-IN');
  return n >= 10000000
    ? `₹${trim(n / 10000000)} Cr`
    : n >= 100000
      ? `₹${trim(n / 100000)} Lakh`
      : `₹${n.toLocaleString('en-IN')}`;
}

/** Point every redirect at the end of its chain (loop-safe). */
export function collapseRedirects<
  T extends { source: string; destination: string },
>(rows: T[]): T[] {
  const next = new Map(rows.map((r) => [r.source, r.destination]));
  return rows.map((row) => {
    let destination = row.destination;
    const seen = new Set([row.source]);
    while (next.has(destination) && !seen.has(destination)) {
      seen.add(destination);
      destination = next.get(destination)!;
    }
    return destination === row.destination ? row : { ...row, destination };
  });
}
