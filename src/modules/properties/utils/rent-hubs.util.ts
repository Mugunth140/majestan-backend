import { normalizeSeoSlug } from './property-slug.util';

/**
 * Rent hub pages beyond type + locality (Phase 2 programmatic SEO):
 *
 *   road hubs  {type}-for-rent-in-{road}-{city}       commercial-spaces-for-rent-in-avinashi-road-coimbatore
 *   use hubs   {use}-for-rent-in-[{place}-]{city}     office-spaces-for-rent-in-sathy-road-coimbatore
 *
 * CRM listings carry a road "zone" (Avinashi Road, Sathy Road…) that people
 * search by, and a free-text "property use" for commercial space.
 */

/** Misspelt or long CRM road names → the name people search. */
export const ROAD_ALIASES: Record<string, string> = {
  'metupalayam road': 'mettupalayam road',
  'palldam kochin road': 'palladam road',
  'l&t bye pass salemkochin highway': 'l and t bypass road',
  'l&t byepass road': 'l and t bypass road',
};
const ROAD_WORD = /\b(road|highway|bypass|salai)\b/;

/** Lower-case road name people search, or '' when the value is not a road. */
export function canonicalRoadName(raw: string | null | undefined): string {
  const name = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
  if (!name) return '';
  const canonical = ROAD_ALIASES[name] ?? name;
  // Only real road names: stray CRM values ("ante") never make a page.
  return ROAD_WORD.test(canonical) ? canonical : '';
}

export function roadSlugOf(raw: string | null | undefined): string {
  const name = canonicalRoadName(raw);
  return name ? normalizeSeoSlug(name) : '';
}

/** A URL location part that names a road ("avinashi-road"), else null. */
export function roadFromSlug(
  value: string,
): { slug: string; label: string } | null {
  const slug = normalizeSeoSlug(value);
  if (!slug || slug !== value || !ROAD_WORD.test(slug.replace(/-/g, ' ')))
    return null;
  return {
    slug,
    label: slug
      .split('-')
      .map((w) => (w === 'and' ? '&' : w.charAt(0).toUpperCase() + w.slice(1)))
      .join(' ')
      .replace(/^L & T /, 'L&T '),
  };
}

/** Stored (lower-case, single-spaced) road names that belong to a road slug. */
export function roadVariants(slug: string): string[] {
  const names = new Set<string>([slug.replace(/-/g, ' ')]);
  for (const [raw, canonical] of Object.entries(ROAD_ALIASES))
    if (normalizeSeoSlug(canonical) === slug) names.add(raw);
  return [...names];
}

/**
 * SQL for a road column compared with roadVariants() values. Plain REPLACE
 * (not REGEXP_REPLACE with [[:space:]]): TypeORM reads ":space" as a parameter.
 */
export const roadSql = (column: string) =>
  `LOWER(TRIM(REPLACE(REPLACE(COALESCE(${column},''),'  ',' '),'  ',' ')))`;

export type RentUseHub = {
  use: 'office' | 'shop' | 'showroom' | 'warehouse';
  /** URL type word, plural: office-spaces-for-rent-in-… */
  slug: string;
  label: string;
  singular: string;
  types: string[];
  /** MySQL REGEXP over LOWER(property_use). */
  pattern: string;
};
export const RENT_USE_HUBS: RentUseHub[] = [
  {
    use: 'office',
    slug: 'office-spaces',
    label: 'Office Spaces',
    singular: 'Office Space',
    types: ['commercial'],
    pattern: 'office',
  },
  {
    use: 'shop',
    slug: 'shops',
    label: 'Shops',
    singular: 'Shop',
    types: ['commercial'],
    pattern: '(^|[^a-z])shops?([^a-z]|$)',
  },
  {
    use: 'showroom',
    slug: 'showrooms',
    label: 'Showrooms',
    singular: 'Showroom',
    types: ['commercial'],
    pattern: 'show ?rooms?',
  },
  {
    use: 'warehouse',
    slug: 'warehouses',
    label: 'Warehouses',
    singular: 'Warehouse',
    types: ['commercial', 'industrial'],
    pattern: 'ware ?houses?|godown|storage|logistic',
  },
];
export const rentUseHub = (key: string | null | undefined) =>
  RENT_USE_HUBS.find((h) => h.use === key || h.slug === key) ?? null;

/** Live listings a road or use hub needs before it is indexed. */
export const MIN_HUB_LISTINGS = 3;

/**
 * Live rent listings per road hub and use hub path. One row per listing, with
 * the slugs the SEO engine routes by. Road hubs exist per type and for all
 * types; use hubs city-wide, per road and per locality.
 */
export function rentHubCounts(
  rows: {
    city: string;
    typeSlug?: string | null;
    propertyType: string;
    roadName: string | null;
    propertyUse: string | null;
    localities: string[];
  }[],
): { path: string; total: number }[] {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const { city } = row;
    if (!city) continue;
    const road = roadSlugOf(row.roadName);
    const paths = new Set<string>();
    if (road) {
      paths.add(`/properties-for-rent-in-${road}-${city}`);
      if (row.typeSlug)
        paths.add(`/${row.typeSlug}-for-rent-in-${road}-${city}`);
    }
    const use = String(row.propertyUse ?? '').toLowerCase();
    for (const hub of RENT_USE_HUBS) {
      if (!hub.types.includes(row.propertyType)) continue;
      if (!new RegExp(hub.pattern).test(use)) continue;
      paths.add(`/${hub.slug}-for-rent-in-${city}`);
      if (road) paths.add(`/${hub.slug}-for-rent-in-${road}-${city}`);
      for (const locality of row.localities)
        if (locality && locality !== city)
          paths.add(`/${hub.slug}-for-rent-in-${locality}-${city}`);
    }
    for (const path of paths) counts.set(path, (counts.get(path) ?? 0) + 1);
  }
  return [...counts].map(([path, total]) => ({ path, total }));
}
