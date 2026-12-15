import { getPropertyTypeCode, normalizeSeoSlug } from './property-slug.util';

/**
 * Rent listing URL, modelled on Majestan's own listing pages
 * ([N-bhk-]{type}-for-rent-in-[locality-]{city}) and 99acres detail URLs:
 *
 *   [{N}-bhk-]{type}-for-rent-in-[{building}-]{locality}-[{road}-]{city}-[{area}-sq-ft-]{code}
 *
 * Never carries the owner's name, the free-text title or the price.
 */
export type RentSlugInput = {
  id: number;
  /** Current internal slug; its trailing id code (-ap2417) is kept. */
  slug?: string | null;
  propertyType: string;
  bedrooms?: number | string | null;
  /** Area in sq.ft; ignored when areaUnit is not square feet. */
  areaSqft?: number | string | null;
  areaUnit?: string | null;
  /** CRM "Property Use" (office, shop, showrooms, warehouse, manufacturing…). */
  propertyUse?: string | null;
  projectName?: string | null;
  ownerName?: string | null;
  locality?: string | null;
  roadName?: string | null;
  city?: string | null;
};

export const RENT_SLUG_MAX_LENGTH = 100;

const BHK_TYPES = new Set([
  'apartment',
  'villa',
  'individual_portion',
  'portion',
  'farm_house',
]);
// Building names are searched for flats and villa communities. Commercial
// "project names" are usually the owner's name, so they count only when they
// name a building; house and land names are never used.
const BUILDING_TYPES = new Set(['apartment', 'villa']);
const COMMERCIAL_BUILDING =
  /\b(complex|square|tower|towers|plaza|mall|arcade|centre|center|chambers|building|business park|tech park|it park|estate)\b/i;

const TYPE_WORDS: Record<string, string> = {
  apartment: 'apartment',
  villa: 'villa',
  individual_portion: 'independent-house',
  portion: 'individual-portion',
  farm_house: 'farm-house',
  coworking: 'coworking-space',
  pg_service_apartment: 'pg-service-apartment',
  plot: 'plot',
  farmland: 'farmland',
  investment_property: 'investment-property',
};

/** Misspelt or long CRM road names → the name people search. */
const ROAD_ALIASES: Record<string, string> = {
  'metupalayam road': 'mettupalayam road',
  'palldam kochin road': 'palladam road',
  'l&t bye pass salemkochin highway': 'l and t bypass road',
  'l&t byepass road': 'l and t bypass road',
};

function typeWord(propertyType: string, propertyUse?: string | null): string {
  const use = String(propertyUse ?? '')
    .trim()
    .toLowerCase();
  if (propertyType === 'commercial') {
    if (use === 'office') return 'office-space';
    if (use === 'shop') return 'shop';
    if (use.startsWith('showroom')) return 'showroom';
    if (use === 'warehouse') return 'warehouse';
    return 'commercial-space';
  }
  if (propertyType === 'industrial') {
    if (use.includes('warehouse') || use.includes('storage'))
      return 'warehouse';
    if (use.includes('manufactur')) return 'manufacturing-unit';
    return 'industrial-shed';
  }
  return TYPE_WORDS[propertyType] ?? normalizeSeoSlug(propertyType);
}

function roadSlug(
  roadName: string | null | undefined,
  localitySlug: string,
): string {
  const raw = String(roadName ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
  if (!raw) return '';
  const name = ROAD_ALIASES[raw] ?? raw;
  // Only real road names: stray CRM values ("ante") never reach the URL.
  if (!/\b(road|highway|bypass|salai|main road)\b/.test(name)) return '';
  const slug = normalizeSeoSlug(name);
  // "Avinashi Road" locality + "avinashi road" road → say it once.
  const firstWord = slug.split('-')[0];
  if (localitySlug.split('-').includes(firstWord)) return '';
  return slug;
}

function nameTokens(value: string | null | undefined): string[] {
  return normalizeSeoSlug(String(value ?? ''))
    .split('-')
    .filter((t) => t.length >= 4);
}

function buildingSlug(input: RentSlugInput): string {
  const isBuilding =
    BUILDING_TYPES.has(input.propertyType) ||
    (['commercial', 'coworking'].includes(input.propertyType) &&
      COMMERCIAL_BUILDING.test(String(input.projectName ?? '')));
  if (!isBuilding) return '';
  const building = normalizeSeoSlug(String(input.projectName ?? ''));
  if (!building) return '';
  const owner = new Set(nameTokens(input.ownerName));
  // A "building" that is really the owner's name is a privacy leak, not a keyword.
  if (building.split('-').some((t) => owner.has(t))) return '';
  return building;
}

function areaSlug(input: RentSlugInput): string {
  const unit = String(input.areaUnit ?? '')
    .trim()
    .toLowerCase();
  if (unit && !/^sq\.?\s*ft$|^sqft$|^square\s*feet$/.test(unit)) return '';
  const n = Math.round(Number(input.areaSqft));
  return Number.isFinite(n) && n > 0 ? `${n}-sq-ft` : '';
}

function idCode(input: RentSlugInput): string {
  const kept = String(input.slug ?? '').match(/-([a-z]{1,6}\d+)$/i)?.[1];
  if (kept) return kept.toLowerCase();
  return `${getPropertyTypeCode(input.propertyType)}${String(input.id).padStart(3, '0')}`;
}

export function buildRentSlug(input: RentSlugInput): string {
  const bedrooms = Math.round(Number(input.bedrooms));
  const bhk =
    BHK_TYPES.has(input.propertyType) &&
    Number.isFinite(bedrooms) &&
    bedrooms > 0
      ? `${bedrooms}-bhk-`
      : '';
  const locality = normalizeSeoSlug(String(input.locality ?? ''));
  const city = normalizeSeoSlug(String(input.city ?? ''));
  const parts = {
    head: `${bhk}${typeWord(input.propertyType, input.propertyUse)}-for-rent-in`,
    building: buildingSlug(input),
    locality: locality === city ? '' : locality,
    road: roadSlug(input.roadName, locality),
    city,
    area: areaSlug(input),
    code: idCode(input),
  };
  const join = () =>
    [
      parts.head,
      parts.building,
      parts.locality,
      parts.road,
      parts.city,
      parts.area,
      parts.code,
    ]
      .filter(Boolean)
      .join('-');
  // Shorten in order of least search value: road, then building, then area.
  for (const drop of ['road', 'building', 'area'] as const) {
    if (join().length <= RENT_SLUG_MAX_LENGTH) break;
    parts[drop] = '';
  }
  return join();
}

const TITLE_TYPE: Record<string, string> = {
  'office-space': 'Office Space',
  shop: 'Shop',
  showroom: 'Showroom',
  warehouse: 'Warehouse',
  'commercial-space': 'Commercial Space',
  'manufacturing-unit': 'Manufacturing Unit',
  'industrial-shed': 'Industrial Shed',
  apartment: 'Apartment',
  villa: 'Villa',
  'independent-house': 'Independent House',
  'individual-portion': 'Individual Portion',
  'farm-house': 'Farm House',
  'coworking-space': 'Coworking Space',
  'pg-service-apartment': 'PG / Service Apartment',
};

/**
 * Public name of a rent listing for titles, headings and alt text. Listing
 * titles are often the owner's name ("VIGNESH"), so only a real building name
 * is used; otherwise the listing is named by what it is:
 * "15,000 Sq.Ft Warehouse", "2 BHK Independent House (1,200 Sq.Ft)".
 */
export function rentDisplayName(
  input: RentSlugInput & { title?: string | null },
): string {
  const owner = new Set(nameTokens(input.ownerName));
  const clean = (v: string | null | undefined) => {
    const name = String(v ?? '').trim();
    return name && !nameTokens(name).some((t) => owner.has(t)) ? name : '';
  };
  if (buildingSlug(input)) return String(input.projectName).trim();
  if (['apartment', 'villa'].includes(input.propertyType)) {
    const title = clean(input.title);
    if (title) return title;
  }
  const word = typeWord(input.propertyType, input.propertyUse);
  const type =
    TITLE_TYPE[word] ??
    word.replace(/-/g, ' ').replace(/\b[a-z]/g, (c) => c.toUpperCase());
  const area = Math.round(Number(input.areaSqft));
  const sqft =
    areaSlug(input) && area > 0 ? `${area.toLocaleString('en-IN')} Sq.Ft` : '';
  const bedrooms = Math.round(Number(input.bedrooms));
  if (BHK_TYPES.has(input.propertyType) && bedrooms > 0)
    return `${bedrooms} BHK ${type}${sqft ? ` (${sqft})` : ''}`;
  return sqft ? `${sqft} ${type}` : type;
}
