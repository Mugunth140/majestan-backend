import { areaMatches, areaPlace } from './area-place';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, SelectQueryBuilder } from 'typeorm';
import { Property, PropertyType, PropertyStatus } from '../../database/entities/property.entity';
import { findSizeStep, normalisedAreaSql, resaleConditionSql, sizeStepSql } from './resale-filters';
import { PropertySearchQueryDto, PropertySortOption } from './dto/property-search.dto';

/**
 * Normalizes any property type string (API value, URL slug, legacy value)
 * to the canonical DB enum value stored in the `properties.property_type` column.
 * DB stores: 'apartment','villa','plot','commercial','industrial','individual_portion','farmland','coworking','other'
 */
function normalizePropertyType(value: string): string {
  const map: Record<string, string> = {
    // API / common enum aliases → DB enum values
    'commercial-space':  'commercial',
    'commercialspace':   'commercial',
    'industrial-space':  'industrial',
    'industrialspace':   'industrial',
    'independent-house': 'individual_portion',
    'independenthouse':  'individual_portion',
    'independent_house': 'individual_portion',
    'individual-house':  'individual_portion',
    'individual-portion':'individual_portion',
    // Pass-through values that already match DB enum
    'apartment':         'apartment',
    'villa':             'villa',
    'plot':              'plot',
    'commercial':        'commercial',
    'industrial':        'industrial',
    'individual_portion':'individual_portion',
    'portion':           'portion',
    'farm_house': 'farm_house',
    'farm-house': 'farm_house',
    'farmhouse': 'farm_house',
    'investment_property': 'investment_property',
    'pg_service_apartment': 'pg_service_apartment',
    'pg-service-apartment': 'pg_service_apartment',
    'investment-property': 'investment_property',
    'farmland':          'farmland',
    'coworking':         'coworking',
    'other':             'other',
  };
  return map[value.toLowerCase()] ?? value;
}

/**
 * Wash a place name so slugs, casing, hyphens and extra spaces all match
 * the same stored value ("RS-Puram" == "rs puram" == "RS Puram").
 */
function normPlace(value: string): string {
  return value.toLowerCase().replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
}

/** DB-side expression matching normPlace(): lowercase, hyphens→spaces, trim. */
const PLACE_EXPR = (col: string) =>
  `LOWER(REPLACE(REPLACE(TRIM(${col}), '-', ' '), '  ', ' '))`;

/** Public-listing visibility gate: a property must be live AND approved. */
const APPROVAL_GATE = 'Approved';

/** Finite number or undefined (for Meilisearch numeric filters). */
function numOrUndef(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : parseFloat(String(value ?? ''));
  return Number.isFinite(n) ? n : undefined;
}

/** Map listing sort options to Meilisearch sort clauses. */
function meiliSort(sort: PropertySortOption | undefined): string[] | undefined {
  switch (sort) {
    case PropertySortOption.PriceLowToHigh:
      return ['priceNumeric:asc'];
    case PropertySortOption.PriceHighToLow:
      return ['priceNumeric:desc'];
    case PropertySortOption.AreaLowToHigh:
      return ['areaNumeric:asc'];
    case PropertySortOption.AreaHighToLow:
      return ['areaNumeric:desc'];
    default:
      return undefined;
  }
}

type SearchResult = {
  items: Property[];
  total: number;
  page: number;
  limit: number;
};

// Best-known built-up area across the details columns (stored as strings).
export const AREA_EXPR = `COALESCE(CAST(NULLIF(TRIM(details.superBuiltUpArea), '') AS DECIMAL(12,2)), CAST(NULLIF(TRIM(details.areaSqft), '') AS DECIMAL(12,2)), CAST(NULLIF(TRIM(details.carpetArea), '') AS DECIMAL(12,2)))`;

function toStrList(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  const arr = Array.isArray(v) ? v : [v];
  return arr.map((x) => String(x).trim()).filter(Boolean);
}

function normFacing(v: string): string {
  return v.trim().toLowerCase().replace(/-/g, ' ').replace(/\s+/g, ' ');
}

import { AdminPropertiesService } from '../admin/properties/admin-properties.service';
import { parsePropertySlugSuffix, slugDescribesProperty } from './utils/property-slug.util';
import { CreatePropertyDto } from '../admin/properties/dto/create-property.dto';
import { DataSource } from 'typeorm';
import { StorageService } from '../storage/storage.service';
import { mapFloorPlanFiles } from './floor-plan-files';
import { SearchService } from '../search/search.service';
import { rentUseHub, roadSql, roadVariants } from './utils/rent-hubs.util';
import { applyPublicSlugs } from './utils/public-slug.util';

@Injectable()
export class PropertiesService {
  constructor(
    @InjectRepository(Property)
    private readonly propertyRepository: Repository<Property>,
    private readonly adminPropertiesService: AdminPropertiesService,
    private readonly dataSource: DataSource,
    private readonly storageService: StorageService,
    private readonly searchService: SearchService,
  ) {}

  async getFormData() {
    const amenities = await this.dataSource.query('SELECT id, name, category, icon_key AS iconKey FROM amenities WHERE is_active = 1');
    // Degrades to [] when the furnishing_items migration hasn't run yet.
    let furnishings: unknown[] = [];
    try {
      furnishings = await this.dataSource.query('SELECT id, name, icon FROM furnishing_items WHERE is_active = 1 ORDER BY name ASC');
    } catch {
      furnishings = [];
    }
    const cities = await this.dataSource.query(
      'SELECT id, city_name, state_name, country_name FROM cities WHERE is_active = 1 ORDER BY city_name ASC',
    );
    const sublocations = await this.dataSource.query(
      `SELECT s.id, s.city_id, s.locality_name, s.postal_code
       FROM sublocations s
       INNER JOIN cities c ON c.id = s.city_id
       WHERE s.is_active = 1 AND c.is_active = 1
       ORDER BY c.city_name ASC, s.locality_name ASC`,
    );
    return {
      amenities,
      furnishings,
      utilities: await this.getUtilitiesList(),
      cities,
      sublocations,
    };
  }

  async getUtilitiesList() {
    try {
      return await this.dataSource.query(
        'SELECT id, name, icon FROM `utilities` WHERE is_active = 1 ORDER BY name ASC',
      );
    } catch {
      return [];
    }
  }

  async submit(propertyType: string, payload: CreatePropertyDto) {
    // Force status to UNAVAILABLE so it goes to admin review
    payload.status = PropertyStatus.UNAVAILABLE;
    return this.adminPropertiesService.create(propertyType, payload);
  }

  /** Resale PSEO size step; a step that does not exist for the type is ignored. */
  private applySizeStepFilter(qb: SelectQueryBuilder<Property>, query: PropertySearchQueryDto): void {
    if (!query.propertyType || !query.sizeStep) return;
    const type = normalizePropertyType(String(query.propertyType));
    const step = findSizeStep(type, query.sizeStep);
    if (!step) return;
    const areaExpr = normalisedAreaSql(type === 'farmland' || type === 'plot' ? 'land' : 'built', {
      plotArea: 'details.plotArea',
      areaSqft: 'details.areaSqft',
      superBuiltUp: 'details.superBuiltUpArea',
      carpet: 'details.carpetArea',
      areaUnit: 'details.areaUnit',
      plotSizeCents: 'details.plotSizeCents',
    });
    const { sql, params } = sizeStepSql(step, areaExpr, 'details.bedrooms');
    if (!sql) return;
    // Convert `?` placeholders to unique named parameters.
    const named: Record<string, number> = {};
    let i = 0;
    const namedSql = sql.replace(/\?/g, () => {
      const key = `fSizeStep${i}`;
      named[key] = params[i++];
      return `:${key}`;
    });
    qb.andWhere(namedSql, named);
  }

  /**
   * Applies the listing-UI filters (price/area ranges, bedrooms, facing,
   * furnishing, age) to any property query builder that already joins
   * `propertyDetails` as `details`. Shared by the DB and Meilisearch paths
   * so both honor the same filters.
   */
  private applyListingFilters(qb: SelectQueryBuilder<Property>, query: PropertySearchQueryDto): void {
    // CRM condition is authoritative; older imports may only carry transactionType.
    // "New" also covers listings that are still under construction.
    if (query.listingType !== 'Rent' && query.propertyCondition) {
      if (query.propertyCondition === 'New') {
        qb.andWhere(
          "LOWER(TRIM(REPLACE(COALESCE(NULLIF(TRIM(p.propertyCondition), ''), p.transactionType, ''), '_', ' '))) IN (:...conditions)",
          { conditions: ['new', 'under construction', 'new launch'] },
        );
      } else {
        qb.andWhere(resaleConditionSql('p.propertyCondition', 'p.transactionType'));
      }
    }

    // Possession status is free text across CRM, admin and owner posts
    // ("Ready To Move", "Ready to move", "Immediate", "Future Date", ...).
    if (query.listingType !== 'Rent' && query.possession) {
      qb.andWhere(
        "LOWER(TRIM(REPLACE(COALESCE(details.possessionStatus, ''), '_', ' '))) IN (:...fPossession)",
        {
          fPossession: query.possession === 'ready_to_move'
            ? ['ready to move', 'immediate']
            : ['under construction', 'future date', 'new launch'],
        },
      );
    }

    const minP = parseFloat(String(query.minPrice ?? ''));
    if (Number.isFinite(minP)) {
      qb.andWhere('CAST(p.price AS DECIMAL(12,2)) >= :fMinPrice', { fMinPrice: minP });
    }
    const maxP = parseFloat(String(query.maxPrice ?? ''));
    if (Number.isFinite(maxP)) {
      qb.andWhere('CAST(p.price AS DECIMAL(12,2)) <= :fMaxPrice', { fMaxPrice: maxP });
    }
    this.applySizeStepFilter(qb, query);
    const minA = parseFloat(String(query.minArea ?? ''));
    if (Number.isFinite(minA)) {
      qb.andWhere(`${AREA_EXPR} >= :fMinArea`, { fMinArea: minA });
    }
    const maxA = parseFloat(String(query.maxArea ?? ''));
    if (Number.isFinite(maxA)) {
      qb.andWhere(`${AREA_EXPR} <= :fMaxArea`, { fMaxArea: maxA });
    }
    if (query.bedrooms !== undefined && query.bedrooms !== null && String(query.bedrooms).trim() !== '') {
      const b = String(query.bedrooms).trim();
      if (b.endsWith('+')) {
        const n = parseInt(b, 10);
        if (Number.isFinite(n)) qb.andWhere('details.bedrooms >= :fBedrooms', { fBedrooms: n });
      } else {
        const n = parseInt(b, 10);
        if (Number.isFinite(n)) qb.andWhere('details.bedrooms = :fBedrooms', { fBedrooms: n });
      }
    }
    const hub = rentUseHub(query.use);
    if (hub) {
      qb.andWhere(
        "p.propertyType IN (:...useTypes) AND LOWER(COALESCE(details.propertyUse, '')) REGEXP :usePattern",
        { useTypes: hub.types, usePattern: hub.pattern },
      );
    }
    const facings = toStrList(query.facing).map(normFacing).filter(Boolean);
    if (facings.length > 0) {
      qb.andWhere(`LOWER(REPLACE(TRIM(details.propertyFacing), '-', ' ')) IN (:...fFacings)`, { fFacings: facings });
    }
    const furnishings = toStrList(query.furnishing).map((s) => s.toLowerCase());
    if (furnishings.length > 0) {
      const parts: string[] = [];
      if (furnishings.includes('furnished')) parts.push('details.furnished = TRUE');
      if (furnishings.includes('unfurnished')) parts.push('details.furnished = FALSE');
      if (furnishings.includes('semi')) parts.push(`LOWER(details.furnishingStatus) LIKE '%semi%'`);
      const uniq = [...new Set(parts)];
      if (uniq.length > 0) qb.andWhere(`(${uniq.join(' OR ')})`);
    }
    const ages = [...toStrList((query as any).propertyAge), ...toStrList((query as any).age)].map((s) => s.toLowerCase());
    if (ages.length > 0) {
      const parts: string[] = [];
      let i = 0;
      for (const a of ages) {
        if (a === 'new') {
          parts.push(`LOWER(details.propertyAge) LIKE '%new%'`);
        } else if (a === '1-5') {
          parts.push(`CAST(details.propertyAge AS UNSIGNED) BETWEEN 1 AND 5`);
        } else if (a === '5-10') {
          parts.push(`CAST(details.propertyAge AS UNSIGNED) BETWEEN 5 AND 10`);
        } else if (a === '10+') {
          parts.push(`CAST(details.propertyAge AS UNSIGNED) >= 10`);
        } else {
          parts.push(`LOWER(details.propertyAge) LIKE :fAge${i}`);
          qb.setParameter(`fAge${i}`, `%${a}%`);
        }
        i++;
      }
      if (parts.length > 0) qb.andWhere(`(${parts.join(' OR ')})`);
    }
  }

  /**
   * Applies the place filters (`location` and `city`) with washed comparison
   * so URL slugs and display names match the same stored values. Requires the
   * builder to already join `propertyLocations` as `locations` and its
   * sublocation relation as `subloc` (both search paths do).
   * Shared by the DB and Meilisearch paths.
   */
  private applyPlaceFilters(qb: SelectQueryBuilder<Property>, query: PropertySearchQueryDto): void {
    // A road hub matches listings on the road, and in a locality of the same name.
    const roads = query.road ? roadVariants(query.road) : [];
    const onRoad = `${roadSql('p.roadName')} IN (:...placeRoads)`;
    if (query.location) {
      const inPlace = `${PLACE_EXPR('p.city')} = :placeLocation OR ${areaMatches('subloc.localityName', 'p.city', 'placeArea')}`;
      qb.andWhere(
        `(${inPlace}${roads.length ? ` OR ${onRoad}` : ''})`,
        { placeLocation: normPlace(query.location), placeArea: areaPlace(query.location, query.city), placeRoads: roads },
      );
    } else if (roads.length) {
      qb.andWhere(onRoad, { placeRoads: roads });
    }
    if (query.city) {
      qb.andWhere(`${PLACE_EXPR('p.city')} = :placeCity`, { placeCity: normPlace(query.city) });
    }
  }

  /** Shared DB filters for standalone and combined property/project listings. */
  databaseSearchQuery(query: PropertySearchQueryDto): SelectQueryBuilder<Property> {
    const qb = this.propertyRepository.createQueryBuilder('p')
      .leftJoinAndSelect('p.propertyDetails', 'details')
      .leftJoinAndSelect('p.propertyLocations', 'locations')
      .leftJoinAndSelect('locations.sublocation', 'subloc')
      .leftJoinAndSelect('p.propertyImages', 'images', 'images.isPrimary = true')
      .leftJoinAndSelect('p.propertyUnits', 'units')
      .where('p.status IN (:...publicStatuses)', { publicStatuses: [PropertyStatus.AVAILABLE, PropertyStatus.SOLD, PropertyStatus.RENTED] })
      .andWhere('p.approvalStatus = :approvalStatus', { approvalStatus: APPROVAL_GATE });

    if (query.propertyType) {
      const dbPropertyType = normalizePropertyType(query.propertyType as string);
      qb.andWhere('p.propertyType = :propertyType', { propertyType: dbPropertyType });
    }

    if (query.listingType) {
      qb.andWhere('p.listingType = :listingType', { listingType: query.listingType });
    }

    if (query.propertyName) {
      qb.andWhere('(p.title LIKE :search OR p.propertyCode LIKE :search OR p.city LIKE :search)', { search: `%${query.propertyName}%` });
    }

    // Washed place matching (slugs, case, hyphens) — shared with Meili path.
    this.applyPlaceFilters(qb, query);

    // Parameterized price range filters (prevent SQL injection)
    if (query.priceRanges && query.priceRanges.length > 0) {
      const priceConditions: string[] = [];
      query.priceRanges.forEach((range, index) => {
        const parts = range.split('-');
        const min = parseFloat(parts[0]);
        const max = parts[1] !== undefined ? parseFloat(parts[1]) : null;
        if (!isFinite(min)) return; // skip malformed entries
        if (max !== null && isFinite(max)) {
          priceConditions.push(`(CAST(p.price AS DECIMAL(12,2)) >= :prMin${index} AND CAST(p.price AS DECIMAL(12,2)) <= :prMax${index})`);
          qb.setParameter(`prMin${index}`, min);
          qb.setParameter(`prMax${index}`, max);
        } else {
          priceConditions.push(`CAST(p.price AS DECIMAL(12,2)) >= :prMin${index}`);
          qb.setParameter(`prMin${index}`, min);
        }
      });
      if (priceConditions.length > 0) {
        qb.andWhere(`(${priceConditions.join(' OR ')})`);
      }
    }

    // Singular listing-UI filters (price/area bounds, bedrooms, facing,
    // furnishing, age) shared with the Meilisearch path above.
    this.applyListingFilters(qb, query);

    return qb;
  }

  async search(query: PropertySearchQueryDto): Promise<SearchResult> {
    if (this.searchService?.isEnabled() && query.propertyName && query.propertyName.trim().length >= 2) {
      try {
        const dbPropertyType = query.propertyType ? normalizePropertyType(query.propertyType as string) : undefined;
        const meili = await this.searchService.search(query.propertyName, {
          propertyType: dbPropertyType,
          listingType: query.listingType,
          location: query.location,
          city: query.city,
          minPrice: numOrUndef(query.minPrice),
          maxPrice: numOrUndef(query.maxPrice),
          bedrooms: query.bedrooms,
          sort: meiliSort(query.sort),
        }, query.page || 1, query.limit || 14);
        if (meili.hits.length > 0) {
          const ids = meili.hits.map((h: any) => h.id);
          const meiliQb = this.propertyRepository.createQueryBuilder('p')
            .leftJoinAndSelect('p.propertyDetails', 'details')
            .leftJoinAndSelect('p.propertyLocations', 'locations')
            .leftJoinAndSelect('locations.sublocation', 'subloc')
            .leftJoinAndSelect('p.propertyImages', 'images', 'images.isPrimary = true')
            .leftJoinAndSelect('p.propertyUnits', 'units')
            .where('p.id IN (:...ids)', { ids })
            .andWhere('p.status IN (:...publicStatuses)', { publicStatuses: [PropertyStatus.AVAILABLE, PropertyStatus.SOLD, PropertyStatus.RENTED] })
            .andWhere('p.approvalStatus = :approvalStatus', { approvalStatus: APPROVAL_GATE });
          this.applyPlaceFilters(meiliQb, query);
          this.applyListingFilters(meiliQb, query);
          const props = await meiliQb.getMany();
          const byId = new Map(props.map((p) => [p.id, p]));
          const ordered = ids.map((id: number) => byId.get(id)).filter(Boolean) as Property[];
          const mappedItems = await Promise.all(ordered.map(async (p) => {
            const images = await p.propertyImages;
            return { ...p, propertyImages: this.storageService.resolveImageUrls(images || []), images: this.storageService.resolveImageUrls(images || []), canonicalSlug: p.slug ? p.slug : null };
          }));
          return { items: (await applyPublicSlugs(this.dataSource, mappedItems, 'canonicalSlug')) as any, total: meili.total, page: query.page || 1, limit: query.limit || 14 };
        }
        // No Meili hits (e.g. stale or not-yet-built index) — fall through to
        // the DB search below instead of returning an empty page.
      } catch {}
    }

    const qb = this.databaseSearchQuery(query);

    if (query.sort === PropertySortOption.PriceLowToHigh) {
      qb.orderBy('p.price', 'ASC');
    } else if (query.sort === PropertySortOption.PriceHighToLow) {
      qb.orderBy('p.price', 'DESC');
    } else if (query.sort === PropertySortOption.AreaLowToHigh || query.sort === PropertySortOption.AreaHighToLow) {
      // Computed expression can't go in orderBy directly (alias resolution),
      // so select it under an alias first, then order by the alias.
      qb.addSelect(AREA_EXPR, 'f_area_sort');
      qb.orderBy('f_area_sort', query.sort === PropertySortOption.AreaLowToHigh ? 'ASC' : 'DESC');
    } else {
      qb.orderBy('p.createdAt', 'DESC');
    }

    const page = query.page || 1;
    const limit = query.limit || 14;
    qb.skip((page - 1) * limit).take(limit);

    const [items, total] = await qb.getManyAndCount();

    const mappedItems = await Promise.all(items.map(async p => {
      const images = await p.propertyImages;
      // Strip the internal area-sort helper select so it never leaks into the API response
      const { f_area_sort: _areaSort, ...rest } = p as any;
      void _areaSort;
      return {
        ...rest,
        propertyImages: this.storageService.resolveImageUrls(images || []),
        images: this.storageService.resolveImageUrls(images || []),
        canonicalSlug: p.slug ? p.slug : null
      };
    }));

    return {
      items: (await applyPublicSlugs(this.dataSource, mappedItems, 'canonicalSlug')) as any,
      total,
      page,
      limit,
    };
  }

  async details(propertyType: string, id: number): Promise<Record<string, unknown>> {
    const property = await this.propertyRepository.findOne({
      // Joining independent collections multiplies rows (amenities × images
      // × furnishings × FAQs), exhausting memory before entity hydration.
      relationLoadStrategy: 'query',
      where: { id, propertyType: normalizePropertyType(propertyType) as PropertyType, approvalStatus: APPROVAL_GATE },
      relations: [
        'propertyDetails',
        'propertyLocations',
        'propertyLocations.sublocation',
        'propertyAmenities',
        'propertyAmenities.amenity',
        'propertyFurnishings',
        'propertyFurnishings.furnishingItem',
        'propertyUnits',
        'propertyFiles',
        'propertyImages',
        'faqs'
      ],
    });

    if (!property) {
      throw new NotFoundException('Property not found');
    }

    const [
      propertyDetails,
      propertyLocations,
      propertyAmenitiesRaw,
      propertyFurnishingsRaw,
      propertyUnits,
      propertyFiles,
      propertyImages,
      faqs,
    ] = await Promise.all([
      property.propertyDetails,
      property.propertyLocations,
      property.propertyAmenities,
      property.propertyFurnishings,
      property.propertyUnits,
      property.propertyFiles,
      property.propertyImages,
      property.faqs,
    ]);

    const propertyAmenities = propertyAmenitiesRaw ? await Promise.all(
      propertyAmenitiesRaw.map(async (pa) => {
        const amenity = await pa.amenity;
        return { ...pa, amenity };
      })
    ) : [];

    const propertyFurnishings = propertyFurnishingsRaw ? await Promise.all(
      propertyFurnishingsRaw.map(async (pf) => {
        const furnishingItem = await pf.furnishingItem;
        return { ...pf, furnishingItem };
      })
    ) : [];

    const resolvedImages = this.storageService.resolveImageUrls(propertyImages || []);

    return {
      ...property,
      propertyDetails,
      propertyLocations,
      propertyAmenities,
      propertyFurnishings,
      propertyUnits,
      propertyFiles,
      propertyImages: resolvedImages,
      images: resolvedImages,
      faqs,
    };
  }

  async detailsBySlug(slug: string): Promise<Record<string, unknown>> {
    let property = await this.propertyRepository.findOne({
      relationLoadStrategy: 'query',
      where: [
        { slug, approvalStatus: APPROVAL_GATE },
        { propertyCode: slug, approvalStatus: APPROVAL_GATE }
      ],
      relations: [
        'propertyDetails',
        'propertyLocations',
        'propertyLocations.sublocation',
        'propertyAmenities',
        'propertyAmenities.amenity',
        'propertyFurnishings',
        'propertyFurnishings.furnishingItem',
        'propertyUnits',
        'propertyFiles',
        'propertyImages',
        'faqs',
        'seo'
      ],
    });

    if (!property) {
      // ID-suffix recovery for canonical slugs like -ap8471. The prefix must
      // be a known property-type code matching the row's type — otherwise a
      // project slug such as -pa0006 would serve unrelated property id 6.
      const parsed = parsePropertySlugSuffix(slug);
      if (parsed) {
        property = await this.propertyRepository.findOne({
          relationLoadStrategy: 'query',
          where: { id: parsed.id, propertyType: parsed.propertyType as PropertyType, approvalStatus: APPROVAL_GATE },
          relations: [
            'propertyDetails',
            'propertyLocations',
            'propertyAmenities',
            'propertyAmenities.amenity',
            'propertyUnits',
            'propertyFiles',
            'propertyImages',
            'faqs',
            'seo'
          ],
        });
        // Old-website URLs reuse codes like -ap178 for unrelated listings;
        // only recover when the slug's words match this property.
        if (property && !slugDescribesProperty(slug, property.slug ?? '')) {
          property = null;
        }
      }
    }

    if (!property) {
      throw new NotFoundException('Property not found');
    }

    const propertyImages = await property.propertyImages;
    const resolvedImages = this.storageService.resolveImageUrls(
      propertyImages || []
    );

    const expectedCanonicalSlug = property.slug || slug;

    const [
      propertyDetails,
      propertyLocations,
      propertyAmenitiesRaw,
      propertyFurnishingsRaw,
      propertyUnits,
      propertyFiles,
      faqs,
      seo,
    ] = await Promise.all([
      property.propertyDetails,
      property.propertyLocations,
      property.propertyAmenities,
      property.propertyFurnishings,
      property.propertyUnits,
      property.propertyFiles,
      property.faqs,
      property.seo,
    ]);

    const propertyAmenities = propertyAmenitiesRaw ? await Promise.all(
      propertyAmenitiesRaw.map(async (pa) => {
        const amenity = await pa.amenity;
        return { ...pa, amenity };
      })
    ) : [];

    const propertyFurnishings = propertyFurnishingsRaw ? await Promise.all(
      propertyFurnishingsRaw.map(async (pf) => {
        const furnishingItem = await pf.furnishingItem;
        return { ...pf, furnishingItem };
      })
    ) : [];

    if (propertyDetails?.floorPlanImages) {
      propertyDetails.floorPlanImages = this.storageService.resolveImageUrls(
        propertyDetails.floorPlanImages as any
      );
    }

    // Floor-plan uploads from the CRM sidebar (property_files) carry no URL —
    // only a file_id — so resolve them here. The gallery shows every source.
    const floorPlanFilesWithBlobs = (propertyFiles || []).filter(
      (pf: any) => pf?.documentType === 'floor_plan' && pf?.isPublic,
    );
    const floorPlanFileInputs = await Promise.all(
      floorPlanFilesWithBlobs.map(async (pf: any) => {
        const file = await pf.file?.catch(() => null);
        return {
          documentType: pf.documentType,
          isPublic: pf.isPublic,
          sortOrder: Number(pf.sortOrder) || 0,
          title: pf.title ?? null,
          fileKey: file?.fileKey || file?.fileUrl || '',
        };
      }),
    );
    const propertyFloorPlanFiles = mapFloorPlanFiles(
      floorPlanFileInputs,
      (key) => this.storageService.generateReadUrl(key),
    );

    return {
      ...property,
      propertyDetails,
      propertyLocations,
      propertyAmenities,
      propertyFurnishings,
      propertyUnits,
      propertyFiles,
      propertyFloorPlanFiles,
      faqs,
      seo,
      propertyImages: resolvedImages,
      images: resolvedImages,
      requestedSlug: slug,
      canonicalSlug: expectedCanonicalSlug,
      shouldRedirect: expectedCanonicalSlug !== slug
    };
  }

  async getAllSlugs(): Promise<string[]> {
    const properties = await this.propertyRepository.find({
      where: { approvalStatus: APPROVAL_GATE },
      select: ['slug', 'propertyCode']
    });
    return properties.map(p => p.slug || p.propertyCode).filter(Boolean) as string[];
  }

  /**
   * Bulk inventory for PSEO page gating (sitemap + generateStaticParams).
   * Returns one slim row per live+approved property — the frontend counts
   * combinations in memory instead of firing one heavyweight
   * `GET /properties?limit=1` hydration query (5 LEFT JOINs, full column
   * list) per candidate, which previously produced thousands of aggressive
   * queries on every sitemap build/revalidation.
   */
  async pseoInventory(): Promise<Array<{
    listingType: string;
    propertyType: string;
    city: string;
    locality: string | null;
    bedrooms: number | null;
  }>> {
    return this.propertyRepository
      .createQueryBuilder('p')
      .select('p.listingType', 'listingType')
      .addSelect('p.propertyType', 'propertyType')
      .addSelect('p.city', 'city')
      .addSelect('subloc.localityName', 'locality')
      .addSelect('details.bedrooms', 'bedrooms')
      .leftJoin('p.propertyDetails', 'details')
      .leftJoin('p.propertyLocations', 'locations')
      .leftJoin('locations.sublocation', 'subloc')
      .where('p.status IN (:...publicStatuses)', { publicStatuses: [PropertyStatus.AVAILABLE, PropertyStatus.SOLD, PropertyStatus.RENTED] })
      .andWhere('p.approvalStatus = :approvalStatus', { approvalStatus: APPROVAL_GATE })
      .getRawMany();
  }
}
