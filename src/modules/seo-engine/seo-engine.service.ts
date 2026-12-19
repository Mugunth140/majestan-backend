import { validateRobotsPolicy, cleanSeoText, decodeSeoEntities, usableArea } from './seo-quality';
import { resolveCanonical } from './canonical';
import {
  CITY_INDEX_MIN,
  LOCALITY_MIN,
  PROJECT_STATUSES,
  PROJECT_STATUS_PATH,
  projectStatusCopy,
  type ProjectStatusFacts,
} from './project-status-copy';
import { listingCopy, ListingFacts } from './listing-copy';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import {
  buildRentSlug,
  rentDisplayName,
} from '../properties/utils/rent-slug.util';
import { StorageService } from '../storage/storage.service';
import {
  findSizeStep,
  normalisedAreaSql,
  RESALE_TYPES,
  sizeStepsFor,
  sizeStepSql,
} from '../properties/resale-filters';
import {
  normalizeSeoInput,
  validateSeoFields,
  entityFields,
  sections,
  defaultSections,
  imageFields,
  sectionKey,
  SECTION_TEXT_FIELDS,
} from './seo-fields';
import {
  hydrate,
  urlOnlyConfig,
  AUTO_ONLY_PROPERTY,
  intentWhere,
  json,
  pathValue,
  isInventorySlugPath,
  PROPERTY_TYPES,
  renderTemplate,
  renderTitleTemplate,
  SITE,
  displayName,
  slug,
  localityLabel,
  collapseRedirects,
  TYPE_LABELS,
  SINGULAR_TYPES,
  priceLabel,
  TYPE_SLUGS,
  xml,
} from './seo-utils';
import {
  MIN_HUB_LISTINGS,
  rentHubCounts,
  rentUseHub,
  roadFromSlug,
  roadSql,
  roadVariants,
} from '../properties/utils/rent-hubs.util';
/** Road and use hubs list CRM properties only (no projects). */
const isHubRule = (rule: any) => Boolean(rule?.road_slug || rule?.property_use);

/**
 * The type page a "properties-for-…" listing duplicates when everything it
 * lists is one type (only apartments in Medavakkam), else null.
 */
export function singleTypeListingPath(path: string, rule: any, types: string[]): string | null {
  if (types.length !== 1 || !path.startsWith('/properties-for-')) return null;
  if (rule.property_type || rule.project_type || rule.bedrooms || rule.size_step || isHubRule(rule)) return null;
  const typeSlug = TYPE_SLUGS[types[0]];
  if (!typeSlug) return null;
  if (rule.transaction_intent === 'resale' && !RESALE_TYPES.includes(types[0])) return null;
  return '/' + typeSlug + path.slice('/properties'.length);
}

/** Optional size prefix: any "N-bhk" plus every non-BHK resale size step key. */
const INFER_RULE_PATTERN = new RegExp(
  `^(?:(\\d+-bhk|${[
    ...new Set(
      RESALE_TYPES.flatMap((t) => sizeStepsFor(t))
        .filter((s) => s.kind !== 'bhk')
        .map((s) => s.key),
    ),
  ]
    .sort((a, b) => b.length - a.length)
    .join('|')})-)?(.+?)-for-(sale|rent|resale)-in-(.+)$`,
);
export type ResaleCombination = {
  path: string;
  /** apiValue, or '' for all types ("properties"). */
  type: string;
  city: string;
  locality: string | null;
  step: string | null;
  total: number;
};
export type ResaleLinks = {
  total: number;
  steps: { key: string; label: string; path: string; total: number }[];
  localities: { name: string; path: string; total: number }[];
};
// Active listing grids use inventory status. Dates never expire public detail pages.
const LIVE_PROPERTY =
  "p.status IN ('available','sold','rented') AND p.approval_status='Approved'";
/**
 * Live listings a listing page needs before search engines may index it. One real listing makes
 * a useful page (it is all most areas outside Coimbatore have); only empty pages are held back.
 */
const MIN_INDEXABLE_LISTINGS = 1;
// Rent pages with one or two listings were left "Crawled - currently not indexed"
// (Search Console, 2026-12-18): rent pages need as many as the road/use hubs.
const minListings = (rent: boolean) =>
  rent ? MIN_HUB_LISTINGS : MIN_INDEXABLE_LISTINGS;
/** A published project with an available unit for sale or rent, as listing pages show them. */
const liveProject = (mode: 'sale' | 'rent') =>
  `p.status IN ('published','booked') AND EXISTS(SELECT 1 FROM project_units u WHERE u.project_id=p.id AND (u.status='available' OR p.status='booked') AND u.listing_mode='${mode}')`;

/** Majestan's own profiles, as linked in the site footer. */
const ORGANIZATION_PROFILES = [
  'https://www.facebook.com/share/1Bz4FQeYEu/',
  'https://www.instagram.com/majestanrealty',
  'https://www.youtube.com/@MajestanRealty',
];

@Injectable()
export class SeoEngineService {
  constructor(
    private readonly db: DataSource,
    @Optional() private readonly storage?: StorageService,
  ) {}
  private routingCache?: { expires: number; value: any };
  /** resaleCombinations() for 60 s: the public resale-links endpoint and sitemaps share it. */
  private resaleCache?: { expires: number; value: ResaleCombination[] };
  /**
   * Listing page resolutions for 60 s. One render asks 2–3 times (metadata,
   * page, detail lookup) and crawl bursts hit the in-flight limit otherwise.
   */
  private listingCache = new Map<string, { expires: number; value: any }>();
  private static readonly LISTING_CACHE_MAX = 2000;
  private async one(
    sql: string,
    args: any[] = [],
    manager: DataSource | EntityManager = this.db,
  ) {
    return (await manager.query(sql, args))[0] || null;
  }

  async options() {
    const [cities, sublocations] = await Promise.all([
      this.db.query(
        'SELECT id,city_name AS name FROM cities WHERE is_active=1',
      ),
      this.db.query(
        'SELECT id,city_id,locality_name AS name FROM sublocations WHERE is_active=1 ORDER BY locality_name',
      ),
    ]);
    return {
      cities,
      sublocations,
      propertyTypes: PROPERTY_TYPES.map((value) => ({
        value,
        label: TYPE_LABELS[value],
      })),
    };
  }

  async configs(scope: string) {
    if (!['page', 'template', 'technical'].includes(scope))
      throw new BadRequestException('Invalid scope');
    return (
      await this.db.query(
        'SELECT * FROM seo_configs WHERE scope=? ORDER BY config_key',
        [scope],
      )
    ).map(hydrate);
  }

  async inventory(scope: string, query: Record<string, string>) {
    if (!['project', 'property'].includes(scope))
      throw new BadRequestException('Invalid inventory');
    const page = Math.max(1, Number(query.page) || 1),
      limit = 30;
    const args: any[] = [];
    const conditions = [
      scope === 'property' ? LIVE_PROPERTY : "p.status IN ('published','booked')",
    ];
    if (query.search) {
      conditions.push(
        '(p.' +
          (scope === 'project' ? 'name' : 'title') +
          ' LIKE ? OR p.city LIKE ?)',
      );
      args.push(`%${query.search}%`, `%${query.search}%`);
    }
    if (query.type) {
      conditions.push(
        `p.${scope === 'project' ? 'project_type' : 'property_type'}=?`,
      );
      args.push(query.type);
    }
    if (scope === 'property' && query.intent)
      conditions.push(`(${intentWhere(query.intent)})`);
    if (query.locality) {
      if (scope === 'property')
        conditions.push(
          'EXISTS(SELECT 1 FROM property_locations pl WHERE pl.property_id=p.id AND pl.location_id=?)',
        );
      else
        conditions.push(
          'p.sublocation=(SELECT locality_name FROM sublocations WHERE id=?)',
        );
      args.push(query.locality);
    }
    // Rent listings are always automatic, even with a stored config (URL only).
    const custom =
      scope === 'property'
        ? `(c.id IS NOT NULL AND NOT ${AUTO_ONLY_PROPERTY})`
        : 'c.id IS NOT NULL';
    if (query.seo === 'custom') conditions.push(custom);
    if (query.seo === 'auto') conditions.push(`NOT ${custom}`);
    const join = `FROM ${scope === 'project' ? 'projects' : 'properties'} p LEFT JOIN seo_configs c ON c.${scope}_id=p.id`;
    const where = conditions.join(' AND ');
    const [count, items] = await Promise.all([
      this.one(`SELECT COUNT(*) AS total ${join} WHERE ${where}`, args),
      this.db.query(
        `SELECT p.id,p.${scope === 'project' ? 'name' : 'title'} AS name,p.city,p.status,
        p.${scope === 'project' ? 'project_type' : 'property_type'} AS type,
        ${scope === 'project' ? `p.canonical_slug,p.builder_name,p.possession_status,p.sublocation,(SELECT MIN(u.price) FROM project_units u WHERE u.project_id=p.id AND (u.status='available' OR p.status='booked') AND u.price>0) AS min_price,(SELECT MAX(u.price) FROM project_units u WHERE u.project_id=p.id AND (u.status='available' OR p.status='booked') AND u.price>0) AS max_price,(SELECT GROUP_CONCAT(DISTINCT u.bedrooms ORDER BY u.bedrooms SEPARATOR ', ') FROM project_units u WHERE u.project_id=p.id AND u.bedrooms>0) AS configurations` : 'p.slug AS canonical_slug,p.listing_type,p.property_condition,p.price'},
        ${scope === 'project' ? 'p.cover_image_url' : '(SELECT i.image_url FROM property_images i WHERE i.property_id=p.id ORDER BY i.is_primary DESC,i.id LIMIT 1)'} AS thumbnail_url,
        CASE WHEN ${custom} THEN c.id END AS seo_id,c.updated_at AS seo_updated_at${scope === 'property' ? `,${AUTO_ONLY_PROPERTY} AS seo_auto_only` : ''} ${join} WHERE ${where} ORDER BY p.id DESC LIMIT ? OFFSET ?`,
        [...args, limit, (page - 1) * limit],
      ),
    ]);
    return {
      items: items.map((item: any) => ({
        ...item,
        thumbnail_url:
          item.thumbnail_url && this.storage
            ? this.storage.generateReadUrl(item.thumbnail_url)
            : item.thumbnail_url,
      })),
      total: Number(count.total),
      page,
      limit,
    };
  }

  async inventoryConfig(scope: string, id: number) {
    if (!['project', 'property'].includes(scope))
      throw new BadRequestException('Invalid scope');
    const target = await this.one(
      `SELECT ${scope === 'project' ? "*,DATE_FORMAT(possession_date,'%Y-%m-%d') AS seo_possession_date" : '*'} FROM ${scope === 'project' ? 'projects' : 'properties'} WHERE id=?`,
      [id],
    );
    if (!target) throw new NotFoundException('Inventory no longer exists');
    const config = hydrate(
      await this.one(`SELECT * FROM seo_configs WHERE ${scope}_id=?`, [id]),
    ) || {
      config_key: `${scope}:${id}`,
      scope,
      [`${scope}_id`]: id,
      robots_index: 1,
      robots_follow: 1,
      revision: 0,
      settings: {},
      faqs: [],
      highlights: [],
      image_alt_overrides: {},
      section_seo: {},
    };
    const source = target.canonical_slug || target.slug;
    const effective = await this.resolve(config.public_path || '/' + source);
    const images = await this.inventoryMedia(scope, target, config);
    return {
      config,
      target,
      images,
      effective,
      entity: effective?.entity || {},
      default_og_image_url:
        (await this.defaultSocialImage(scope, target)) ||
        (scope === 'project' ? undefined : images[0]?.image_url),
    };
  }

  private async inventoryMedia(scope: string, target: any, config: any = {}) {
    const id = target.id;
    const images: any[] = [];
    const addImage = (
      image_url: string,
      key: string,
      kind: string,
      id: any,
    ) => {
      image_url = image_url ? this.mediaReadUrl(image_url) : image_url;
      if (image_url && !images.some((i) => i.image_url === image_url))
        images.push({
          image_url,
          key,
          kind,
          id,
          ...(() => {
            const value =
              imageFields(config.image_alt_overrides)[image_url] ||
              imageFields(config.image_alt_overrides)[key] ||
              {};
            return {
              alt: value.alt_text || '',
              title_text: value.title_text || '',
              caption: value.caption || '',
            };
          })(),
        });
    };
    if (scope === 'property') {
      for (const row of await this.db.query(
        'SELECT id,image_url FROM property_images WHERE property_id=? ORDER BY is_primary DESC,id',
        [id],
      ))
        addImage(row.image_url, `property-image:${row.id}`, 'Photo', row.id);
      for (const file of await this.db.query(
        "SELECT pf.id,f.file_url,f.file_key FROM property_files pf JOIN files f ON f.id=pf.file_id WHERE pf.property_id=? AND pf.document_type='floor_plan' AND pf.is_public=1 ORDER BY pf.sort_order,pf.id",
        [id],
      ))
        addImage(
          file.file_key || file.file_url,
          `property-file:${file.id}`,
          'Floor plan',
          file.id,
        );
      const details = await this.one(
        'SELECT floor_plan_images FROM property_details WHERE property_id=?',
        [id],
      );
      json<any[]>(details?.floor_plan_images, []).forEach((f, i) =>
        addImage(f.imageUrl, `property-floor:${i}`, 'Floor plan', i),
      );
      for (const unit of await this.db.query(
        'SELECT id,floor_plan_image_url FROM property_units WHERE property_id=? AND floor_plan_image_url IS NOT NULL',
        [id],
      ))
        addImage(
          unit.floor_plan_image_url,
          `property-unit:${unit.id}`,
          'Floor plan',
          unit.id,
        );
    } else {
      addImage(target.cover_image_url, 'project-cover', 'Photo', 'cover');
      addImage(
        target.mobile_cover_image_url,
        'project-mobile-cover',
        'Photo',
        'mobile-cover',
      );
      json<string[]>(target.gallery_image_urls, []).forEach((url, i) =>
        addImage(url, `project-image:${i}`, 'Photo', i),
      );
      for (const unit of await this.db.query(
        'SELECT id,floor_plan_image_url,floor_plans FROM project_units WHERE project_id=? ORDER BY id',
        [id],
      )) {
        addImage(
          unit.floor_plan_image_url,
          `project-floor:${unit.id}`,
          'Floor plan',
          unit.id,
        );
        json<any[]>(unit.floor_plans, []).forEach((f, i) =>
          addImage(
            f.imageUrl,
            `project-floor:${unit.id}:${i}`,
            'Floor plan',
            `${unit.id}:${i}`,
          ),
        );
      }
    }
    return images;
  }

  private validateConfig(body: any) {
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new BadRequestException('Invalid SEO config');
    const data: any = {};
    const strings: Record<string, number> = {
      meta_title: 255,
      meta_description: 320,
      h1: 255,
      h2: 255,
      og_title: 255,
      og_description: 320,
      og_image_url: 1024,
      canonical_url: 1024,
    };
    for (const [key, max] of Object.entries(strings))
      if (key in body) {
        if (
          body[key] != null &&
          (typeof body[key] !== 'string' || body[key].length > max)
        )
          throw new BadRequestException(`Invalid ${key}`);
        data[key] = body[key] || null;
      }
    if (body.canonical_type !== undefined)
      data.canonical_type = body.canonical_type;
    for (const field of ['canonical_url', 'og_image_url'])
      if (data[field]) {
        let url: URL;
        try {
          url = new URL(data[field], SITE);
        } catch {
          throw new BadRequestException(`Invalid ${field}`);
        }
        if (
          !['http:', 'https:'].includes(url.protocol) ||
          url.username ||
          url.password
        )
          throw new BadRequestException(`Invalid ${field}`);
      }
    if ('public_path' in body)
      data.public_path = body.public_path ? pathValue(body.public_path) : null;
    for (const key of ['robots_index', 'robots_follow', 'priority_indexing'])
      if (key in body) {
        if (![true, false, 0, 1].includes(body[key]))
          throw new BadRequestException(`Invalid ${key}`);
        data[key] = Boolean(body[key]);
      }
    for (const key of [
      'highlights',
      'faqs',
      'schema_overrides',
      'image_alt_overrides',
      'section_seo',
      'settings',
    ])
      if (key in body) {
        if (
          !body[key] ||
          typeof body[key] !== 'object' ||
          JSON.stringify(body[key]).length > 200000
        )
          throw new BadRequestException(`Invalid ${key}`);
        if (!['highlights', 'faqs'].includes(key) && Array.isArray(body[key]))
          throw new BadRequestException(`${key} must be an object`);
        if (['highlights', 'faqs'].includes(key) && !Array.isArray(body[key]))
          throw new BadRequestException(`${key} must be a list`);
        data[key] = JSON.stringify(body[key]);
      }
    if (
      body.faqs?.some(
        (f: any) =>
          typeof f.question !== 'string' ||
          typeof f.answer !== 'string' ||
          !f.question.trim() ||
          !f.answer.trim(),
      )
    )
      throw new BadRequestException('Every FAQ needs a question and answer');
    if (body.highlights?.some((s: any) => typeof s !== 'string'))
      throw new BadRequestException('Highlights must contain text');
    const settings = body.settings;
    if (settings?.publish_editorial_content !== undefined && typeof settings.publish_editorial_content !== 'boolean')
      throw new BadRequestException('Editorial publication must be a boolean');
    const entity = settings?.entity;
    if (entity) {
      if (typeof entity !== 'object' || Array.isArray(entity))
        throw new BadRequestException('Invalid entity overrides');
      for (const [key, min, max] of [
        ['latitude', -90, 90],
        ['longitude', -180, 180],
        ['lowPrice', 0, 1e15],
        ['highPrice', 0, 1e15],
      ] as const) {
        if (
          entity[key] !== undefined &&
          entity[key] !== '' &&
          (!Number.isFinite(Number(entity[key])) ||
            Number(entity[key]) < min ||
            Number(entity[key]) > max)
        )
          throw new BadRequestException(`Invalid ${key}`);
      }
      if (
        Number(entity.lowPrice) > 0 &&
        Number(entity.highPrice) > 0 &&
        Number(entity.highPrice) < Number(entity.lowPrice)
      )
        throw new BadRequestException('High price must be at least low price');
    }
    if (
      settings?.secondary_keywords !== undefined &&
      (!Array.isArray(settings.secondary_keywords) ||
        settings.secondary_keywords.some((s: any) => typeof s !== 'string'))
    )
      throw new BadRequestException('Secondary keywords must be text');
    if (
      settings?.ai_summary !== undefined &&
      typeof settings.ai_summary !== 'string'
    )
      throw new BadRequestException('Summary must be text');
    const org = settings?.organization;
    if (org) {
      for (const [key, min, max] of [
        ['latitude', -90, 90],
        ['longitude', -180, 180],
      ] as const) {
        if (
          org[key] !== undefined &&
          org[key] !== '' &&
          (!Number.isFinite(Number(org[key])) ||
            Number(org[key]) < min ||
            Number(org[key]) > max)
        )
          throw new BadRequestException(`Invalid organization ${key}`);
      }
      if (
        org.sameAs !== undefined &&
        (!Array.isArray(org.sameAs) ||
          org.sameAs.some(
            (url: unknown) =>
              typeof url !== 'string' ||
              (url.trim() !== '' && !/^https:\/\/\S+$/.test(url.trim())),
          ))
      )
        throw new BadRequestException(
          'Organization profiles must be https:// links, one per line',
        );
    }

    if (settings?.expired_redirect_path)
      pathValue(settings.expired_redirect_path);
    if (settings?.robots_txt !== undefined) validateRobotsPolicy(settings.robots_txt);
    return data;
  }

  async saveConfig(
    key: string,
    body: any,
    actor: number,
    manager?: EntityManager,
  ) {
    if (key.split(':')[0] === 'listing')
      throw new BadRequestException('Listing pages are automatic');
    if (manager) return this.persistConfig(manager, key, body, actor);
    const saved = await this.db.transaction((m) =>
      this.persistConfig(m, key, body, actor),
    );
    this.routingCache = undefined;
    this.listingCache.clear();
    this.resaleCache = undefined;
    await this.notifyIndexing(saved);
    return saved;
  }

  /**
   * Every approved rent listing with its current public URL and the URL the
   * rent pattern gives it (see buildRentSlug). Read-only: the dry run.
   */
  async rentPathPlan() {
    const rows: any[] = await this.db.query(
      `SELECT p.id,p.slug,p.property_type,p.project_name,p.owner_name,p.road_name,p.city,
        d.bedrooms,d.area_unit,d.property_use,
        COALESCE(NULLIF(d.built_up_area,0),NULLIF(d.area_sqft,0),NULLIF(d.carpet_area,0),NULLIF(d.super_built_up_area,0)) AS area,
        (SELECT s.locality_name FROM property_locations pl JOIN sublocations s ON s.id=pl.location_id
          WHERE pl.property_id=p.id ORDER BY pl.created_at LIMIT 1) AS locality,
        c.config_key,c.public_path,c.revision
      FROM properties p
      LEFT JOIN property_details d ON d.property_id=p.id
      LEFT JOIN seo_configs c ON c.property_id=p.id
      WHERE p.listing_type='Rent' AND p.approval_status='Approved' AND p.slug IS NOT NULL AND p.slug<>''
      ORDER BY p.id`,
    );
    const plan = rows.map((r) => {
      const oldPath = r.public_path || '/' + r.slug;
      const newPath =
        '/' +
        buildRentSlug({
          id: Number(r.id),
          slug: r.slug,
          propertyType: r.property_type,
          bedrooms: r.bedrooms,
          areaSqft: r.area,
          areaUnit: r.area_unit,
          propertyUse: r.property_use,
          projectName: r.project_name,
          ownerName: r.owner_name,
          locality: r.locality,
          roadName: r.road_name,
          city: r.city,
        });
      return {
        id: Number(r.id),
        property_type: r.property_type as string,
        config_key: (r.config_key as string | null) || `property:${r.id}`,
        revision: r.revision == null ? null : Number(r.revision),
        old_path: oldPath as string,
        new_path: newPath,
        changed: oldPath !== newPath,
      };
    });
    // Two listings must never be planned onto one URL.
    const seen = new Map<string, number>();
    for (const row of plan) {
      const other = seen.get(row.new_path);
      if (other !== undefined)
        throw new ConflictException(
          `Rent URL ${row.new_path} planned for properties ${other} and ${row.id}`,
        );
      seen.set(row.new_path, row.id);
    }
    return plan;
  }

  /**
   * Moves each changed rent listing to its planned URL through the normal
   * save path: a config version is kept and the old URL (custom path or raw
   * slug) gets a permanent slug_change redirect. One transaction per listing,
   * so a conflict skips that listing only.
   */
  async applyRentPaths(actor: number) {
    const plan = (await this.rentPathPlan()).filter((row) => row.changed);
    const moved: typeof plan = [];
    const failed: { id: number; new_path: string; error: string }[] = [];
    for (const row of plan) {
      try {
        await this.db.transaction((m) =>
          this.persistConfig(
            m,
            row.config_key,
            {
              ...(row.revision == null ? {} : { revision: row.revision }),
              public_path: row.new_path,
            },
            actor,
          ),
        );
        moved.push(row);
      } catch (e) {
        failed.push({
          id: row.id,
          new_path: row.new_path,
          error: (e as Error).message,
        });
      }
    }
    this.routingCache = undefined;
    this.listingCache.clear();
    this.resaleCache = undefined;
    await this.notifyIndexingBatch(moved.map((row) => row.new_path));
    return { moved, failed };
  }

  private async persistConfig(
    m: EntityManager,
    key: string,
    body: any,
    actor: number,
  ) {
    if (!/^[a-zA-Z0-9:/_.-]{1,191}$/.test(key))
      throw new BadRequestException('Invalid configuration key');
    const existing = hydrate(
      await this.one(
        'SELECT * FROM seo_configs WHERE config_key=? FOR UPDATE',
        [key],
        m,
      ),
    );
    if (existing && Number(body.revision) !== Number(existing.revision))
      throw new ConflictException(
        'Someone changed this SEO. Reload before saving',
      );
    const scope = existing?.scope || key.split(':')[0];
    if (
      !['project', 'property', 'page', 'template', 'technical'].includes(scope)
    )
      throw new BadRequestException(
        scope === 'listing' ? 'Listing pages are automatic' : 'Invalid scope',
      );
    body = normalizeSeoInput(body, existing || { scope });
    validateSeoFields(body, scope);
    const data = this.validateConfig(body);
    if (
      (scope === 'property' || scope === 'project') &&
      data.public_path &&
      data.public_path !== existing?.public_path &&
      !isInventorySlugPath(data.public_path)
    )
      throw new BadRequestException(
        'Use lowercase letters, numbers and hyphens only, for example /green-acres-villa-v012',
      );
    if (
      scope === 'page' &&
      existing?.public_path &&
      data.public_path !== undefined &&
      data.public_path !== existing.public_path
    )
      throw new BadRequestException(
        'Core page paths are fixed. Use the redirect manager for URL changes',
      );
    if (
      (scope === 'property' || scope === 'project') &&
      'public_path' in data &&
      !data.public_path
    ) {
      const targetId = existing?.[`${scope}_id`];
      if (targetId) {
        const source = await this.one(
          `SELECT ${scope === 'project' ? 'canonical_slug' : 'slug'} AS path FROM ${scope === 'project' ? 'projects' : 'properties'} WHERE id=?`,
          [targetId],
          m,
        );
        if (source?.path) data.public_path = pathValue('/' + source.path);
      }
    }
    if (body.settings?.expired_redirect_path) {
      const destination = await this.resolve(
        body.settings.expired_redirect_path,
        false,
      );
      if (!destination || destination.gone || destination.scope !== 'listing')
        throw new BadRequestException(
          'Expired listings must redirect to an existing locality listing page',
        );
    }

    if (!existing) {
      data.config_key = key;
      data.scope = scope;
      data.created_by_crm_id = actor;
      if (scope === 'project' || scope === 'property') {
        const id = Number(key.split(':')[1]);
        if (
          !Number.isSafeInteger(id) ||
          id < 1 ||
          !(await this.one(
            `SELECT id FROM ${scope === 'project' ? 'projects' : 'properties'} WHERE id=?`,
            [id],
            m,
          ))
        )
          throw new NotFoundException('Inventory no longer exists');
        data[`${scope}_id`] = id;
        if (!data.public_path) {
          const source = await this.one(
            `SELECT ${scope === 'project' ? 'canonical_slug' : 'slug'} AS path FROM ${scope === 'project' ? 'projects' : 'properties'} WHERE id=?`,
            [id],
            m,
          );
          if (source?.path) data.public_path = pathValue('/' + source.path);
        }
      }
    }
    if (data.public_path) {
      const collision = await this.one(
        `SELECT config_key FROM seo_configs WHERE public_path=? AND config_key<>?`,
        [data.public_path, key],
        m,
      );
      const redirect = await this.one(
        'SELECT id FROM seo_redirects WHERE source_path=? AND is_active=1',
        [data.public_path],
        m,
      );
      if (collision || redirect)
        throw new ConflictException(
          'This URL already belongs to another page or redirect',
        );
      // A custom path must not shadow an inventory slug or fixed public route.
      for (const [table, column] of [
        ['properties', 'slug'],
        ['projects', 'canonical_slug'],
        ['projects', 'slug'],
      ]) {
        const found = await this.one(
          `SELECT id FROM ${table} WHERE ${column}=?`,
          [data.public_path.slice(1)],
          m,
        );
        if (
          found &&
          !(
            scope === 'property' &&
            table === 'properties' &&
            found.id === (existing?.property_id || data.property_id)
          ) &&
          !(
            scope === 'project' &&
            table === 'projects' &&
            found.id === (existing?.project_id || data.project_id)
          )
        )
          throw new ConflictException('URL is already used by inventory');
      }
      const reserved = [
        '/',
        '/projects',
        '/about-us',
        '/contact-us',
        '/services/liaisoning',
        '/services/property-management',
        '/services/financial-assistance',
        '/services/nri-property-investment',
        '/services/professional-brokerage-services',
        '/login',
        '/register',
        '/wishlist',
        '/post-property',
        '/robots.txt',
        '/llms.txt',
        '/sitemap.xml',
      ];
      if (scope !== 'page' && reserved.includes(data.public_path))
        throw new ConflictException('This is a reserved public route');
    }
    if (existing) {
      await m.query('INSERT INTO seo_config_versions (config_key,revision,snapshot,actor_id) VALUES (?,?,?,?)',
        [key, existing.revision, JSON.stringify({ config: existing }), actor]);
    }
    data.updated_by_crm_id = actor;
    try {
      const columns = Object.keys(data);
      if (existing)
        await m.query(
          `UPDATE seo_configs SET ${columns.map((c) => `\`${c}\`=?`).join(',')},revision=revision+1 WHERE id=?`,
          [...columns.map((c) => data[c]), existing.id],
        );
      else
        await m.query(
          `INSERT INTO seo_configs (${columns.map((c) => `\`${c}\``).join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
          columns.map((c) => data[c]),
        );
    } catch (e) {
      if ((e as any).code === 'ER_DUP_ENTRY')
        throw new ConflictException('SEO config or URL already exists');
      throw e;
    }
    const saved = hydrate(
      await this.one('SELECT * FROM seo_configs WHERE config_key=?', [key], m),
    );
    const previousPath =
      existing?.public_path ||
      (saved.property_id
        ? '/' +
          (
            await this.one(
              'SELECT slug FROM properties WHERE id=?',
              [saved.property_id],
              m,
            )
          )?.slug
        : saved.project_id
          ? '/' +
            (
              await this.one(
                'SELECT canonical_slug FROM projects WHERE id=?',
                [saved.project_id],
                m,
              )
            )?.canonical_slug
          : null);
    if (
      data.public_path &&
      previousPath &&
      previousPath !== data.public_path &&
      body.settings?.auto_redirect !== false
    )
      await this.persistRedirect(
        m,
        {
          source_path: previousPath,
          destination_path: data.public_path,
          reason: 'slug_change',
        },
        actor,
      );
    return saved;
  }

  async history(key: string) {
    return this.db.query('SELECT id,revision,actor_id,created_at,snapshot FROM seo_config_versions WHERE config_key=? ORDER BY id DESC LIMIT 30', [key]);
  }

  async restore(key: string, versionId: number, revision: number, actor: number) {
    const row = await this.one('SELECT snapshot FROM seo_config_versions WHERE config_key=? AND id=?', [key, versionId]);
    if (!row) throw new NotFoundException('SEO version not found');
    const snapshot = json<any>(row.snapshot, {});
    const current = await this.one('SELECT * FROM seo_configs WHERE config_key=?', [key]);
    if (!current) throw new NotFoundException('The configuration was removed; restore a version of an existing page');
    if (Number(revision) !== Number(current.revision)) throw new ConflictException('Reload before restoring this SEO');
    // Route identity belongs to the current record; only its editable fields are restored.
    const body = { ...snapshot.config, config_key: key, revision, public_path: current.public_path };
    return this.saveConfig(key, body, actor);
  }

  async redirects() {
    return this.db.query(
      'SELECT * FROM seo_redirects ORDER BY updated_at DESC',
    );
  }
  async saveRedirect(body: any, actor: number) {
    const saved = await this.db.transaction((m) => this.persistRedirect(m, body, actor));
    this.routingCache = undefined;
    this.listingCache.clear();
    this.resaleCache = undefined;
    return saved;
  }
  private async persistRedirect(m: EntityManager, body: any, actor: number) {
    const source = pathValue(body.source_path),
      dest = pathValue(body.destination_path);
    if (source === dest)
      throw new BadRequestException('Source and destination must differ');
    let path = dest;
    for (let i = 0; i < 100; i++) {
      if (path === source)
        throw new BadRequestException('This redirect creates a loop');
      const next = await this.one(
        'SELECT destination_path FROM seo_redirects WHERE source_path=? AND is_active=1',
        [path],
        m,
      );
      if (!next) break;
      path = next.destination_path;
      if (i === 99) throw new BadRequestException('Redirect chain is too long');
    }
    // Store the end of the chain, so every old URL reaches the live page in one hop.
    const final = path;
    const target = await this.resolve(dest, false);
    if (
      !target &&
      !(await this.one(
        'SELECT id FROM seo_configs WHERE public_path=?',
        [dest],
        m,
      ))
    )
      throw new BadRequestException(
        'Destination must be an existing public page',
      );
    await m.query(
      `INSERT INTO seo_redirects (source_path,destination_path,reason,is_active,created_by_crm_id,updated_by_crm_id)
      VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE destination_path=VALUES(destination_path),reason=VALUES(reason),is_active=VALUES(is_active),updated_by_crm_id=VALUES(updated_by_crm_id)`,
      [
        source,
        final,
        body.reason || 'manual',
        body.is_active === false || body.is_active === 0 ? 0 : 1,
        actor,
        actor,
      ],
    );
    await m.query(
      'UPDATE seo_redirects SET destination_path=? WHERE destination_path=? AND source_path<>?',
      [final, source, final],
    );
    return this.one(
      'SELECT * FROM seo_redirects WHERE source_path=?',
      [source],
      m,
    );
  }
  async removeRedirect(id: number) {
    await this.db.query('DELETE FROM seo_redirects WHERE id=?', [id]);
    this.routingCache = undefined;
    this.listingCache.clear();
    this.resaleCache = undefined;
    return { removed: true };
  }

  async routing() {
    if (this.routingCache && this.routingCache.expires > Date.now()) return this.routingCache.value;
    const [redirects, configs] = await Promise.all([
      this.db.query(
        'SELECT source_path AS source,destination_path AS destination FROM seo_redirects WHERE is_active=1',
      ),
      this.db
        .query(`SELECT c.public_path,c.scope,c.settings,p.status AS property_status,j.status AS project_status
        FROM seo_configs c LEFT JOIN properties p ON p.id=c.property_id LEFT JOIN projects j ON j.id=c.project_id
        WHERE c.public_path IS NOT NULL AND c.scope IN ('property','project')`),
    ]);
    const value = {
      redirects: collapseRedirects(redirects),
      inventory_paths: configs
        .filter((c: any) => ['property', 'project'].includes(c.scope))
        .map((c: any) => c.public_path),
      paths: configs
        .filter((c: any) => c.public_path.split('/').filter(Boolean).length > 1)
        .map((c: any) => c.public_path),
    };
    this.routingCache = { expires: Date.now() + 5000, value };
    return value;
  }

  async technical() {
    return hydrate(
      await this.one(
        "SELECT * FROM seo_configs WHERE config_key='technical:site'",
      ),
    );
  }
  /** One IndexNow ping for many URLs (bulk URL moves). */
  private async notifyIndexingBatch(paths: string[]) {
    if (!paths.length || !process.env.INDEXNOW_KEY) return;
    for (let i = 0; i < paths.length; i += 10000) {
      try {
        const response = await fetch('https://api.indexnow.org/indexnow', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            host: new URL(SITE).host,
            key: process.env.INDEXNOW_KEY,
            keyLocation: SITE + '/indexnow-key.txt',
            urlList: paths.slice(i, i + 10000).map((path) => SITE + path),
          }),
          signal: AbortSignal.timeout(15000),
        });
        if (!response.ok)
          console.warn('[SEO] IndexNow returned', response.status);
      } catch {
        console.warn('[SEO] IndexNow unavailable');
      }
    }
  }

  private async notifyIndexing(config: any) {
    // Dynamic, uncached sitemaps reflect this save immediately. IndexNow is
    // optional; a failed ping does not roll back an SEO save.
    if (!config.priority_indexing || !process.env.INDEXNOW_KEY) return;
    const path = config.public_path;
    if (!path) return;
    try {
      const response = await fetch('https://api.indexnow.org/indexnow', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          host: new URL(SITE).host,
          key: process.env.INDEXNOW_KEY,
          keyLocation: SITE + '/indexnow-key.txt',
          urlList: [SITE + path],
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok)
        console.warn('[SEO] IndexNow returned', response.status);
    } catch {
      console.warn('[SEO] IndexNow unavailable');
    }
  }

  async inferRule(path: string) {
    const match = path.slice(1).match(INFER_RULE_PATTERN);
    if (!match) return null;
    const renting = match[3] === 'rent';
    // Use hubs (office-spaces-for-rent-in-…) are rent-only and take no BHK prefix.
    const useHub = renting && !match[1] ? rentUseHub(match[2]) : null;
    if (useHub && useHub.slug !== match[2]) return null;
    const type = useHub
      ? useHub.types.length === 1
        ? useHub.types[0]
        : ''
      : match[2] === 'properties'
        ? ''
        : Object.entries(TYPE_SLUGS).find(([, value]) => value === match[2])?.[0];
    if (type === undefined) return null;
    const resale = match[3] === 'resale';
    if (resale && type && !RESALE_TYPES.includes(type)) return null;
    // Resale takes any size step of its type; sale/rent keep the plain "N-bhk" prefix.
    const sizeStep = resale && match[1] ? findSizeStep(type, match[1]) : null;
    if (resale && match[1] && !sizeStep) return null;
    const bhk = !resale && match[1] ? match[1].match(/^(\d+)-bhk$/) : null;
    if (!resale && match[1] && !bhk) return null;
    const cities = await this.db.query(
      'SELECT id,city_name FROM cities WHERE is_active=1',
    );
    const city = cities.find(
      (c: any) =>
        match[4] === slug(c.city_name) ||
        match[4].endsWith('-' + slug(c.city_name)),
    );
    if (!city) return null;
    const locSlug =
      match[4] === slug(city.city_name)
        ? ''
        : match[4].slice(0, -slug(city.city_name).length - 1);
    const sublocations = locSlug
      ? await this.db.query(
          'SELECT id,locality_name FROM sublocations WHERE city_id=? AND is_active=1',
          [city.id],
        )
      : [];
    // The clean name first ("medavakkam"), then the name as stored ("medavakkam-chennai").
    const sub =
      sublocations.find((s: any) => slug(s.locality_name) === locSlug && slug(localityLabel(s.locality_name, city.city_name)) === locSlug) ??
      sublocations.find((s: any) => slug(localityLabel(s.locality_name, city.city_name)) === locSlug) ??
      sublocations.find((s: any) => slug(s.locality_name) === locSlug);
    // Rent pages also take a road zone ("avinashi-road"); a locality with the
    // same name shares the page.
    let road = renting && locSlug ? roadFromSlug(locSlug) : null;
    // Any "…-road" parses as a road: only roads with rent listings get a page.
    if (road && !sub) {
      const roads = roadVariants(road.slug);
      const known = await this.db.query(
        `SELECT 1 FROM properties p WHERE ${LIVE_PROPERTY} AND p.listing_type='Rent' AND LOWER(p.city)=LOWER(?) AND ${roadSql('p.road_name')} IN (${roads.map(() => '?').join(',')}) LIMIT 1`,
        [city.city_name, ...roads],
      );
      if (!known.length) road = null;
    }
    if (locSlug && !sub && !road) return null;
    return {
      inventory_kind: 'property',
      transaction_intent: resale ? 'resale' : match[3] === 'rent' ? 'rent' : 'buy',
      property_type: type || null,
      city_id: city.id,
      city_name: city.city_name,
      sublocation_id: sub?.id || null,
      locality_name: sub
        ? localityLabel(sub.locality_name, city.city_name)
        : (road?.label ?? null),
      ...(road ? { road_slug: road.slug } : {}),
      ...(useHub ? { property_use: useHub.use } : {}),
      bedrooms: bhk ? Number(bhk[1]) : sizeStep?.bedrooms ?? null,
      size_step: sizeStep,
      minimum_active_listings: minListings(renting),
    };
  }

  /**
   * What a listing page shows, as facts for listingCopy(). Property pages also show the
   * matching projects (e.g. 77 apartment projects in Chennai with no resale flats); resale
   * pages and road/use hubs list properties only.
   */
  async listingFacts(rule: any): Promise<{ facts: ListingFacts; data: any; types: string[] }> {
    const data = await this.matchingInventory(rule);
    const projects =
      rule.inventory_kind !== 'project' &&
      rule.transaction_intent !== 'resale' &&
      !isHubRule(rule)
        ? await this.matchingInventory({
            ...rule,
            inventory_kind: 'project',
            project_type: rule.property_type || null,
          })
        : null;
    const both = [data, ...(projects ? [projects] : [])];
    const prices = both.flatMap((d) => [d.stats.min_price, d.stats.max_price]).filter((n) => Number(n) > 0).map(Number);
    const sqftSamples = both.reduce((n, d) => n + d.stats.price_sqft_sample_count, 0);
    const city = rule.city_name;
    const byLocality = new Map<string, number>();
    const byBedrooms = new Map<number, number>();
    for (const d of both)
      for (const row of d.items) {
        const name = row.locality_name ? displayName(localityLabel(String(row.locality_name), city)) : '';
        if (name && slug(name) !== slug(city)) byLocality.set(name, (byLocality.get(name) || 0) + 1);
      }
    for (const row of data.items)
      if (Number(row.bedrooms) > 0)
        byBedrooms.set(Number(row.bedrooms), (byBedrooms.get(Number(row.bedrooms)) || 0) + 1);
    const typeKey = rule.property_type || rule.project_type || '';
    return {
      data,
      types: [...new Set(both.flatMap((d) => d.items.map((row: any) => String(row.type || ''))).filter(Boolean))],
      facts: {
        intent: rule.transaction_intent,
        typeLabel: rentUseHub(rule.property_use)?.label || TYPE_LABELS[typeKey] || 'Properties',
        size: rule.size_step?.label ?? (rule.bedrooms ? `${Number(rule.bedrooms)} BHK` : ''),
        locality: rule.locality_name ? displayName(rule.locality_name) : '',
        city,
        isRoad: Boolean(rule.road_slug && !rule.sublocation_id),
        total: both.reduce((n, d) => n + d.stats.total, 0),
        projects: projects?.stats.total || 0,
        minPrice: prices.length ? Math.min(...prices) : null,
        maxPrice: prices.length ? Math.max(...prices) : null,
        pricedCount: both.reduce((n, d) => n + d.stats.priced_count, 0),
        avgPriceSqft: sqftSamples
          ? both.reduce((sum, d) => sum + (d.stats.average_price_sqft || 0) * d.stats.price_sqft_sample_count, 0) / sqftSamples
          : null,
        sqftSamples,
        bhkMix: [...byBedrooms]
          .map(([bedrooms, total]) => ({ bedrooms, total }))
          .sort((a, b) => b.total - a.total || a.bedrooms - b.bedrooms),
        topLocalities: rule.locality_name
          ? []
          : [...byLocality]
              .map(([name, total]) => ({ name, total }))
              .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))
              .slice(0, 5),
      },
    };
  }

  private async matchingInventory(rule: any) {
    const args: any[] = [];
    let sql: string;
    // Prices below these are data-entry errors (₹53 sale, ₹500 rent), not
    // listings: they stay out of the price range and averages.
    const floor = rule.transaction_intent === 'rent' ? 1000 : 100000;
    // Above these a ₹/sq.ft is a wrong area or price (₹2 Cr for "200 sq.ft"):
    // it stays out of the average.
    const sqftCeiling = rule.transaction_intent === 'rent' ? 1000 : 50000;
    if (rule.inventory_kind === 'project') {
      const mode = rule.transaction_intent === 'rent' ? 'rent' : 'sale';
      const priceColumn = mode === 'rent' ? 'monthly_rent' : 'price';
      const unitWhere = `u.project_id=p.id AND (u.status='available' OR p.status='booked') AND u.listing_mode='${mode}'${rule.bedrooms ? ` AND u.bedrooms=${Number(rule.bedrooms)}` : ''}`;
      const where = [
        "p.status IN ('published','booked')",
        'LOWER(p.city)=LOWER(?)',
        `EXISTS(SELECT 1 FROM project_units u WHERE ${unitWhere})`,
      ];
      args.push(rule.city_name);
      if (rule.locality_name) {
        // Some projects store the locality as "Medavakkam, Chennai".
        where.push(
          "LOWER(TRIM(TRAILING ',' FROM TRIM(p.sublocation))) IN (LOWER(?), LOWER(CONCAT(?, ', ', p.city)))",
        );
        args.push(rule.locality_name, rule.locality_name);
      }
      if (rule.project_type) {
        where.push('p.project_type=?');
        args.push(rule.project_type);
      }
      sql = `SELECT p.id,p.name AS title,TRIM(LEADING '/' FROM COALESCE(c.public_path,p.canonical_slug)) AS slug,p.project_type AS type,
        (SELECT MIN(u.${priceColumn}) FROM project_units u WHERE ${unitWhere} AND u.${priceColumn}>=${floor}) AS price,
        (SELECT MAX(u.${priceColumn}) FROM project_units u WHERE ${unitWhere} AND u.${priceColumn}>=${floor}) AS max_price,
        (SELECT AVG(u.${priceColumn}/NULLIF(COALESCE(u.builtup_area_sqft,u.carpet_area_sqft,u.plot_area_sqft),0)) FROM project_units u WHERE ${unitWhere} AND u.${priceColumn}>=${floor}) AS price_sqft,NULL AS area_sqft,p.sublocation AS locality_name,p.cover_image_url AS image_url,p.updated_at FROM projects p LEFT JOIN seo_configs c ON c.project_id=p.id WHERE ${where.join(' AND ')}`;
    } else {
      const where = [
        LIVE_PROPERTY,
        `(${intentWhere(rule.transaction_intent)})`,
        'LOWER(p.city)=LOWER(?)',
      ];
      args.push(rule.city_name);
      if (rule.property_type) {
        where.push('p.property_type=?');
        args.push(rule.property_type);
      }
      const place: string[] = [];
      if (rule.sublocation_id) {
        place.push(
          'EXISTS(SELECT 1 FROM property_locations pl WHERE pl.property_id=p.id AND pl.location_id=?)',
        );
        args.push(rule.sublocation_id);
      }
      if (rule.road_slug) {
        const roads = roadVariants(rule.road_slug);
        place.push(
          `${roadSql('p.road_name')} IN (${roads.map(() => '?').join(',')})`,
        );
        args.push(...roads);
      }
      if (place.length) where.push(`(${place.join(' OR ')})`);
      const useHub = rentUseHub(rule.property_use);
      if (useHub) {
        where.push(
          `p.property_type IN (${useHub.types.map(() => '?').join(',')}) AND LOWER(COALESCE(d.property_use,'')) REGEXP ?`,
        );
        args.push(...useHub.types, useHub.pattern);
      }
      if (rule.bedrooms) {
        where.push(
          // Like the grid: resale "4-bhk" is 4 and above ("4+"), sale and rent "N-bhk" exact.
          Number(rule.bedrooms) === 4 && rule.transaction_intent === 'resale'
            ? 'd.bedrooms>=?'
            : 'd.bedrooms=?',
        );
        args.push(rule.bedrooms);
      }
      if (rule.size_step && rule.size_step.kind !== 'bhk') {
        const area = normalisedAreaSql(
          ['farmland', 'plot'].includes(rule.property_type) ? 'land' : 'built',
          {
            plotArea: 'd.plot_area',
            areaSqft: 'd.area_sqft',
            superBuiltUp: 'd.super_built_up_area',
            carpet: 'd.carpet_area',
            areaUnit: 'd.area_unit',
            plotSizeCents: 'd.plot_size_cents',
          },
        );
        const size = sizeStepSql(rule.size_step, area, 'd.bedrooms');
        where.push(`(${size.sql})`);
        args.push(...size.params);
      }
      sql = `SELECT p.id,p.title,TRIM(LEADING '/' FROM COALESCE(c.public_path,p.slug)) AS slug,p.property_type AS type,p.price,p.price AS max_price,d.area_sqft,d.bedrooms,p.updated_at,
        (SELECT MIN(s.locality_name) FROM property_locations pl JOIN sublocations s ON s.id=pl.location_id WHERE pl.property_id=p.id) AS locality_name,
        (SELECT i.image_url FROM property_images i WHERE i.property_id=p.id ORDER BY i.is_primary DESC,i.id LIMIT 1) AS image_url
        FROM properties p LEFT JOIN property_details d ON d.property_id=p.id LEFT JOIN seo_configs c ON c.property_id=p.id WHERE ${where.join(' AND ')}`;
    }
    const items = await this.db.query(sql, args);
    const plausible = (n: number) => Number.isFinite(n) && n >= floor;
    const prices = items.map((p: any) => Number(p.price)).filter(plausible);
    const maxPrices = items.map((p: any) => Number(p.max_price)).filter(plausible);
    const ratios = items
      .map((p: any) =>
        rule.inventory_kind === 'project'
          ? Number(p.price_sqft)
          : usableArea(p.area_sqft, p.type) !== null && plausible(Number(p.price))
            ? Number(p.price) / Number(p.area_sqft)
            : 0,
      )
      .filter((value: number) => Number.isFinite(value) && value > 0 && value <= sqftCeiling);
    return {
      items,
      stats: {
        total: items.length,
        min_price: prices.length ? Math.min(...prices) : null,
        max_price: maxPrices.length ? Math.max(...maxPrices) : null,
        average_price_sqft: ratios.length
          ? Math.round(
              ratios.reduce((a: number, b: number) => a + b, 0) / ratios.length,
            )
          : null,
        priced_count: prices.length,
        price_sqft_sample_count: ratios.length,
        intent: rule.transaction_intent,
      },
    };
  }

  /**
   * Old-website URLs end in the old listing code (e.g. "...-1193-sq-ft-ap137"). Properties
   * imported from that site keep it in legacy_source_id, so an unknown path ending in a code
   * moves to the property's current page. Only reached when nothing else matched the path.
   */
  async legacyRedirect(path: string): Promise<string | null> {
    const code = path.match(/^\/[^/]+-([a-z]{1,3}\d+)$/i)?.[1];
    if (!code) return null;
    const row = await this.one(
      `SELECT p.slug, c.public_path FROM properties p LEFT JOIN seo_configs c ON c.property_id=p.id
       WHERE p.legacy_source_id=? AND p.approval_status='Approved' AND p.slug IS NOT NULL AND p.slug<>'' LIMIT 1`,
      [code.toUpperCase()],
    );
    if (!row) return null;
    const destination = row.public_path || '/' + row.slug;
    return destination === path ? null : destination;
  }

  async resolve(rawPath: string, includeRedirect = true): Promise<any> {
    const key = `${includeRedirect ? 1 : 0}:${pathValue(rawPath)}`;
    const hit = this.listingCache.get(key);
    if (hit && hit.expires > Date.now()) return hit.value;
    const value = await this.resolveUncached(rawPath, includeRedirect);
    if (value?.scope === 'listing') {
      if (this.listingCache.size >= SeoEngineService.LISTING_CACHE_MAX)
        this.listingCache.delete(this.listingCache.keys().next().value as string);
      this.listingCache.set(key, { expires: Date.now() + 60_000, value });
    }
    return value;
  }

  private async resolveUncached(rawPath: string, includeRedirect: boolean): Promise<any> {
    const path = pathValue(rawPath);
    if (includeRedirect) {
      const redirect = await this.one(
        'SELECT destination_path FROM seo_redirects WHERE source_path=? AND is_active=1',
        [path],
      );
      if (redirect) {
        let destination = redirect.destination_path;
        const seen = new Set([path]);
        for (let i = 0; i < 10 && !seen.has(destination); i++) {
          seen.add(destination);
          const next = await this.one(
            'SELECT destination_path FROM seo_redirects WHERE source_path=? AND is_active=1',
            [destination],
          );
          if (!next) break;
          destination = next.destination_path;
        }
        return { redirect: destination };
      }
    }
    if (PROJECT_STATUS_PATH.test(path)) {
      const page = (await this.projectStatusPages()).get(path);
      if (!page) throw new NotFoundException('No such project status page');
      return page.snapshot;
    }
    let config = hydrate(
      await this.one('SELECT * FROM seo_configs WHERE public_path=?', [path]),
    );
    // Listing pages are automatic: a stray hand-made listing row is ignored.
    if (config?.scope === 'listing') config = null;
    let target: any = null,
      scope = config?.scope;
    if (scope === 'property')
      target = config.property_id
        ? await this.one('SELECT * FROM properties WHERE id=?', [
            config.property_id,
          ])
        : null;
    if (scope === 'project')
      target = config.project_id
        ? await this.one(
            "SELECT *,DATE_FORMAT(possession_date,'%Y-%m-%d') AS seo_possession_date FROM projects WHERE id=?",
            [config.project_id],
          )
        : null;
    if (!config) {
      target = await this.one('SELECT * FROM properties WHERE slug=?', [
        path.slice(1),
      ]);
      if (target) {
        scope = 'property';
        config = hydrate(
          await this.one('SELECT * FROM seo_configs WHERE property_id=?', [
            target.id,
          ]),
        );
      } else {
        target = await this.one(
          "SELECT *,DATE_FORMAT(possession_date,'%Y-%m-%d') AS seo_possession_date FROM projects WHERE canonical_slug=? OR slug=?",
          [path.slice(1), path.slice(1)],
        );
        if (target) {
          scope = 'project';
          config = hydrate(
            await this.one('SELECT * FROM seo_configs WHERE project_id=?', [
              target.id,
            ]),
          );
        }
      }
    }
    if (scope === 'property' && target && String(target.approval_status).toLowerCase() !== 'approved')
      return { gone: true, scope, robots_index: false };
    if (scope === 'project' && target?.status === 'draft')
      return { gone: true, scope, robots_index: false };
    if ((scope === 'property' || scope === 'project') && !target)
      return { gone: true, scope, robots_index: false };
    let rule: any = null;
    if (!scope) {
      const inferred = await this.inferRule(path);
      if (inferred) {
        scope = 'listing';
        rule = inferred;
      }
    }
    if (!scope) {
      const match = path.match(
        /^(.*)\/(floor-plans|floor-plan|photos|amenities|locality)$/,
      );
      if (match && match[1]) {
        const root = await this.resolve(match[1], includeRedirect);
        if (root?.redirect) return { redirect: root.redirect + '/' + match[2] };
        if (root && !root.gone && ['project', 'property'].includes(root.scope))
          return this.resolveSection(root, match[2]);
      }
      if (includeRedirect) {
        const moved = await this.legacyRedirect(path);
        if (moved) return { redirect: moved };
      }
      return null;
    }
    if (['technical', 'template'].includes(scope)) return null;
    const sourcePath = target
      ? '/' + (target.canonical_slug || target.slug)
      : path;
    const publicPath = config?.public_path || sourcePath;
    if (
      includeRedirect &&
      publicPath !== path &&
      config?.settings?.auto_redirect !== false
    )
      return { redirect: publicPath };
    // Dates and old SEO lifecycle policies never control inventory availability.
    const offMarket = Boolean(target && (scope === 'property'
      ? target.status !== 'available' : scope === 'project' && target.status !== 'published'));
    let data: any = {},
      intent = 'buy',
      type = '',
      locality = '',
      extra: any = {};
    let copy: ReturnType<typeof listingCopy> | null = null;
    let listingIndexable = true;
    let singleTypePath: string | null = null;
    if (scope === 'listing' && rule) {
      const gathered = await this.listingFacts(rule);
      data = gathered.data;
      copy = listingCopy(gathered.facts);
      singleTypePath = singleTypeListingPath(path, rule, gathered.types);
      const sizePage = Boolean(rule.bedrooms || rule.size_step);
      // A size page listing exactly what its parent lists duplicates it.
      const parentTotal = sizePage
        ? (await this.listingFacts({ ...rule, bedrooms: null, size_step: null })).facts.total
        : Infinity;
      listingIndexable =
        gathered.facts.total >= rule.minimum_active_listings &&
        gathered.facts.total < parentTotal;
      intent = rule.transaction_intent;
      type = rule.property_type || rule.project_type || 'properties';
      locality = rule.locality_name || '';
    }
    if (target) {
      intent =
        scope === 'property' && target.listing_type === 'Rent' ? 'rent' : 'buy';
      type = target.property_type || target.project_type;
      if (scope === 'property') {
        extra =
          (await this.one(
            `SELECT d.*,s.locality_name,pl.latitude,pl.longitude,pl.pincode,pl.landmark FROM properties p LEFT JOIN property_details d ON d.property_id=p.id LEFT JOIN property_locations pl ON pl.property_id=p.id LEFT JOIN sublocations s ON s.id=pl.location_id WHERE p.id=? ORDER BY s.id LIMIT 1`,
            [target.id],
          )) || {};
        locality = extra.locality_name || '';
      } else locality = target.sublocation || '';
    }
    if (scope === 'property' && intent === 'rent')
      config = urlOnlyConfig(config);
    const defaults =
      scope === 'project' && target
        ? await this.one(
            "SELECT MIN(price) AS lowPrice,MAX(price) AS highPrice,GROUP_CONCAT(DISTINCT bedrooms ORDER BY bedrooms) AS bedrooms FROM project_units WHERE project_id=? AND status='available' AND price>0",
            [target.id],
          )
        : {};
    const builder =
      scope === 'project' && target?.builder_id
        ? await this.one('SELECT name FROM builders WHERE id=?', [
            target.builder_id,
          ])
        : null;
    const builderName =
      builder?.name ||
      (target?.builder_name && target.builder_name !== target?.name
        ? target.builder_name
        : '');
    const typeSchema: Record<string, string> = {
      apartment: 'Apartment',
      villa: 'SingleFamilyResidence',
      individual_portion: 'House',
      portion: 'House',
      plot: 'Landform',
      farmland: 'Landform',
      commercial: 'Place',
      industrial: 'Place',
      coworking: 'Place',
    };
    const entity = entityFields({
      sub_locality_override: displayName(locality),
      pincode: extra.pincode || target?.pincode || '',
      builder_name: builderName,
      rera_number: target?.rera_number || '',
      approval_authority: target?.approvals || '',
      low_price: defaults?.lowPrice || target?.price || '',
      high_price: defaults?.highPrice || target?.price || '',
      price_override: target?.price || '',
      price_per_sqft:
        usableArea(extra.area_sqft, type) !== null && Number(target?.price) > 0
          ? Math.round(Number(target.price) / Number(extra.area_sqft))
          : '',
      unit_configurations: defaults?.bedrooms
        ? `${String(defaults.bedrooms).split(',').join(', ')} BHK ${TYPE_LABELS[type] || ''}`
        : '',
      total_units: target?.total_units || '',
      total_area_acres:
        Number(target?.project_area_sqft) > 0
          ? Number((Number(target.project_area_sqft) / 43560).toFixed(4))
          : '',
      possession_status:
        target?.possession_status || extra.possession_status || '',
      possession_date: target?.seo_possession_date || '',
      latitude: extra.latitude ?? target?.latitude ?? '',
      longitude: extra.longitude ?? target?.longitude ?? '',
      builtup_area_sqft: usableArea(extra.built_up_area || extra.area_sqft, type) || '',
      plot_area: extra.plot_area
        ? {
            value: Number(extra.plot_area),
            unit: /cent/i.test(extra.area_unit)
              ? 'Cent'
              : /acre/i.test(extra.area_unit)
                ? 'Acre'
                : 'Sq.Ft',
          }
        : extra.plot_size_cents
          ? { value: Number(extra.plot_size_cents), unit: 'Cent' }
          : undefined,
      bhk_config: extra.bedrooms ? `${extra.bedrooms} BHK` : '',
      approval_status: target?.approvals || '',
      furnishing_status:
        extra.furnishing_status ||
        (extra.furnished === true || extra.furnished === 1 ? 'Furnished' : ''),
      facing_direction: extra.property_facing || '',
      commercial_specs: ['commercial', 'industrial', 'coworking'].includes(type)
        ? Object.fromEntries(
            Object.entries({
              power_load: extra.power_supply_2 || extra.power_supply_3,
              ceiling_height_ft: extra.ceiling_height_ft,
              zoning: extra.suitable_for,
            }).filter(([, v]) => v != null && v !== ''),
          )
        : undefined,
      land_specs: ['plot', 'farmland'].includes(type)
        ? Object.fromEntries(
            Object.entries({
              water_source: extra.water_supply,
              road_width: extra.road_width,
              fencing: extra.boundary_wall === 1 ? 'Boundary wall' : undefined,
            }).filter(([, v]) => v != null && v !== ''),
          )
        : undefined,
      ...Object.fromEntries(
        Object.entries(
          entityFields(
            ['project', 'property'].includes(scope)
              ? {}
              : config?.settings?.entity || {},
          ),
        ).filter(([, v]) => v !== undefined && v !== null && v !== ''),
      ),
      transaction_display: intent === 'rent' ? 'Rent' : 'Sale',
      property_type_schema: typeSchema[type] || 'Place',
    });
    const city = target?.city || rule?.city_name || 'Coimbatore';
    // Localities stored with their city ("Devanahalli, Bangalore") printed
    // "Devanahalli, Bangalore, Bangalore" through {Location}.
    locality = entity.locality || locality;
    if (locality) locality = localityLabel(locality, city);
    if (locality && slug(locality) === slug(city)) locality = '';
    // Rent listing titles are often the owner's name; templates use a
    // privacy-safe name built from the listing instead.
    const rentName =
      scope === 'property' && intent === 'rent' && target
        ? rentDisplayName({
            id: Number(target.id),
            propertyType: type,
            title: target.title,
            ownerName: target.owner_name,
            projectName: target.project_name,
            bedrooms: extra.bedrooms,
            areaSqft:
              Number(extra.built_up_area) ||
              Number(extra.area_sqft) ||
              Number(extra.carpet_area) ||
              Number(extra.super_built_up_area),
            areaUnit: extra.area_unit,
            propertyUse: extra.property_use,
          })
        : '';
    const variables: any = {
      BHK:
        scope === 'property' && entity.bhk_config
          ? entity.bhk_config
          : extra.bedrooms
            ? `${extra.bedrooms} BHK`
            : defaults?.bedrooms
              ? `${String(defaults.bedrooms).split(',').join(', ')} BHK`
              : '',
      SqFt:
        usableArea(entity.builtup_area_sqft || extra.area_sqft, type) !== null
          ? Number(entity.builtup_area_sqft || extra.area_sqft).toLocaleString(
              'en-IN',
              {
                maximumFractionDigits: 2,
                useGrouping: false,
              },
            )
          : '',
      Property_Type:
        scope === 'property'
          ? SINGULAR_TYPES[type] || 'Property'
          : rentUseHub(rule?.property_use)?.label ||
            TYPE_LABELS[type] ||
            'Properties',
      Project_Type: TYPE_LABELS[type] || 'Properties',
      Transaction_Type:
        intent === 'resale' ? 'Resale' : intent === 'rent' ? 'Rent' : 'Sale',
      Size:
        scope !== 'listing'
          ? ''
          : rule?.size_step?.label ??
            (rule?.bedrooms ? `${Number(rule.bedrooms)} BHK` : ''),
      Sub_Locality: locality || city,
      City: city,
      Location: locality ? `${locality}, ${city}` : city,
      Price: priceLabel(entity.price_override || target?.price),
      Min_Price: priceLabel(entity.lowPrice),
      Max_Price: priceLabel(entity.highPrice),
      Builder_Name: entity.builder_name,
      RERA_ID: entity.rera_number,
      Index: 1,
      Project_Name: target?.name || '',
      Property_Name: rentName || target?.title || target?.name || '',
      Builder: entity.builder_entity_name,
    };
    // Use hubs read {Property_Type} ("Warehouses"): the commercial template
    // has it, the all-types one says "Properties".
    const templateType =
      scope === 'listing' && rule?.property_use ? 'commercial' : type;
    // Listing pages take their text from listingCopy(), never a template.
    const template =
      scope === 'listing'
        ? null
        : hydrate(
            await this.one('SELECT * FROM seo_configs WHERE config_key=?', [
              `template:${scope}:${templateType}:${intent}`,
            ]),
          );
    const resolved: any = {
      scope,
      path: publicPath,
      source_path: sourcePath,
      target_id: target?.id,
      config_key: config?.config_key,
      meta_title:
        copy?.meta_title ||
        config?.meta_title ||
        renderTitleTemplate(template?.meta_title, variables) ||
        target?.name ||
        target?.title ||
        (scope === 'page' ? '' : 'Majestan Realty'),
      meta_description:
        copy?.meta_description ||
        config?.meta_description ||
        renderTemplate(template?.meta_description, variables),
      h1:
        copy?.h1 ||
        config?.h1 ||
        renderTemplate(template?.h1, variables) ||
        target?.title ||
        target?.name,
      h2: config?.h2 || '',
      // Public name for rent listings (frontend shows it instead of the title).
      ...(rentName ? { display_name: rentName } : {}),
      // "Properties in X" listing only one type duplicates that type's page.
      ...(singleTypePath
        ? {
            canonical_type: 'parent',
            parent_path: singleTypePath,
            canonical_url: SITE + singleTypePath,
          }
        : {
            canonical_type: config?.canonical_type || 'self',
            canonical_url: resolveCanonical(
              config?.canonical_type,
              config?.canonical_url,
              publicPath,
              undefined,
              SITE,
            ),
          }),
      og_title: config?.og_title,
      og_description: config?.og_description,
      og_image_url:
        scope === 'project'
          ? await this.defaultSocialImage(scope, target)
          : config?.og_image_url ||
            (await this.defaultSocialImage(scope, target)),
      robots_index: config ? Boolean(config.robots_index) : true,
      robots_follow: config ? Boolean(config.robots_follow) : true,
      highlights: config?.highlights || [],
      faqs: config?.faqs || [],
      image_alt_overrides: config?.image_alt_overrides || {},
      schema_overrides: config?.schema_overrides || {},
      section_seo: Object.fromEntries(
        Object.entries(
          this.mergeSections(scope, template?.section_seo, config?.section_seo),
        ).map(([key, value]: [string, any]) => [
          key,
          Object.fromEntries(
            Object.entries(value).map(([field, text]) => [
              field,
              typeof text === 'string'
                ? SECTION_TEXT_FIELDS.includes(field)
                  ? decodeSeoEntities(renderTemplate(text, variables))
                  : renderTemplate(text, variables)
                : text,
            ]),
          ),
        ]),
      ),
      variables,
      entity,
      settings: { ...config?.settings },
      ...data,
      rule,
    };
    for (const [key, child] of Object.entries(resolved.section_seo) as [
      string,
      any,
    ][]) {
      child.canonical_type = child.canonical_type || 'self';
      child.canonical_url = resolveCanonical(
        child.canonical_type,
        child.canonical_url,
        publicPath + '/' + key.replaceAll('_', '-'),
        publicPath,
        SITE,
      );
    }
    const defaultSummary = target
      ? `${variables.Property_Name || variables.Project_Name} is ${variables.BHK ? 'a ' + variables.BHK + ' ' : 'a '}${(SINGULAR_TYPES[type] || 'property').toLowerCase()} ${scope === 'project' ? 'project ' : ''}in ${variables.Location}.${Number(entity.price_override) > 0 ? ` The ${offMarket ? 'recorded price was' : intent === 'rent' ? 'monthly rent is' : 'asking price is'} ${priceLabel(entity.price_override)}.` : ''}`
      : '';
    resolved.settings.ai_summary =
      config?.settings?.ai_summary || defaultSummary;
    resolved.ai_summary = resolved.settings.ai_summary;
    resolved.focus_keyword = config?.settings?.focus_keyword || '';
    resolved.secondary_keywords = config?.settings?.secondary_keywords || [];
    for (const key of ['expired_redirect_policy', 'expired_redirect_path', 'redirect_target_path'])
      delete resolved.settings[key];
    resolved.off_market = offMarket;
    resolved.image_alts = imageFields(config?.image_alt_overrides);
    resolved.image_alt_overrides = Object.fromEntries(
      Object.entries(resolved.image_alts).map(([key, value]: [string, any]) => [
        key,
        value.alt_text || '',
      ]),
    );
    resolved.image_alt_template =
      config?.settings?.image_alt_template ||
      template?.settings?.image_alt_template ||
      '{Property_Name} - {BHK} {Property_Type} in {Sub_Locality}, {City} - View {Index}';
    const crmLandmarks =
      scope === 'project'
        ? json<any[]>(target?.nearby_categories, [])
            .flatMap((category) =>
              (category.places || [])
                .filter(
                  (place: any) =>
                    typeof place.name === 'string' && place.name.trim(),
                )
                .map((place: any) => {
                  const match = String(place.distance || '').match(
                    /([0-9]+(?:\.[0-9]+)?)\s*(km|m)\b/i,
                  );
                  return {
                    name: place.name,
                    ...(category.title ? { category: category.title } : {}),
                    ...(match
                      ? {
                          distance_km:
                            Number(match[1]) /
                            (match[2].toLowerCase() === 'm' ? 1000 : 1),
                        }
                      : {}),
                  };
                }),
            )
            .slice(0, 50)
        : extra.landmark
          ? [{ name: extra.landmark }]
          : [];
    resolved.nearby_landmarks =
      config?.settings?.nearby_landmarks || crmLandmarks;
    resolved.settings.nearby_landmarks = resolved.nearby_landmarks;
    resolved.intro_content = config?.settings?.intro_content || '';
    resolved.bottom_content = config?.settings?.bottom_content || '';
    resolved.custom_schema_json = resolved.schema_overrides;
    resolved.key_highlights = resolved.highlights;
    if (target && offMarket) {
      resolved.target_snapshot = Object.fromEntries(
        [
          'id',
          'title',
          'name',
          'slug',
          'canonical_slug',
          'property_type',
          'project_type',
          'city',
          'state',
          'description',
          'status',
          'listing_type',
          'price',
          'sublocation',
          'cover_image_url',
          'rera_number',
          'builder_name',
          'possession_status',
          'possession_date',
        ]
          .filter((k) => target[k] != null)
          .map((k) => [k, target[k]]),
      );
      const image = await this.defaultSocialImage(scope, target);
      resolved.media = await this.inventoryMedia(scope, target, config || {});
      resolved.target_snapshot.media = resolved.media;
      if (!resolved.media.length && image)
        resolved.media = [{ image_url: image, key: 'primary', kind: 'Photo' }];
    }
    if (scope === 'listing') {
      resolved.show_live_market_snapshot = true;
      resolved.robots_index = listingIndexable;
      resolved.intro_content = copy?.intro || '';
      resolved.bottom_content = '';
      resolved.faqs = copy?.faqs || [];
    }
    if (target && !resolved.faqs.length)
      resolved.faqs = await this.db.query(
        `SELECT question,answer FROM ${scope === 'project' ? 'project_faqs' : 'property_faqs'} WHERE ${scope}_id=? AND section='overview' ORDER BY sort_order,id`,
        [target.id],
      );
    if (scope === 'project' && target) {
      const offers = await this.one(
        "SELECT MIN(price) AS low_price,MAX(price) AS high_price,COUNT(*) AS offer_count FROM project_units WHERE project_id=? AND status='available' AND price>0",
        [target.id],
      );
      if (offers?.offer_count) resolved.project_offers = offers;
    }
    if (scope === 'property' && extra.latitude && extra.longitude)
      resolved.geo = {
        latitude: Number(extra.latitude),
        longitude: Number(extra.longitude),
      };
    if (entity.latitude !== '' && entity.longitude !== '')
      resolved.geo = {
        latitude: Number(entity.latitude),
        longitude: Number(entity.longitude),
      };
    for (const field of ['meta_title', 'meta_description', 'h1', 'h2', 'og_title', 'og_description'])
      if (resolved[field]) resolved[field] = cleanSeoText(resolved[field], city);
    resolved.json_ld = this.structuredData(resolved, target);
    return resolved;
  }

  private structuredData(seo: any, target: any) {
    const url = seo.canonical_url || SITE + seo.path,
      graph: any[] = [];
    const pageName =
      seo.h1 ||
      seo.meta_title ||
      (seo.path === '/'
        ? 'Majestan Realty'
        : seo.path
            .split('/')
            .filter(Boolean)
            .at(-1)
            .split('-')
            .map((word: string) => word.charAt(0).toUpperCase() + word.slice(1))
            .join(' '));
    const breadcrumbs = {
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: SITE + '/' },
        {
          '@type': 'ListItem',
          position: 2,
          name: pageName,
          item: url,
        },
      ],
    };
    graph.push(breadcrumbs);
    if (seo.faqs.length)
      graph.push({
        '@type': 'FAQPage',
        mainEntity: seo.faqs.map((f: any) => ({
          '@type': 'Question',
          name: f.question,
          acceptedAnswer: { '@type': 'Answer', text: f.answer },
        })),
      });
    if (seo.scope === 'listing')
      graph.push({
        '@type': 'ItemList',
        name: seo.h1,
        url,
        numberOfItems: seo.stats?.total || 0,
        itemListElement: (seo.items || [])
          .slice(0, 100)
          .map((p: any, i: number) => ({
            '@type': 'ListItem',
            position: i + 1,
            url: SITE + '/' + p.slug,
            name: p.title,
          })),
      });
    if (seo.scope === 'property' && target) {
      const placeType =
        target.property_type === 'apartment'
          ? 'Apartment'
          : ['villa', 'individual_portion', 'portion'].includes(target.property_type)
            ? 'SingleFamilyResidence'
            : ['plot', 'farmland'].includes(target.property_type)
              ? 'Landform'
              : 'Place';
      graph.push({
        '@type': 'RealEstateListing',
        url,
        name: seo.h1,
        description: seo.settings.ai_summary
          ? [seo.settings.ai_summary, ...seo.highlights]
              .filter(Boolean)
              .join(' ')
          : seo.meta_description,
        mainEntity: {
          '@type': [
            'Apartment',
            'SingleFamilyResidence',
            'House',
            'Landform',
            'Place',
            'Residence',
          ].includes(seo.entity?.property_type_schema)
            ? seo.entity.property_type_schema
            : seo.entity?.property_type_schema
              ? 'Place'
              : placeType,
          ...(seo.entity?.property_type_schema &&
          ![
            'Apartment',
            'SingleFamilyResidence',
            'House',
            'Landform',
            'Place',
            'Residence',
          ].includes(seo.entity.property_type_schema)
            ? { additionalType: seo.entity.property_type_schema }
            : {}),
          name: target.title,
          ...(seo.entity?.rera_id ? { identifier: seo.entity.rera_id } : {}),
          address: {
            '@type': 'PostalAddress',
            addressLocality: seo.entity?.locality || target.city,
            postalCode: seo.entity?.pincode || undefined,
            addressRegion: target.state,
            addressCountry: 'IN',
          },
          ...(seo.geo
            ? { geo: { '@type': 'GeoCoordinates', ...seo.geo } }
            : {}),
        },
        ...(seo.entity?.builder_entity_name
          ? {
              provider: {
                '@type': 'Organization',
                name: seo.entity.builder_entity_name,
              },
            }
          : {}),
        ...(!seo.off_market &&
        Number(
          seo.entity?.price_override || seo.entity?.lowPrice || target.price,
        ) > 0
          ? {
              offers: {
                ...(!seo.settings.entity?.price_override &&
                Number(seo.entity?.highPrice) >
                  Number(seo.entity?.lowPrice || target.price)
                  ? {
                      '@type': 'AggregateOffer',
                      lowPrice: Number(seo.entity.lowPrice || target.price),
                      highPrice: Number(seo.entity.highPrice),
                    }
                  : {
                      '@type': 'Offer',
                      price: Number(
                        seo.entity?.price_override ||
                          seo.entity?.lowPrice ||
                          target.price,
                      ),
                    }),
                priceCurrency: 'INR',
                availability: 'https://schema.org/InStock',
                businessFunction:
                  target.listing_type === 'Rent'
                    ? 'http://purl.org/goodrelations/v1#LeaseOut'
                    : 'http://purl.org/goodrelations/v1#Sell',
                url,
              },
            }
          : {}),
      });
    }
    if (seo.scope === 'project' && target)
      graph.push({
        '@type':
          target.project_type === 'apartment'
            ? 'ApartmentComplex'
            : target.project_type === 'villa'
              ? 'GatedResidenceCommunity'
              : 'Place',
        name: target.name,
        url,
        address: {
          '@type': 'PostalAddress',
          streetAddress: target.address,
          addressLocality:
            seo.entity?.locality || target.sublocation || target.city,
          postalCode: seo.entity?.pincode || undefined,
          addressRegion: target.state || 'Tamil Nadu',
          addressCountry: 'IN',
        },
        ...(seo.project_offers
          ? {
              offers: {
                '@type': 'AggregateOffer',
                lowPrice: Number(
                  seo.entity?.lowPrice || seo.project_offers.low_price,
                ),
                highPrice: Number(
                  seo.entity?.highPrice || seo.project_offers.high_price,
                ),
                offerCount: Number(seo.project_offers.offer_count),
                priceCurrency: 'INR',
              },
            }
          : {}),
        identifier:
          seo.entity?.rera_id || seo.settings.rera_id || target.rera_number,
        additionalProperty: [
          {
            '@type': 'PropertyValue',
            name: 'Builder',
            value: seo.entity?.builder_name || undefined,
          },
        ],
        ...(seo.geo
          ? {
              geo: {
                '@type': 'GeoCoordinates',
                latitude: seo.geo.latitude,
                longitude: seo.geo.longitude,
              },
            }
          : {}),
      });
    if (seo.scope === 'project' && target) {
      const development = graph[graph.length - 1];
      development['@id'] = url + '#development';
      const offers = development.offers;
      delete development.offers;
      const builder = seo.entity?.builder_name;
      if (builder)
        graph.push({
          '@type': 'Organization',
          '@id': url + '#builder',
          name: builder,
        });
      graph.push({
        '@type': 'RealEstateListing',
        url,
        name: seo.h1 || target.name,
        description: seo.settings.ai_summary
          ? [seo.settings.ai_summary, ...seo.highlights]
              .filter(Boolean)
              .join(' ')
          : seo.meta_description,
        mainEntity: { '@id': url + '#development' },
        ...(offers ? { offers } : {}),
        ...(builder ? { provider: { '@id': url + '#builder' } } : {}),
      });
    }
    if (seo.scope === 'page')
      graph.push({ '@type': 'WebPage', name: pageName, url });
    if (seo.config_key && seo.scope === 'page' && seo.settings.schema)
      graph.push(seo.settings.schema);
    const keywords = [
      seo.settings.focus_keyword,
      ...(Array.isArray(seo.settings.secondary_keywords)
        ? seo.settings.secondary_keywords
        : []),
    ]
      .filter(Boolean)
      .join(', ');
    for (const node of graph) {
      if (node['@type'] !== 'BreadcrumbList' && node['@type'] !== 'FAQPage') {
        if (keywords) node.keywords = keywords;
        if (seo.entity?.landmarks)
          node.additionalProperty = [
            ...(node.additionalProperty || []),
            {
              '@type': 'PropertyValue',
              name: 'Nearby landmarks',
              value: seo.entity.landmarks,
            },
          ];
      }
    }
    const entity = seo.entity || {};
    const labels: Record<string, string> = {
      approval_authority: 'Approval authority',
      unit_configurations: 'Unit configurations',
      total_area_acres: 'Total area (acres)',
      possession_status: 'Possession status',
      possession_date: 'Possession date',
      price_per_sqft: 'Price per square foot',
      bhk_config: 'BHK configuration',
      approval_status: 'Approvals',
      furnishing_status: 'Furnishing',
      facing_direction: 'Facing',
      commercial_specs: 'Commercial specifications',
      land_specs: 'Land specifications',
    };
    for (const node of graph) {
      const subject =
        node['@type'] === 'RealEstateListing' && node.mainEntity?.['@type']
          ? node.mainEntity
          : ['ApartmentComplex', 'GatedResidenceCommunity', 'Place'].includes(
                node['@type'],
              )
            ? node
            : null;
      if (!subject) continue;
      subject.additionalProperty = [
        ...(subject.additionalProperty || []),
        ...Object.entries(labels)
          .filter(
            ([key]) =>
              entity[key] !== undefined &&
              entity[key] !== null &&
              entity[key] !== '',
          )
          .map(([key, name]) => ({
            '@type': 'PropertyValue',
            name,
            value:
              typeof entity[key] === 'object'
                ? JSON.stringify(entity[key])
                : entity[key],
          })),
      ];
      if (
        Number(entity.total_units) > 0 &&
        subject['@type'] === 'ApartmentComplex'
      )
        subject.numberOfAccommodationUnits = {
          '@type': 'QuantitativeValue',
          value: Number(entity.total_units),
        };
      if (Number(entity.builtup_area_sqft) > 0)
        subject.floorSize = {
          '@type': 'QuantitativeValue',
          value: Number(entity.builtup_area_sqft),
          unitCode: 'FTK',
        };
      if (entity.plot_area)
        subject.additionalProperty.push({
          '@type': 'PropertyValue',
          name: 'Plot area',
          value: entity.plot_area.value,
          unitText: entity.plot_area.unit,
        });
      if (seo.nearby_landmarks?.length)
        subject.additionalProperty.push(
          ...seo.nearby_landmarks.map((landmark: any) => ({
            '@type': 'PropertyValue',
            name: landmark.category || 'Nearby landmark',
            value: [
              landmark.name,
              landmark.distance_km !== undefined && landmark.distance_km !== ''
                ? `${landmark.distance_km} km`
                : '',
            ]
              .filter(Boolean)
              .join(' - '),
          })),
        );
      if (seo.og_image_url) subject.image = seo.og_image_url;
    }
    const override = seo.schema_overrides || {};
    this.applySchemaOverrides(graph, override);
    if (seo.off_market) {
      const stripOffers = (value: any): any =>
        Array.isArray(value)
          ? value
              .filter(
                (node) =>
                  !['Offer', 'AggregateOffer'].includes(node?.['@type']),
              )
              .map(stripOffers)
          : value && typeof value === 'object'
            ? Object.fromEntries(
                Object.entries(value)
                  .filter(([key]) => !['offers', 'availability'].includes(key))
                  .map(([key, child]) => [key, stripOffers(child)]),
              )
            : value;
      return { '@context': 'https://schema.org', '@graph': stripOffers(graph) };
    }
    return { '@context': 'https://schema.org', '@graph': graph };
  }

  private mediaReadUrl(value: string): string {
    // Same bucket/object, now served through its active public CDN hostname.
    const legacy = 'https://pub-44562b4995ca49a4bda808ad32940003.r2.dev/';
    if (value.startsWith(legacy)) value = value.slice(legacy.length);
    return this.storage
      ? this.storage.generateReadUrl(value)
      : value.startsWith('http')
        ? value
        : 'https://cdn.majestanrealty.com/' + value.replace(/^\//, '');
  }
  private async defaultSocialImage(scope: string, target: any) {
    if (!target) return undefined;
    const image =
      scope === 'project'
        ? target.cover_image_url
        : scope === 'property'
          ? (
              await this.one(
                'SELECT image_url FROM property_images WHERE property_id=? ORDER BY is_primary DESC,id LIMIT 1',
                [target.id],
              )
            )?.image_url
          : undefined;
    return image ? this.mediaReadUrl(image) : image;
  }
  private mergeSections(scope: string, template: any = {}, config: any = {}) {
    const result: any = ['property', 'project'].includes(scope)
      ? defaultSections(scope)
      : {};
    for (const layer of [sections(template), sections(config)])
      for (const [key, value] of Object.entries(layer))
        result[key] = {
          ...result[key],
          ...Object.fromEntries(
            Object.entries(value as any).filter(
              ([, v]) => v !== '' && v !== null && v !== undefined,
            ),
          ),
        };
    return result;
  }
  private resolveSection(root: any, suffix: string) {
    const value = root.section_seo?.[sectionKey(suffix)];
    if (!value) return null;
    const path = root.path + '/' + suffix,
      canonical = resolveCanonical(
        value.canonical_type,
        value.canonical_url,
        path,
        root.path,
        SITE,
      );
    const h1 = value.h1 || root.h1;
    const resolved = {
      ...root,
      schema_overrides: value.schema_overrides || {},
      custom_schema_json: value.schema_overrides || {},
      path,
      source_path: root.source_path + '/' + suffix,
      meta_title: value.meta_title || root.meta_title,
      meta_description: value.meta_description || root.meta_description,
      h1,
      intro_content: value.intro_text || '',
      canonical_type: value.canonical_type || 'self',
      canonical_url: canonical,
      robots_index: Boolean(
        root.robots_index &&
        value.robots_index !== false &&
        value.robots_index !== 0,
      ),
      robots_follow:
        root.robots_follow &&
        value.robots_follow !== false &&
        value.robots_follow !== 0,
      json_ld: {
        '@context': 'https://schema.org',
        '@graph': [
          {
            '@type': 'WebPage',
            name: h1,
            url: canonical,
            description: value.meta_description || root.meta_description,
          },
          {
            '@type': 'BreadcrumbList',
            itemListElement: [
              {
                '@type': 'ListItem',
                position: 1,
                name: 'Home',
                item: SITE + '/',
              },
              {
                '@type': 'ListItem',
                position: 2,
                name: root.h1,
                item: SITE + root.path,
              },
              { '@type': 'ListItem', position: 3, name: h1, item: canonical },
            ],
          },
        ],
      },
    };
    this.applySchemaOverrides(
      resolved.json_ld['@graph'],
      resolved.schema_overrides,
    );
    return resolved;
  }

  private applySchemaOverrides(graph: any[], override: any = {}) {
    // Match an explicit @id or @type to override generated nodes; unmatched nodes extend the graph.
    const patches = Array.isArray(override['@graph'])
      ? override['@graph']
      : Object.keys(override).length
        ? [override]
        : [];
    for (const patch of patches) {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) continue;
      const index = graph.findIndex((node) =>
        patch['@id']
          ? node['@id'] === patch['@id']
          : patch['@type']
            ? node['@type'] === patch['@type']
            : node['@type'] === 'RealEstateListing' ||
              node['@type'] === 'WebPage',
      );
      if (index >= 0) graph[index] = this.mergeSchema(graph[index], patch);
      else graph.push(patch);
    }
  }

  private mergeSchema(base: any, patch: any): any {
    const result = { ...base };
    for (const [key, value] of Object.entries(patch))
      result[key] =
        value && typeof value === 'object' && !Array.isArray(value)
          ? this.mergeSchema(base?.[key] || {}, value)
          : value;
    return result;
  }

  async organization() {
    const config = await this.technical(),
      org = config?.settings?.organization || {};
    // Defaults are the profiles linked in the site footer and the hours on
    // /contact-us; the SEO admin overrides them (add the Google Business
    // Profile link there).
    const profiles: string[] = Array.isArray(org.sameAs)
      ? org.sameAs.map((url: string) => String(url).trim()).filter(Boolean)
      : [];
    const sameAs = profiles.length ? profiles : ORGANIZATION_PROFILES;
    let cities: { city_name: string }[] = [];
    try {
      cities = await this.db.query(
        'SELECT city_name FROM cities WHERE is_active=1 ORDER BY id',
      );
    } catch {
      // The office city alone is still a valid areaServed.
    }
    const areaServed = [
      ...new Set(
        [org.addressLocality, ...cities.map((c) => c.city_name)]
          .map((name) => String(name ?? '').trim())
          .filter(Boolean),
      ),
    ];
    return {
      '@context': 'https://schema.org',
      '@type': ['Organization', 'RealEstateAgent'],
      '@id': SITE + '#organization',
      name: org.name || 'Majestan Realty',
      url: SITE,
      logo: SITE + '/assets/images/logo/logo.png',
      image: SITE + '/assets/images/logo/logo.png',
      telephone: org.telephone,
      email: org.email || 'info@majestanrealty.com',
      openingHours: org.openingHours || 'Mo-Sa 09:00-18:00',
      // Every city the site lists, not just the office's: Chennai and
      // Bangalore pages carried an organisation serving only Coimbatore.
      ...(areaServed.length
        ? { areaServed: areaServed.map((name) => ({ '@type': 'City', name })) }
        : {}),
      sameAs,
      address: {
        '@type': 'PostalAddress',
        streetAddress: org.streetAddress,
        addressLocality: org.addressLocality,
        addressRegion: org.addressRegion,
        postalCode: org.postalCode,
        addressCountry: org.addressCountry,
      },
      ...(org.latitude && org.longitude
        ? {
            geo: {
              '@type': 'GeoCoordinates',
              latitude: org.latitude,
              longitude: org.longitude,
            },
          }
        : {}),
    };
  }

  /**
   * Every resale listing page with stock: city and locality level, per type ("properties" = all
   * types) and per size step. Size buckets use the same area expression and bounds as the
   * search grid's sizeStep filter, so counts match the page.
   */
  async resaleCombinations(): Promise<ResaleCombination[]> {
    if (this.resaleCache && this.resaleCache.expires > Date.now()) return this.resaleCache.value;
    const value = await this.queryResaleCombinations();
    this.resaleCache = { expires: Date.now() + 60_000, value };
    return value;
  }

  private async queryResaleCombinations(): Promise<ResaleCombination[]> {
    const params: number[] = [];
    const bucket = `(CASE ${RESALE_TYPES.filter((type) => sizeStepsFor(type).length)
      .map((type) => {
        const area = normalisedAreaSql(['farmland', 'plot'].includes(type) ? 'land' : 'built', {
          plotArea: 'd.plot_area',
          areaSqft: 'd.area_sqft',
          superBuiltUp: 'd.super_built_up_area',
          carpet: 'd.carpet_area',
          areaUnit: 'd.area_unit',
          plotSizeCents: 'd.plot_size_cents',
        });
        const whens = sizeStepsFor(type).map((step) => {
          const size = sizeStepSql(step, area, 'd.bedrooms');
          params.push(...size.params);
          return `WHEN ${size.sql} THEN '${step.key}'`;
        });
        return `WHEN p.property_type='${type}' THEN (CASE ${whens.join(' ')} END)`;
      })
      .join(' ')} END)`;
    const from = `FROM properties p JOIN cities ct ON LOWER(ct.city_name)=LOWER(p.city) AND ct.is_active=1
        LEFT JOIN property_details d ON d.property_id=p.id`;
    const where = `WHERE ${LIVE_PROPERTY} AND (${intentWhere('resale')}) AND p.property_type IN (${RESALE_TYPES.map((t) => `'${t}'`).join(',')})`;
    // Locality pages only for active areas of the city, as inferRule resolves them.
    const rows = await this.db.query(
      `SELECT ct.city_name AS city,p.property_type,s.locality_name,${bucket} AS resale_step,COUNT(DISTINCT p.id) AS total
        ${from} JOIN property_locations pl ON pl.property_id=p.id
        JOIN sublocations s ON s.id=pl.location_id AND s.city_id=ct.id AND s.is_active=1
        ${where} GROUP BY ct.id,p.property_type,s.id,resale_step
        UNION ALL SELECT ct.city_name,p.property_type,NULL,${bucket} AS resale_step,COUNT(DISTINCT p.id) AS total
        ${from} ${where} GROUP BY ct.id,p.property_type,resale_step`,
      [...params, ...params],
    );
    const combos = new Map<string, ResaleCombination>();
    const add = (type: string, city: string, locality: string | null, step: string | null, total: number) => {
      const path = `/${step ? step + '-' : ''}${type ? TYPE_SLUGS[type] : 'properties'}-for-resale-in-${locality ? slug(locality) + '-' : ''}${slug(city)}`;
      const found = combos.get(path);
      if (found) found.total += total;
      else combos.set(path, { path, type, city, locality, step, total });
    };
    for (const row of rows) {
      const total = Number(row.total);
      if (!RESALE_TYPES.includes(row.property_type) || !(total >= 1)) continue;
      const locality = row.locality_name ? localityLabel(row.locality_name, row.city) : null;
      const step = row.resale_step && findSizeStep(row.property_type, row.resale_step) ? row.resale_step : null;
      add(row.property_type, row.city, locality, null, total);
      add('', row.city, locality, null, total);
      if (step) add(row.property_type, row.city, locality, step, total);
    }
    return [...combos.values()].filter((c) => c.total >= MIN_INDEXABLE_LISTINGS);
  }

  /** Sibling size steps and localities with resale stock, for links on resale pages. */
  async resaleLinks(q: { type: string; city: string; locality?: string }): Promise<ResaleLinks> {
    const type = String(q.type ?? '').trim();
    const city = slug(String(q.city ?? '').slice(0, 100));
    const locality = slug(String(q.locality ?? '').slice(0, 100));
    const empty: ResaleLinks = { total: 0, steps: [], localities: [] };
    if ((type && !RESALE_TYPES.includes(type)) || !city) return empty;
    const combos = (await this.resaleCombinations()).filter(
      (c) => c.type === type && slug(c.city) === city,
    );
    const here = combos.filter((c) => (c.locality ? slug(c.locality) : '') === locality);
    const steps = sizeStepsFor(type).flatMap((step) => {
      const c = here.find((x) => x.step === step.key);
      return c ? [{ key: step.key, label: step.label, path: c.path, total: c.total }] : [];
    });
    const localities = combos
      .filter((c) => c.locality && !c.step && slug(c.locality) !== locality)
      .sort((a, b) => b.total - a.total || (a.locality as string).localeCompare(b.locality as string))
      .map((c) => ({ name: displayName(c.locality as string), path: c.path, total: c.total }));
    return { total: here.find((c) => !c.step)?.total ?? 0, steps, localities };
  }

  /** Rent road and use hubs with enough live listings to be indexed. */
  private statusPagesCopy?: { expires: number; value: Map<string, any> };
  /**
   * Every project status page that exists ("new-launch-projects-in-chennai",
   * "ready-to-move-projects-in-kalapatti-coimbatore"), keyed by path, with its
   * resolved snapshot. City pages need one project, locality pages LOCALITY_MIN.
   */
  async projectStatusPages(): Promise<Map<string, any>> {
    if (this.statusPagesCopy && this.statusPagesCopy.expires > Date.now()) return this.statusPagesCopy.value;
    const rows: any[] = await this.db.query(`SELECT p.id,p.city,p.sublocation,p.possession_status AS status,p.project_type AS type,p.builder_name AS builder,p.updated_at,
      (SELECT MIN(u.price) FROM project_units u WHERE u.project_id=p.id AND (u.status='available' OR p.status='booked') AND u.listing_mode='sale' AND u.price>=100000) AS lo,
      (SELECT MAX(u.price) FROM project_units u WHERE u.project_id=p.id AND (u.status='available' OR p.status='booked') AND u.listing_mode='sale' AND u.price>=100000) AS hi
      FROM projects p JOIN cities ct ON LOWER(ct.city_name)=LOWER(p.city) AND ct.is_active=1
      WHERE p.status IN ('published','booked') AND p.possession_status IS NOT NULL`);
    type Group = { status: string; city: string; locality: string; rows: any[] };
    const groups = new Map<string, Group>();
    for (const row of rows) {
      const city = String(row.city).trim();
      const locality = row.sublocation ? displayName(localityLabel(String(row.sublocation), city)) : '';
      const keys: [string, string][] = [[`${row.status}|${slug(city)}`, '']];
      if (locality && slug(locality) !== slug(city)) keys.push([`${row.status}|${slug(city)}|${slug(locality)}`, locality]);
      for (const [key, loc] of keys) {
        const group = groups.get(key) ?? { status: String(row.status), city, locality: loc, rows: [] as any[] };
        group.rows.push(row);
        groups.set(key, group);
      }
    }
    const pathOf = (g: Group) =>
      `/${PROJECT_STATUSES.find((s) => s.status === g.status)!.slug}-projects-in-${g.locality ? slug(g.locality) + '-' : ''}${slug(g.city)}`;
    const live = [...groups.values()].filter((g) =>
      PROJECT_STATUSES.some((s) => s.status === g.status) && g.rows.length >= (g.locality ? LOCALITY_MIN : 1));
    const byPath = new Map(live.map((g) => [pathOf(g), g]));
    const value = new Map<string, any>();
    for (const [path, g] of byPath) {
      const typeCounts = new Map<string, number>();
      for (const r of g.rows) {
        const label = TYPE_LABELS[r.type] || 'Projects';
        typeCounts.set(label, (typeCounts.get(label) || 0) + 1);
      }
      const prices = g.rows.flatMap((r) => [Number(r.lo), Number(r.hi)]).filter((n) => n > 0);
      const localities = g.locality
        ? []
        : live
            .filter((o) => o.locality && o.status === g.status && slug(o.city) === slug(g.city))
            .map((o): [string, number] => [o.locality, o.rows.length]);
      const topLocalities = g.locality
        ? []
        : (() => {
            const counts = new Map<string, number>();
            for (const r of g.rows) {
              const name = r.sublocation ? displayName(localityLabel(String(r.sublocation), g.city)) : '';
              if (name && slug(name) !== slug(g.city)) counts.set(name, (counts.get(name) || 0) + 1);
            }
            return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5);
          })();
      const facts: ProjectStatusFacts = {
        status: g.status as ProjectStatusFacts['status'],
        city: g.city,
        locality: g.locality,
        total: g.rows.length,
        builders: new Set(g.rows.map((r) => String(r.builder || '').trim().toLowerCase()).filter(Boolean)).size,
        minPrice: prices.length ? Math.min(...prices) : null,
        maxPrice: prices.length ? Math.max(...prices) : null,
        types: [...typeCounts].sort((a, b) => b[1] - a[1]),
        topLocalities,
      };
      const copy = projectStatusCopy(facts);
      const statusLabel = (st: string) => PROJECT_STATUSES.find((s) => s.status === st)!.label;
      const samePlace = (st: string) =>
        [...byPath].find(([, o]) => o.status === st && slug(o.city) === slug(g.city) && slug(o.locality) === slug(g.locality));
      const place = g.locality ? `${g.locality}, ${g.city}` : g.city;
      const stages = PROJECT_STATUSES.filter((s) => s.status !== g.status)
        .map((s) => samePlace(s.status))
        .filter((hit): hit is [string, Group] => Boolean(hit))
        .map(([href, o]) => ({ label: `${statusLabel(o.status)} Projects in ${place}`, href }));
      const cityHub = slug(g.city) === 'coimbatore' ? '/projects' : `/new-projects-in-${slug(g.city)}`;
      const nearby = [...byPath]
        .filter(([p, o]) => p !== path && o.status === g.status && slug(o.city) === slug(g.city))
        .sort((a, b) => (a[1].locality ? 1 : 0) - (b[1].locality ? 1 : 0) || b[1].rows.length - a[1].rows.length)
        .slice(0, 8)
        .map(([href, o]) => ({ label: `${statusLabel(o.status)} Projects in ${o.locality || o.city}`, href }));
      const related = [
        { title: 'Other stages', links: [...stages, { label: `All New Projects in ${g.city}`, href: cityHub }] },
        ...(nearby.length ? [{ title: g.locality ? `More in ${g.city}` : 'By locality', links: nearby }] : []),
      ];
      const updated = g.rows.reduce((max, r) => (r.updated_at > max ? r.updated_at : max), g.rows[0].updated_at);
      value.set(path, {
        updated_at: updated,
        indexable: g.locality ? true : g.rows.length >= CITY_INDEX_MIN,
        snapshot: {
          scope: 'project_status',
          path,
          meta_title: copy.meta_title,
          meta_description: copy.meta_description,
          h1: copy.h1,
          intro_content: copy.intro,
          faqs: copy.faqs,
          robots_index: g.locality ? true : g.rows.length >= CITY_INDEX_MIN,
          robots_follow: true,
          canonical_type: 'self',
          canonical_url: SITE + path,
          project_status: { status: g.status, city: g.city, locality: g.locality, total: g.rows.length, localities },
          related,
        },
      });
    }
    this.statusPagesCopy = { expires: Date.now() + 60_000, value };
    return value;
  }

  async rentHubPaths(): Promise<string[]> {
    const rows = await this.db.query(
      `SELECT p.city,p.property_type,p.road_name,d.property_use,
        GROUP_CONCAT(DISTINCT s.locality_name SEPARATOR '|') AS localities
      FROM properties p LEFT JOIN property_details d ON d.property_id=p.id
      LEFT JOIN property_locations pl ON pl.property_id=p.id LEFT JOIN sublocations s ON s.id=pl.location_id
      WHERE ${LIVE_PROPERTY} AND p.listing_type='Rent' GROUP BY p.id`,
    );
    return rentHubCounts(
      rows.map((row: any) => ({
        city: slug(row.city || ''),
        typeSlug: TYPE_SLUGS[row.property_type],
        propertyType: row.property_type,
        roadName: row.road_name,
        propertyUse: row.property_use,
        localities: String(row.localities || '')
          .split('|')
          .filter(Boolean)
          .map((name) => slug(localityLabel(name, row.city))),
      })),
    )
      .filter((hub) => hub.total >= MIN_HUB_LISTINGS)
      .map((hub) => hub.path);
  }

  async sitemapEntries(group: string) {
    let entries: any[] = [];
    if (group === 'projects')
      entries = await this.db.query(
        `SELECT COALESCE(c.public_path,CONCAT('/',p.canonical_slug)) AS path,GREATEST(p.updated_at,COALESCE(c.updated_at,p.updated_at)) AS updated_at,c.canonical_url,c.canonical_type,p.project_type AS seo_type,p.id AS target_id FROM projects p LEFT JOIN seo_configs c ON c.project_id=p.id WHERE p.status<>'draft' AND p.canonical_slug IS NOT NULL AND p.canonical_slug<>'' AND COALESCE(c.robots_index,1)=1`,
      );
    else if (['properties-buy', 'properties-rent'].includes(group))
      entries = await this.db.query(
        `SELECT COALESCE(c.public_path,CONCAT('/',p.slug)) AS path,GREATEST(p.updated_at,COALESCE(c.updated_at,p.updated_at)) AS updated_at,c.canonical_url,c.canonical_type,p.property_type AS seo_type,p.id AS target_id FROM properties p LEFT JOIN seo_configs c ON c.property_id=p.id WHERE p.approval_status='Approved' AND p.slug IS NOT NULL AND p.slug<>'' AND p.listing_type=? AND COALESCE(c.robots_index,1)=1`,
        [group === 'properties-rent' ? 'Rent' : 'Sell'],
      );
    else if (group === 'pages') {
      const configured = await this.db.query("SELECT public_path AS path,updated_at,canonical_url,canonical_type,robots_index FROM seo_configs WHERE scope='page' AND public_path IS NOT NULL");
      const tools = ['/emi-calculator', '/affordability-calculator', '/new-projects-in-chennai', '/new-projects-in-bangalore'].filter(path => !configured.some((row: any) => row.path === path));
      entries = [...configured.filter((row: any) => Number(row.robots_index) === 1), ...tools.map(path => ({ path }))];
    }
    else if (group === 'localities') {
      const groups = await this.db
        .query(`SELECT p.city,p.property_type,p.listing_type,s.locality_name,COUNT(DISTINCT p.id) AS total
        FROM properties p JOIN property_locations pl ON pl.property_id=p.id JOIN sublocations s ON s.id=pl.location_id
        WHERE ${LIVE_PROPERTY} GROUP BY p.city,p.property_type,p.listing_type,s.id
        UNION ALL SELECT p.city,p.property_type,p.listing_type,NULL,COUNT(*) AS total FROM properties p
        WHERE ${LIVE_PROPERTY} GROUP BY p.city,p.property_type,p.listing_type
        ${(['sale', 'rent'] as const).map((mode) => {
          const listingType = mode === 'rent' ? "'Rent'" : "'Sell'";
          // Chennai and Bangalore list projects only: their area pages come from projects. A
          // project's locality may be stored with its city ("Medavakkam, Chennai").
          return `UNION ALL SELECT p.city,p.project_type,${listingType},s.locality_name,COUNT(DISTINCT p.id) AS total
        FROM projects p JOIN cities ct ON LOWER(ct.city_name)=LOWER(p.city) AND ct.is_active=1
        JOIN sublocations s ON s.city_id=ct.id AND s.is_active=1 AND LOWER(p.sublocation) IN (LOWER(s.locality_name), LOWER(CONCAT(s.locality_name, ', ', p.city)))
        WHERE ${liveProject(mode)} GROUP BY p.city,p.project_type,s.id
        UNION ALL SELECT p.city,p.project_type,${listingType},NULL,COUNT(*) AS total FROM projects p
        WHERE ${liveProject(mode)} GROUP BY p.city,p.project_type`;
        }).join('\n')}`);
      const automatic = groups
        .filter(
          (g: any) =>
            Number(g.total) >= minListings(g.listing_type === 'Rent') &&
            TYPE_SLUGS[g.property_type],
        )
        .map(
          (g: any) =>
            `/${TYPE_SLUGS[g.property_type]}-for-${g.listing_type === 'Rent' ? 'rent' : 'sale'}-in-${g.locality_name ? slug(localityLabel(g.locality_name, g.city)) + '-' : ''}${slug(g.city)}`,
        );
      // A page can have both properties and projects, so list it once.
      // A size page listing exactly what its parent lists is noindex: leave it out.
      const combos = await this.resaleCombinations();
      const totals = new Map(combos.map((c) => [`${c.type}|${c.city}|${c.locality}|${c.step}`, c.total]));
      const resale = combos
        .filter((c) => !c.step || c.total < (totals.get(`${c.type}|${c.city}|${c.locality}|null`) ?? Infinity))
        .map((c) => c.path);
      const hubs = await this.rentHubPaths();
      for (const path of new Set<string>([...automatic, ...resale, ...hubs]))
        entries.push({ path });
      for (const [path, page] of await this.projectStatusPages())
        if (page.indexable) entries.push({ path, updated_at: page.updated_at });
    } else throw new NotFoundException('Unknown sitemap');
    if (group === 'projects' || group.startsWith('properties-')) {
      const scope = group === 'projects' ? 'project' : 'property';
      const configs = await this.db.query(
        'SELECT public_path,section_seo FROM seo_configs WHERE scope=?',
        [scope],
      );
      const byPath = new Map(
        configs.map((c: any) => [
          c.public_path,
          sections(json(c.section_seo, {})),
        ]),
      );
      const templates = await this.db.query(
        "SELECT config_key,section_seo FROM seo_configs WHERE scope='template'",
      );
      const templateSections = new Map(
        templates.map((t: any) => [
          t.config_key,
          sections(json(t.section_seo, {})),
        ]),
      );
      const contentRows = scope === 'project'
        ? await this.db.query(`SELECT p.id,
            (NULLIF(p.cover_image_url,'') IS NOT NULL OR NULLIF(p.mobile_cover_image_url,'') IS NOT NULL OR JSON_SEARCH(p.gallery_image_urls,'one','_%') IS NOT NULL) AS photos,
            EXISTS(SELECT 1 FROM project_units u WHERE u.project_id=p.id AND (NULLIF(u.floor_plan_image_url,'') IS NOT NULL OR NULLIF(u.floor_plan_image_key,'') IS NOT NULL OR JSON_SEARCH(u.floor_plans,'one','_%',NULL,'$[*].imageKey','$[*].imageUrl') IS NOT NULL)) AS floor_plans,
            EXISTS(SELECT 1 FROM project_amenities a WHERE a.project_id=p.id) AS amenities,
            (NULLIF(p.address,'') IS NOT NULL OR NULLIF(p.sublocation,'') IS NOT NULL OR (p.latitude IS NOT NULL AND p.longitude IS NOT NULL)) AS locality
            FROM projects p WHERE p.status IN ('published','booked')`)
        : await this.db.query(`SELECT p.id,
            EXISTS(SELECT 1 FROM property_images i WHERE i.property_id=p.id AND NULLIF(i.image_url,'') IS NOT NULL) AS photos,
            (EXISTS(SELECT 1 FROM property_units u WHERE u.property_id=p.id AND NULLIF(u.floor_plan_image_url,'') IS NOT NULL)
              OR EXISTS(SELECT 1 FROM property_files pf JOIN files f ON f.id=pf.file_id WHERE pf.property_id=p.id AND pf.document_type='floor_plan' AND pf.is_public=1 AND (NULLIF(f.file_key,'') IS NOT NULL OR NULLIF(f.file_url,'') IS NOT NULL))
              OR EXISTS(SELECT 1 FROM property_details d WHERE d.property_id=p.id AND JSON_SEARCH(d.floor_plan_images,'one','_%',NULL,'$[*].imageUrl') IS NOT NULL)) AS floor_plan
            FROM properties p WHERE p.approval_status='Approved'`);
      const content = new Map(contentRows.map((row: any) => [Number(row.id), row]));
      const children: any[] = [];
      for (const parent of entries) {
        if (parent.canonical_url && parent.canonical_url !== SITE + parent.path)
          continue;
        if (
          parent.canonical_type === 'parent' ||
          parent.canonical_type === 'custom'
        )
          continue;
        const inherited =
          templateSections.get(
            `template:${scope}:${parent.seo_type}:${group === 'properties-rent' ? 'rent' : 'buy'}`,
          ) || {};
        const childSections = this.mergeSections(
          scope,
          inherited,
          byPath.get(parent.path) || {},
        );
        for (const suffix of scope === 'project'
          ? ['floor-plans', 'photos', 'amenities', 'locality']
          : ['floor-plan', 'photos']) {
          if (!Number((content.get(Number(parent.target_id)) as any)?.[suffix.replaceAll('-', '_')])) continue;
          const section = (childSections as any)[sectionKey(suffix)] || {};
          if (
            section.canonical_type === 'parent' ||
            section.canonical_type === 'custom'
          )
            continue;
          if (section.robots_index === false || section.robots_index === 0)
            continue;
          const path = parent.path + '/' + suffix;
          children.push({
            path,
            updated_at: parent.updated_at,
            canonical_url: section.canonical_url || SITE + path,
          });
        }
      }
      entries.push(...children);
    }
    const redirects = new Set(
      (
        await this.db.query(
          'SELECT source_path FROM seo_redirects WHERE is_active=1',
        )
      ).map((r: any) => r.source_path),
    );
    return entries.filter(
      (e) =>
        e.canonical_type !== 'parent' &&
        e.canonical_type !== 'custom' &&
        e.path &&
        !redirects.has(e.path) &&
        (!e.canonical_url || e.canonical_url === SITE + e.path),
    );
  }
  async sitemap(group: string) {
    const entries = await this.sitemapEntries(group);
    return `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${entries.map((e) => `<url><loc>${xml(SITE + e.path)}</loc>${e.updated_at ? `<lastmod>${new Date(e.updated_at).toISOString()}</lastmod>` : ''}</url>`).join('')}</urlset>`;
  }
  async llms() {
    const config = await this.technical();
    if (config?.settings?.llms_txt) return config.settings.llms_txt;
    const rows = await this.db.query(
      `SELECT p.property_type,p.listing_type,COUNT(*) AS total FROM properties p WHERE ${LIVE_PROPERTY} GROUP BY p.property_type,p.listing_type`,
    );
    return `# Majestan Realty\n\n> Real estate listings and services in Coimbatore, Tamil Nadu, India.\n\nContact: +91 90929 65556\nAddress: 47/1 Aandal Street, Lakshmipuram Main Rd, Hope College, Coimbatore 641004.\n\n## Current inventory\n${rows.map((r: any) => `- ${TYPE_LABELS[r.property_type] || r.property_type} for ${r.listing_type === 'Rent' ? 'rent' : 'sale'}: ${r.total} active listings`).join('\n')}\n\n## Useful pages\n- [Projects](${SITE}/projects)\n- [Contact](${SITE}/contact-us)\n- [Sitemap](${SITE}/sitemap.xml)\n`;
  }
}
