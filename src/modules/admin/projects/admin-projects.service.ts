import { revalidatePublicInventory } from "../../../common/frontend-revalidation";
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { readVideos, videoFields } from '../../projects/utils/project-videos.util';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, QueryRunner, Repository } from 'typeorm';
import { Project } from '../../../database/entities/project.entity';
import { Builder } from '../../../database/entities/builder.entity';
import { ProjectUnit } from '../../../database/entities/project-unit.entity';
import { ProjectAmenity } from '../../../database/entities/project-amenity.entity';
import { ProjectFaq } from '../../../database/entities/project-faq.entity';
import { ProjectUnitFurnishing } from '../../../database/entities/project-unit-furnishing.entity';
import { ProjectSeo, ProjectSeoData } from '../../../database/entities/project-seo.entity';
import { toProjectSlug } from '../../../modules/projects/utils/project-slug.util';
import { generateProjectCode } from '../../../modules/projects/utils/project-code.util';
import { CreateProjectDto, CreateProjectUnitDto, UpdateProjectDto } from './dto/create-project.dto';
import { StorageService } from '../../storage/storage.service';
import { readUnitFloorPlans, resolveUnitFloorPlans, validateUnitFloorPlans, type ProjectFloorPlan } from '../../projects/utils/project-floor-plans.util';
import { SearchService } from '../../search/search.service';
import { conflictMessage, findConflicts, nextFieldRevisions } from './project-merge.util';

const DECIMAL_KEYS = ['price', 'monthlyRent', 'securityDeposit', 'maintenanceFee', 'carpetAreaSqft', 'builtupAreaSqft', 'superBuiltupAreaSqft', 'udsAreaSqft', 'plotAreaSqft', 'plotAreaCents'] as const;

const toUnitRow = (u: CreateProjectUnitDto, projectId: number) => {
  const { furnishingItemIds: _furnishingItemIds, ...scalars } = u;
  const row: Record<string, unknown> = { ...scalars, projectId };
  for (const key of DECIMAL_KEYS) {
    if (row[key] !== undefined && row[key] !== null) row[key] = String(row[key]);
  }
  return row;
};

const toFaqRow = (f: { question: string; answer: string; section?: string }, projectId: number, index: number) => ({
  projectId,
  question: f.question.trim(),
  answer: f.answer.trim(),
  section: f.section?.trim() || 'overview',
  sortOrder: index,
});

/** The project's own page expires at once; pages that list it refresh in the background. */
const projectChange = (project: Pick<Project, "canonicalSlug" | "slug">) => ({
  slug: project.canonicalSlug || project.slug,
});

@Injectable()
export class AdminProjectsService {
  constructor(
    @InjectRepository(Project) private readonly projectRepository: Repository<Project>,
    @InjectRepository(ProjectUnit) private readonly unitRepository: Repository<ProjectUnit>,
    @InjectRepository(ProjectSeo) private readonly seoRepository: Repository<ProjectSeo>,
    private readonly dataSource: DataSource,
    private readonly storageService: StorageService,
    private readonly searchService: SearchService,
  ) {}

  private async finalizeImage(key?: string): Promise<string | undefined> {
    if (!key) return undefined;
    return this.storageService.processAndUploadImage(key);
  }

  private async finalizeUnit(u: CreateProjectUnitDto, projectId: number, pendingKeys: string[]) {
    const plans = validateUnitFloorPlans(readUnitFloorPlans(u));
    const finalized: ProjectFloorPlan[] = [];
    for (const plan of plans) {
      let key = plan.imageKey;
      if (key.startsWith('uploads/temp/') || key.startsWith('local/temp/')) {
        const original = key;
        key = await this.storageService.processAndUploadImage(key, true);
        if (key !== original) pendingKeys.push(original);
      }
      finalized.push({ floorName: plan.floorName, imageKey: key, imageUrl: key });
    }
    // Plot layouts and older editors still use the single-image contract.
    const legacyKey = u.floorPlans === undefined ? finalized[0]?.imageKey ?? null : null;
    return { ...toUnitRow(u, projectId), floorPlans: u.floorPlans === undefined ? null : finalized, floorPlanImageUrl: legacyKey, floorPlanImageKey: legacyKey };
  }

  private async finalizeCoverImage(
    key?: string,
    slot: 'desktop' | 'mobile' = 'desktop',
  ): Promise<string | undefined> {
    if (!key) return undefined;
    return this.storageService.processCoverImage(key, slot);
  }

  /**
   * Gallery finalize: routes through the standard watermarked pipeline
   * (imgproxy fit + q:85 + watermark + webp). Covers deliberately stay
   * clean — gallery is where the watermark belongs.
   */
  private async finalizeGallery(keys?: string[]): Promise<string[] | undefined> {
    if (!keys) return undefined;
    const out: string[] = [];
    for (const k of keys) {
      if (typeof k === 'string') {
        const finalized = await this.finalizeImage(k);
        if (finalized) out.push(finalized);
      }
    }
    return out;
  }

  private async findOrFail(id: number) {
    const project = await this.projectRepository.findOne({ where: { id } });
    if (!project) throw new NotFoundException('Project not found');
    const units = (await project.units) ?? [];
    const projectAmenitiesRaw = (await project.projectAmenities) ?? [];
    const projectAmenities = await Promise.all(
      projectAmenitiesRaw.map(async (pa) => {
        const amenity = await pa.amenity;
        return { ...pa, amenity };
      }),
    );
    const projectFaqsRaw = (await project.projectFaqs) ?? [];
    const projectFaqs = projectFaqsRaw
      .slice()
      .sort((a: any, b: any) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
    const unitsWithFurnishings = await Promise.all(
      units.map(async (u: any) => {
        const links = (await u.unitFurnishings) ?? [];
        const furnishingItems = await Promise.all(
          links.map(async (link: any) => link.furnishingItem),
        );
        return { ...u, furnishingItems };
      }),
    );
    // Resolve storage keys to viewable URLs (mirrors the public API mapper —
    // raw R2 keys cannot render or download client-side).
    const readUrl = (key?: string | null) =>
      key ? this.storageService.generateReadUrl(key) : key;
    const { units: _lazyUnits, seo: _lazySeo, projectAmenities: _lazyAmenities, projectFaqs: _lazyFaqs, ...scalars } = project as any;
    return {
      ...scalars,
      coverImageUrl: readUrl(scalars.coverImageUrl) ?? scalars.coverImageUrl,
      mobileCoverImageUrl: readUrl(scalars.mobileCoverImageUrl) ?? scalars.mobileCoverImageUrl,
      galleryImageUrls: Array.isArray(scalars.galleryImageUrls)
        ? scalars.galleryImageUrls.map((g: any) =>
            typeof g === 'string' ? (readUrl(g) ?? g) : g,
          )
        : scalars.galleryImageUrls,
      brochureUrl: readUrl(scalars.brochureKey) ?? null,
      videos: readVideos(scalars),
      units: unitsWithFurnishings.map((u: any) => ({
        ...u,
        floorPlanImageUrl: readUrl(u.floorPlanImageUrl) ?? u.floorPlanImageUrl,
        floorPlans: resolveUnitFloorPlans(u, (key) => readUrl(key) ?? key),
      })),
      projectAmenities,
      projectFaqs,
    };
  }

  async list(
    page = 1,
    limit = 20,
    search?: string,
    status?: string,
    projectType?: string,
    extra?: { city?: string; locality?: string; minPrice?: number; maxPrice?: number; bhk?: number[]; minUnits?: number },
  ) {
    const qb = this.projectRepository.createQueryBuilder('p');
    if (search) qb.andWhere('(p.name LIKE :s OR p.builderName LIKE :s OR p.city LIKE :s)', { s: `%${search}%` });
    if (status) qb.andWhere('p.status = :status', { status });
    if (projectType) qb.andWhere('p.projectType = :projectType', { projectType });
    // The city from the master list, matched exactly (a city named in a project's address doesn't count).
    if (extra?.city) qb.andWhere('LOWER(p.city) = LOWER(:city)', { city: extra.city });
    if (extra?.locality) {
      qb.andWhere('(p.sublocation LIKE :loc OR p.address LIKE :loc OR p.city LIKE :loc)', { loc: `%${extra.locality}%` });
    }
    if (extra && (extra.minPrice != null || extra.maxPrice != null || (extra.bhk && extra.bhk.length > 0))) {
      const conds = ['u.project_id = p.id', `(u.status IS NULL OR u.status = 'available')`];
      const params: Record<string, any> = {};
      if (extra.minPrice != null) {
        conds.push('u.price >= :uMinPrice');
        params.uMinPrice = extra.minPrice;
      }
      if (extra.maxPrice != null) {
        conds.push('u.price <= :uMaxPrice');
        params.uMaxPrice = extra.maxPrice;
      }
      if (extra.bhk && extra.bhk.length > 0) {
        conds.push('u.bedrooms IN (:...uBhk)');
        params.uBhk = extra.bhk;
      }
      qb.andWhere(`EXISTS (SELECT 1 FROM project_units u WHERE ${conds.join(' AND ')})`, params);
    }
    if (extra?.minUnits != null) {
      qb.andWhere('(SELECT COUNT(*) FROM project_units u2 WHERE u2.project_id = p.id) >= :minUnits', {
        minUnits: extra.minUnits,
      });
    }
    const [projects, total] = await qb.orderBy('p.createdAt', 'DESC').skip((page - 1) * limit).take(limit).getManyAndCount();
    const items: any[] = [];
    for (const project of projects) {
      const units = (await project.units) ?? [];
      const { units: _lazyUnits, seo: _lazySeo, projectAmenities: _lazyAmenities, ...scalars } = project as any;
      items.push({ ...scalars, units });
    }
    return { items, total, page, limit };
  }

  async details(id: number) {
    return this.findOrFail(id);
  }

  async create(payload: CreateProjectDto) {
    const pendingFloorPlanKeys: string[] = [];
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      payload.units?.forEach((u) => validateUnitFloorPlans(readUnitFloorPlans(u)));
      const slug = payload.slug ? toProjectSlug(payload.slug) : toProjectSlug(payload.name);
      const coverImageUrl = await this.finalizeCoverImage(payload.coverImageUrl, 'desktop');
      const mobileCoverImageUrl = await this.finalizeCoverImage(payload.mobileCoverImageUrl, 'mobile');
      let builderName = payload.builderName;
      if (payload.builderId) {
        const builder = await queryRunner.manager.findOne(Builder, { where: { id: payload.builderId } });
        if (builder) {
          builderName = builder.name;
        }
      }
      const { units: _units, amenities: _amenities, faqs: _faqs, galleryImageUrls: _gallery, latitude, longitude, projectAreaSqft, ...projectScalars } = payload;
      const galleryImageUrls = await this.finalizeGallery(payload.galleryImageUrls);
      const project = queryRunner.manager.create(Project, {
        ...projectScalars,
        ...videoFields(payload.videos),
        builderName,
        latitude: latitude !== undefined ? String(latitude) : undefined,
        longitude: longitude !== undefined ? String(longitude) : undefined,
        projectAreaSqft: projectAreaSqft !== undefined ? String(projectAreaSqft) : undefined,
        coverImageUrl,
        mobileCoverImageUrl,
        // Gallery rides the watermarked pipeline; omitted when not supplied
        // so the column default applies.
        ...(galleryImageUrls !== undefined ? { galleryImageUrls } : {}),
        slug,
        canonicalSlug: slug,
        units: undefined,
      });
      const saved = await queryRunner.manager.save(Project, project);
      if (payload.units?.length) {
        const rows: Record<string, unknown>[] = [];
        for (const u of payload.units) {
          rows.push(await this.finalizeUnit(u, saved.id, pendingFloorPlanKeys));
        }
        const units = rows.map((r) => queryRunner.manager.create(ProjectUnit, r));
        const savedUnits = await queryRunner.manager.save(ProjectUnit, units);
        const furnishingLinks: ProjectUnitFurnishing[] = [];
        payload.units.forEach((u, i) => {
          const ids = Array.isArray(u.furnishingItemIds) ? u.furnishingItemIds : [];
          const unitId = (savedUnits[i] as any)?.id;
          if (unitId == null) return;
          for (const furnishingItemId of ids) {
            const link = new ProjectUnitFurnishing();
            link.unitId = Number(unitId);
            link.furnishingItemId = Number(furnishingItemId);
            furnishingLinks.push(link);
          }
        });
        if (furnishingLinks.length) {
          await queryRunner.manager.save(ProjectUnitFurnishing, furnishingLinks);
        }
      }
      if (payload.amenities?.length) {
        const rows = payload.amenities.map((a) => {
          const pa = new ProjectAmenity();
          pa.projectId = saved.id;
          pa.amenityId = a.amenityId;
          if (a.availability) pa.availability = a.availability as any;
          if (a.notes !== undefined) pa.notes = a.notes;
          return pa;
        });
        await queryRunner.manager.save(ProjectAmenity, rows);
      }
      const faqs = (payload.faqs ?? [])
        .filter((f: any) => f?.question?.trim() && f?.answer?.trim())
        .map((f: any, i: number) => toFaqRow(f, saved.id, i));
      if (faqs.length) {
        await queryRunner.manager.save(
          ProjectFaq,
          faqs.map((r: any) => queryRunner.manager.create(ProjectFaq, r)),
        );
      }
      // Assign project code using DB-generated ID (same pattern as property codes and asset display IDs)
      const projectCode = generateProjectCode(saved.projectType, saved.id);
      saved.projectCode = projectCode;
      // canonicalSlug = slug-<projectcode-lowercase> for unique, SEO-friendly root URLs
      saved.canonicalSlug = `${saved.slug}-${projectCode.toLowerCase()}`;
      await queryRunner.manager.save(Project, saved);
      await queryRunner.commitTransaction();
      void revalidatePublicInventory(projectChange(saved));
      if (pendingFloorPlanKeys.length) this.storageService.deleteFiles(pendingFloorPlanKeys).catch(() => {});
      this.searchService.indexProject(saved.id).catch(() => {});
      return this.findOrFail(saved.id);
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  /** Inserts units with their furnishing links, keeping named plans from `previousByCode` when a unit omits them. */
  private async insertUnits(
    queryRunner: QueryRunner,
    id: number,
    units: CreateProjectUnitDto[],
    previousByCode: Map<string, ProjectUnit>,
    pendingFloorPlanKeys: string[],
  ) {
    if (!units.length) return;
    const rows: Record<string, unknown>[] = [];
    for (const u of units) {
      const previous = previousByCode.get(u.unitCode);
      const planInput = u.floorPlans === undefined && previous?.floorPlans !== null && previous?.floorPlans !== undefined
        ? { ...u, floorPlans: previous.floorPlans } : u;
      rows.push(await this.finalizeUnit(planInput, id, pendingFloorPlanKeys));
    }
    const savedUnits = await queryRunner.manager.save(
      ProjectUnit,
      rows.map((r) => queryRunner.manager.create(ProjectUnit, r)),
    );
    const furnishingLinks: ProjectUnitFurnishing[] = [];
    units.forEach((u, i) => {
      const ids = Array.isArray(u.furnishingItemIds) ? u.furnishingItemIds : [];
      const unitId = (savedUnits[i] as any)?.id;
      if (unitId == null) return;
      for (const furnishingItemId of ids) {
        const link = new ProjectUnitFurnishing();
        link.unitId = Number(unitId);
        link.furnishingItemId = Number(furnishingItemId);
        furnishingLinks.push(link);
      }
    });
    if (furnishingLinks.length) {
      await queryRunner.manager.save(ProjectUnitFurnishing, furnishingLinks);
    }
  }

  async update(id: number, payload: UpdateProjectDto) {
    const pendingFloorPlanKeys: string[] = [];
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      // Serialize project edits and reject stale snapshots BEFORE processing
      // media or deleting any units/relations. A preflight read alone races.
      const existing = await queryRunner.manager.findOne(Project, {
        where: { id }, lock: { mode: 'pessimistic_write' },
        select: { id: true, revision: true, projectCode: true, fieldRevisions: true },
      });
      if (!existing) throw new NotFoundException('Project not found');
      const { changedFields, changedUnitCodes } = payload;
      // Unit codes must be unique for a unit-by-unit write; otherwise fall
      // back to replacing the whole list.
      const unitCodes = payload.units?.map((u) => u.unitCode) ?? [];
      const unitByUnit = Boolean(changedUnitCodes && payload.units && new Set(unitCodes).size === unitCodes.length);
      if (payload.units !== undefined && payload.expectedRevision === undefined) {
        throw new ConflictException('This record has been updated by another staff member. Your changes were not saved — load the latest version.');
      }
      if (payload.expectedRevision !== undefined && payload.expectedRevision !== existing.revision) {
        // Older clients send no field list: any later save blocks them, as before.
        if (!changedFields) {
          throw new ConflictException('This record has been updated by another staff member. Your changes were not saved — load the latest version.');
        }
        const conflicts = findConflicts(existing.fieldRevisions, payload.expectedRevision, changedFields, unitByUnit ? changedUnitCodes : undefined);
        if (conflicts.length) throw new ConflictException(conflictMessage(conflicts));
      }
      payload.units?.forEach((u) => validateUnitFloorPlans(readUnitFloorPlans(u)));
      let slugPatch: Partial<{ slug: string; canonicalSlug: string }> = {};
      if (payload.slug) {
        const newSlug = toProjectSlug(payload.slug);
        // Keep canonicalSlug in sync: slug-<projectcode-lowercase>
        // existing.projectCode is already set; use it to rebuild canonical
        const existingCode = existing.projectCode as string | null;
        slugPatch = {
          slug: newSlug,
          canonicalSlug: existingCode ? `${newSlug}-${existingCode.toLowerCase()}` : newSlug,
        };
      }
      const { expectedRevision: _expectedRevision, changedFields: _changedFields, changedUnitCodes: _changedUnitCodes, units, amenities, faqs, galleryImageUrls: _gallery, latitude, longitude, projectAreaSqft, ...scalars } = payload;
      let builderName = scalars.builderName;
      if (scalars.builderId !== undefined) {
        if (scalars.builderId) {
          const builder = await queryRunner.manager.findOne(Builder, { where: { id: scalars.builderId } });
          if (builder) {
            builderName = builder.name;
          }
        }
      }
      const coverImageUrl = scalars.coverImageUrl ? await this.finalizeCoverImage(scalars.coverImageUrl, 'desktop') : scalars.coverImageUrl;
      const mobileCoverImageUrl = scalars.mobileCoverImageUrl ? await this.finalizeCoverImage(scalars.mobileCoverImageUrl, 'mobile') : scalars.mobileCoverImageUrl;
      // Gallery rides the watermarked pipeline on update too; untouched when
      // the payload omits it. Already-finalized keys pass through unchanged
      // (processAndUploadImage early-returns non-temp keys).
      const galleryImageUrls = payload.galleryImageUrls
        ? await this.finalizeGallery(payload.galleryImageUrls)
        : undefined;
      await queryRunner.manager.update(Project, id, {
        ...scalars,
        ...videoFields(payload.videos),
        ...(builderName !== undefined ? { builderName } : {}),
        // null clears the value; undefined leaves it untouched.
        latitude: latitude == null ? (latitude as null | undefined) : String(latitude),
        longitude: longitude == null ? (longitude as null | undefined) : String(longitude),
        projectAreaSqft: projectAreaSqft == null ? (projectAreaSqft as null | undefined) : String(projectAreaSqft),
        coverImageUrl,
        mobileCoverImageUrl,
        galleryImageUrls,
        ...slugPatch,
        // The update bumps the version column by one; stamp what it wrote.
        fieldRevisions: nextFieldRevisions(
          existing.fieldRevisions,
          existing.revision + 1,
          changedFields ?? Object.keys(payload).filter((key) => !['expectedRevision', 'changedFields', 'changedUnitCodes'].includes(key)),
          units ? (unitByUnit ? changedUnitCodes! : unitCodes) : [],
        ),
      });
      if (units && unitByUnit) {
        // Rewrite only the units this save touched; units other staff added
        // or edited in the meantime stay as they are.
        const touched = changedUnitCodes!;
        if (touched.length) {
          const previousUnits = await queryRunner.manager.find(ProjectUnit, { where: { projectId: id, unitCode: In(touched) } });
          const previousByCode = new Map(previousUnits.map((u) => [u.unitCode, u]));
          await queryRunner.manager.delete(ProjectUnit, { projectId: id, unitCode: In(touched) });
          const incoming = units.filter((u) => touched.includes(u.unitCode));
          await this.insertUnits(queryRunner, id, incoming, previousByCode, pendingFloorPlanKeys);
        }
      } else if (units) {
        // Older clients omit the new field; keep named plans for surviving units.
        const previousUnits = units.some((u) => u.floorPlans === undefined)
          ? await queryRunner.manager.find(ProjectUnit, { where: { projectId: id } }) : [];
        const previousByCode = new Map(previousUnits.map((u) => [u.unitCode, u]));
        await queryRunner.manager.delete(ProjectUnit, { projectId: id });
        await this.insertUnits(queryRunner, id, units, previousByCode, pendingFloorPlanKeys);
      }
      if (faqs !== undefined) {
        await queryRunner.manager.delete(ProjectFaq, { projectId: id });
        const faqRows = (faqs ?? [])
          .filter((f: any) => f?.question?.trim() && f?.answer?.trim())
          .map((f: any, i: number) => toFaqRow(f, id, i));
        if (faqRows.length) {
          await queryRunner.manager.save(
            ProjectFaq,
            faqRows.map((r: any) => queryRunner.manager.create(ProjectFaq, r)),
          );
        }
      }
      if (amenities !== undefined) {
        await queryRunner.manager.delete(ProjectAmenity, { projectId: id });
        if (amenities.length) {
          const rows = amenities.map((a) => {
            const pa = new ProjectAmenity();
            pa.projectId = id;
            pa.amenityId = a.amenityId;
            if (a.availability) pa.availability = a.availability as any;
            if (a.notes !== undefined) pa.notes = a.notes;
            return pa;
          });
          await queryRunner.manager.save(ProjectAmenity, rows);
        }
      }
      await queryRunner.commitTransaction();
      const saved = await this.findOrFail(id);
      void revalidatePublicInventory(projectChange(saved));
      if (pendingFloorPlanKeys.length) this.storageService.deleteFiles(pendingFloorPlanKeys).catch(() => {});
      this.searchService.indexProject(id).catch(() => {});
      return saved;
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  async updateStatus(id: number, status: string) {
    const project = await this.findOrFail(id);
    await this.projectRepository.update(id, { status: status as any });
    this.searchService.indexProject(id).catch(() => {});
    void revalidatePublicInventory(projectChange(project));
    return this.findOrFail(id);
  }

  async remove(id: number) {
    const project = await this.findOrFail(id);
    await this.projectRepository.delete(id);
    this.searchService.deleteProject(id).catch(() => {});
    void revalidatePublicInventory(projectChange(project));
    return { deleted: true };
  }

  async getSeo(id: number) {
    await this.findOrFail(id);
    const row = await this.seoRepository.findOne({ where: { projectId: id } });
    return row ?? { projectId: id, seoData: {} };
  }

  async upsertSeo(id: number, seoData: ProjectSeoData, verificationStatus?: string, approvalStatus?: string) {
    await this.findOrFail(id);
    const existing = await this.seoRepository.findOne({ where: { projectId: id } });
    if (!existing) {
      return this.seoRepository.save(this.seoRepository.create({ projectId: id, seoData, verificationStatus: verificationStatus ?? 'Pending', approvalStatus: approvalStatus ?? 'Pending' }));
    }
    existing.seoData = seoData;
    if (verificationStatus) existing.verificationStatus = verificationStatus;
    if (approvalStatus) existing.approvalStatus = approvalStatus;
    return this.seoRepository.save(existing);
  }
}
