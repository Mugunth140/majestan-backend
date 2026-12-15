import { Lead } from '../../database/entities/lead.entity';
import { createHash } from 'node:crypto';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { CreateEnquiryDto } from './dto/create-enquiry.dto';
import {
  CreatePropertyEnquiryDto,
  VISIT_SLOTS,
} from './dto/create-property-enquiry.dto';
import { CreateProjectEnquiryDto } from './dto/create-project-enquiry.dto';
import { CreatePropertySubmissionDto } from './dto/create-property-submission.dto';
import {
  CrmForwardingService,
  propertyLabelFromPageUrl,
} from './crm-forwarding.service';

/** 'YYYY-MM-DD' — the only visit-date form we accept; @IsDateString() also
 * admits compact-ISO ('20261005'), which breaks lexicographic date compares. */
const VISIT_DATE_FORMAT = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Mirrors the site's inventoryAvailability(): a listing is on the market only
 * while its status is 'available' (properties) or 'published' (projects).
 * Off-market listings keep taking enquiries, as requests for alternatives,
 * but never site visits.
 */
function isOffMarket(status: string | null | undefined): boolean {
  const value = String(status ?? '')
    .trim()
    .toLowerCase();
  return value !== '' && value !== 'available' && value !== 'published';
}
const OFF_MARKET_VISIT_ERROR =
  'This listing is no longer active, so site visits are closed';

/**
 * CRM lead source for each general-enquiry form, keyed by the `source` the
 * site frontend sends. Staff see this label on the lead, so it names the page
 * the visitor filled the form on.
 */
const ENQUIRY_SOURCE_LABELS: Record<string, string> = {
  liaisoning_cta: 'Website – Liaisoning page',
  property_management_cta: 'Website – Property Management page',
  brokerage_cta: 'Website – Brokerage page',
  nri_cta: 'Website – NRI Services page',
  financial_assistance_cta: 'Website – Financial Assistance page',
  contact_page: 'Website – Contact page',
  whatsapp_updates: 'Website – WhatsApp updates sign-up',
};

/** Label for a general enquiry; forms that send no known source get a generic one. */
export function enquirySourceLabel(source?: string): string {
  return (source && ENQUIRY_SOURCE_LABELS[source]) || 'Website – Enquiry form';
}

const ORPHAN_PROPERTY_ID = 999; // 'Legacy Unmapped Property' — designated fallback, see migration 1779100000000.

/**
 * Today as 'YYYY-MM-DD' in the runtime's local timezone — exactly the form
 * VISIT_DATE_FORMAT accepts, so the lexicographic past-date compare against it
 * is sound. Assembled from the date parts instead of
 * `toLocaleDateString('en-CA')`, which silently degrades to 'M/D/YYYY' on a
 * Node build shipped without full ICU data and would corrupt that compare.
 */
function todayAsCalendarDate(): string {
  const now = new Date();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${mm}-${dd}`;
}

/**
 * Latest bookable visit date: 3 calendar months from today, 'YYYY-MM-DD'.
 * Mirrors site frontend maxVisitDate() in src/lib/visit-slots.ts.
 */
function maxVisitDate(): string {
  const d = new Date();
  d.setMonth(d.getMonth() + 3);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

@Injectable()
export class LeadsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly crmForwarding: CrmForwardingService,
  ) {}

  /**
   * Strips formatting, drops a `91` country code or leading trunk `0`, and
   * clamps to the last 10 digits — the shape the `leads.phone` column and the
   * CRM `whatsapp` field both expect.
   */
  private normalizePhoneForInsert(raw: string): string {
    const digitsOnlyForInsert = raw.replace(/\D/g, '');
    let normalizedMobile = digitsOnlyForInsert;
    if (normalizedMobile.length === 12 && normalizedMobile.startsWith('91')) {
      normalizedMobile = normalizedMobile.slice(2);
    } else if (
      normalizedMobile.length === 11 &&
      normalizedMobile.startsWith('0')
    ) {
      normalizedMobile = normalizedMobile.slice(1);
    }
    if (normalizedMobile.length > 10) {
      normalizedMobile = normalizedMobile.slice(-10);
    }
    return normalizedMobile;
  }

  async createEnquiry(payload: CreateEnquiryDto) {
    if (payload.source === 'whatsapp_popup') {
      const trimmedName = payload.name?.trim() ?? '';
      const trimmedPhone = payload.phone?.trim() ?? '';
      if (!trimmedName || !trimmedPhone) {
        throw new BadRequestException(
          'Name and phone are required for WhatsApp enquiries',
        );
      }
    }

    let contextLine: string | null = null;
    if (payload.source === 'whatsapp_popup') {
      const detail = [
        payload.listingType,
        payload.propertyType,
        payload.location,
      ]
        .filter(Boolean)
        .join(' / ');
      contextLine = `[whatsapp_popup] ${payload.pageUrl ?? ''} | ${detail}`;
    }

    const rawPhone = payload.phone ?? '';
    const normalizedMobile = this.normalizePhoneForInsert(rawPhone);

    // The unified schema requires a property link. Generic (property-less)
    // enquiries point at the designated orphan bucket instead of an arbitrary
    // listing — see ORPHAN_PROPERTY_ID.
    const propertyRow = { id: ORPHAN_PROPERTY_ID };

    const result = await this.dataSource
      .createQueryBuilder()
      .insert()
      .into('leads')
      .values({
        // NOTE: keys must be entity property names (camelCase), not column
        // names — the Lead entity maps propertyId/userId to property_id/user_id.
        // This lead is not about a specific listing: it is filed against the
        // orphan bucket, so the true enquiry context lives in message (and the
        // structured copy in CRM).
        propertyId: propertyRow.id,
        userId: null,
        name: (payload.name ?? '').trim().slice(0, 255),
        email: (payload.email ?? '').slice(0, 255),
        phone: normalizedMobile,
        message:
          [contextLine, payload.message].filter(Boolean).join('\n') ||
          '(no message)',
        status: 'new',
      })
      .execute();

    const insertedId =
      Number(result?.identifiers[0]?.id) ||
      Number((result?.raw as { insertId?: number }|undefined)?.insertId);

    if (payload.source === 'whatsapp_popup' && payload.phone) {
      const trimmed = (payload.name ?? '').trim();
      const digitsOnly = payload.phone.replace(/\D/g, '');
      let mobile = digitsOnly;
      if (mobile.length === 12 && mobile.startsWith('91')) {
        mobile = mobile.slice(2);
      } else if (mobile.length === 11 && mobile.startsWith('0')) {
        mobile = mobile.slice(1);
      }
      if (mobile.length > 10) {
        mobile = mobile.slice(-10);
      }
      void this.crmForwarding
        .forwardEnquiry({
          name: trimmed,
          mobile,
          email: payload.email,
          source: 'Website – WhatsApp popup',
          propertyType:
            payload.propertyType ??
            propertyLabelFromPageUrl(payload.pageUrl) ??
            undefined,
          listingType: payload.listingType,
          location: payload.location,
          preferences: {
            pageUrl: payload.pageUrl,
            listingType: payload.listingType,
            location: payload.location,
            source: 'whatsapp_popup',
            whatsappOptIn: payload.whatsappOptIn ?? true,
          },
        })
        .catch(() => undefined);
    } else if (normalizedMobile) {
      // Every other general enquiry (service pages, contact page, home page
      // listing cards) goes to the CRM too: before this they were only stored
      // here, where staff never saw them. The visitor's message travels as
      // `notes`, which the CRM keeps as a note on the lead.
      void this.crmForwarding
        .forwardEnquiry({
          name: (payload.name ?? '').trim(),
          mobile: normalizedMobile,
          email: payload.email || undefined,
          source: enquirySourceLabel(payload.source),
          propertyType: payload.propertyType,
          listingType: payload.listingType,
          notes: payload.message?.trim() || undefined,
          // The visitor ticked "I agree to receive updates via WhatsApp".
          ...(payload.whatsappOptIn
            ? {
                preferences: {
                  source: payload.source,
                  whatsappOptIn: true,
                },
              }
            : {}),
        })
        .catch(() => undefined);
    }

    return {
      id: insertedId,
      submitted: true,
    };
  }

  async createPropertyEnquiry(
    payload: CreatePropertyEnquiryDto,
    userId: number | null,
  ) {
    if (!payload.name?.trim() || !payload.phone?.trim()) {
      throw new BadRequestException('Name and phone are required');
    }
    if (payload.intent === 'site_visit') {
      if (!payload.visitDate || !payload.visitSlot) {
        throw new BadRequestException('Visit date and time slot are required');
      }
      if (!VISIT_DATE_FORMAT.test(payload.visitDate)) {
        throw new BadRequestException('Invalid visit date');
      }
      if (payload.visitDate < todayAsCalendarDate()) {
        throw new BadRequestException('Visit date cannot be in the past');
      }
      if (payload.visitDate > maxVisitDate()) {
        throw new BadRequestException(
          'Visit date cannot be more than 3 months ahead',
        );
      }
      if (!(VISIT_SLOTS as readonly string[]).includes(payload.visitSlot)) {
        throw new BadRequestException('Invalid visit slot');
      }
    }

    const normalizedMobile = this.normalizePhoneForInsert(payload.phone ?? '');

    // The property is resolved from the DB by id, never from the client's
    // propertyCode/slug — those are attacker-controlled.
    const propertyRow = await this.dataSource
      .createQueryBuilder()
      .from('properties', 'p')
      .select('p.id', 'id')
      .addSelect('p.property_code', 'propertyCode')
      .addSelect('p.slug', 'slug')
      .addSelect('p.property_type', 'propertyType')
      .addSelect('p.status', 'status')
      .where('p.id = :id', { id: payload.propertyId })
      .getRawOne<{
        id: number;
        propertyCode: string | null;
        slug: string | null;
        propertyType: string | null;
        status?: string | null;
      }>();
    if (!propertyRow) {
      throw new BadRequestException('Property not found');
    }
    const offMarket = isOffMarket(propertyRow.status);
    if (offMarket && payload.intent === 'site_visit') {
      throw new BadRequestException(OFF_MARKET_VISIT_ERROR);
    }

    const contextLine =
      `[property_page] ${propertyRow.propertyCode ?? payload.propertyId} ${propertyRow.slug ?? ''}`.trim();
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          'property',
          payload.propertyId,
          userId,
          normalizedMobile,
          payload.name?.trim(),
          payload.email || '',
          payload.message || '',
          payload.intent,
          payload.visitDate || '',
          payload.visitSlot || '',
        ]),
      )
      .digest('hex');
    const builder = this.dataSource
      .createQueryBuilder()
      .insert()
      .into('leads')
      .values({
        propertyId: propertyRow.id,
        userId,
        name: (payload.name ?? '').trim().slice(0, 255),
        email: (payload.email ?? '').slice(0, 255),
        phone: normalizedMobile,
        message:
          [contextLine, payload.message].filter(Boolean).join('\n') ||
          '(no message)',
        status: 'new',
        analyticsSubmissionId: payload.analyticsSubmissionId,
        analyticsSubmissionHash: payload.analyticsSubmissionId
          ? fingerprint
          : undefined,
        analyticsSessionId: payload.analyticsSessionId,
        analyticsPageId: payload.analyticsPageId,
        analyticsIntent: payload.intent,
      });
    let result: Awaited<ReturnType<typeof builder.execute>> | null=null;
    try{result=await builder.execute();}catch(error){
      if(!payload.analyticsSubmissionId||!error||typeof error!=='object'||!('code' in error)||error.code!=='ER_DUP_ENTRY')throw error;
    }

    let insertedId =
      Number(result?.identifiers[0]?.id) ||
      Number((result?.raw as { insertId?: number }|undefined)?.insertId);

    if (!insertedId && payload.analyticsSubmissionId) {
      const prior = await this.dataSource
        .getRepository(Lead)
        .findOne({
          where: { analyticsSubmissionId: payload.analyticsSubmissionId },
        });
      if (
        !prior ||
        prior.userId !== userId ||
        prior.analyticsSubmissionHash !== fingerprint
      )
        throw new BadRequestException(
          'Submission ID conflicts with another enquiry',
        );
      insertedId = prior.id;
    }
    void this.crmForwarding
      .forwardEnquiry({
        analyticsSubmissionId: payload.analyticsSubmissionId,
        analyticsSessionId: payload.analyticsSessionId,
        analyticsPageId: payload.analyticsPageId,
        name: (payload.name ?? '').trim(),
        mobile: normalizedMobile,
        email: payload.email,
        source: 'Website – Property page',
        propertyType: propertyRow.propertyType ?? undefined,
        intent: payload.intent,
        // Visit fields are meaningful only for a visit intent, and the guard
        // above is what makes them trustworthy (exact YYYY-MM-DD). A stray
        // visitDate on an enquiry is meaningless data: the DTO's
        // @IsDateString() lets a full ISO datetime through, which MySQL strict
        // mode rejects for the CRM's DATE column — and since this forward is
        // fire-and-forget, that error is only ever logged and the lead is lost.
        ...(payload.intent === 'site_visit'
          ? { visitDate: payload.visitDate, visitSlot: payload.visitSlot }
          : {}),
        propertyId: propertyRow.id,
        propertyCode: propertyRow.propertyCode ?? undefined,
        propertySlug: propertyRow.slug ?? undefined,
        preferences: {
          pageUrl: undefined,
          source: 'property_page',
          ...(offMarket ? { wantsAlternatives: true } : {}),
        },
      })
      .catch(() => undefined);

    return { id: insertedId, submitted: true };
  }

  async createProjectEnquiry(
    payload: CreateProjectEnquiryDto,
    userId: number | null,
  ) {
    if (!payload.name?.trim() || !payload.phone?.trim()) {
      throw new BadRequestException('Name and phone are required');
    }
    if (payload.intent === 'site_visit') {
      if (!payload.visitDate || !payload.visitSlot) {
        throw new BadRequestException('Visit date and time slot are required');
      }
      if (!VISIT_DATE_FORMAT.test(payload.visitDate)) {
        throw new BadRequestException('Invalid visit date');
      }
      if (payload.visitDate < todayAsCalendarDate()) {
        throw new BadRequestException('Visit date cannot be in the past');
      }
      if (payload.visitDate > maxVisitDate()) {
        throw new BadRequestException(
          'Visit date cannot be more than 3 months ahead',
        );
      }
      if (!(VISIT_SLOTS as readonly string[]).includes(payload.visitSlot)) {
        throw new BadRequestException('Invalid visit slot');
      }
    }

    const normalizedMobile = this.normalizePhoneForInsert(payload.phone ?? '');

    // The project is resolved from the DB by id, never from the client's
    // projectCode/slug — those are attacker-controlled.
    const projectRow = await this.dataSource
      .createQueryBuilder()
      .from('projects', 'p')
      .select('p.id', 'id')
      .addSelect('p.project_code', 'projectCode')
      .addSelect('p.slug', 'slug')
      .addSelect('p.project_type', 'projectType')
      .addSelect('p.status', 'status')
      .where('p.id = :id', { id: payload.projectId })
      .getRawOne<{
        id: number;
        projectCode: string | null;
        slug: string | null;
        projectType: string | null;
        status?: string | null;
      }>();
    if (!projectRow) {
      throw new NotFoundException('Project not found');
    }
    const offMarket = isOffMarket(projectRow.status);
    if (offMarket && payload.intent === 'site_visit') {
      throw new BadRequestException(OFF_MARKET_VISIT_ERROR);
    }

    const contextLine =
      `[project_page] ${projectRow.projectCode ?? payload.projectId} ${projectRow.slug ?? ''}`.trim();
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          'project',
          payload.projectId,
          userId,
          normalizedMobile,
          payload.name?.trim(),
          payload.email || '',
          payload.message || '',
          payload.intent,
          payload.visitDate || '',
          payload.visitSlot || '',
        ]),
      )
      .digest('hex');
    const builder = this.dataSource
      .createQueryBuilder()
      .insert()
      .into('leads')
      .values({
        propertyId: null,
        projectId: projectRow.id,
        userId,
        name: (payload.name ?? '').trim().slice(0, 255),
        email: (payload.email ?? '').slice(0, 255),
        phone: normalizedMobile,
        message:
          [contextLine, payload.message].filter(Boolean).join('\n') ||
          '(no message)',
        status: 'new',
        analyticsSubmissionId: payload.analyticsSubmissionId,
        analyticsSubmissionHash: payload.analyticsSubmissionId
          ? fingerprint
          : undefined,
        analyticsSessionId: payload.analyticsSessionId,
        analyticsPageId: payload.analyticsPageId,
        analyticsIntent: payload.intent,
      });
    let result: Awaited<ReturnType<typeof builder.execute>> | null=null;
    try{result=await builder.execute();}catch(error){
      if(!payload.analyticsSubmissionId||!error||typeof error!=='object'||!('code' in error)||error.code!=='ER_DUP_ENTRY')throw error;
    }

    let insertedId =
      Number(result?.identifiers[0]?.id) ||
      Number((result?.raw as { insertId?: number }|undefined)?.insertId);

    if (!insertedId && payload.analyticsSubmissionId) {
      const prior = await this.dataSource
        .getRepository(Lead)
        .findOne({
          where: { analyticsSubmissionId: payload.analyticsSubmissionId },
        });
      if (
        !prior ||
        prior.userId !== userId ||
        prior.analyticsSubmissionHash !== fingerprint
      )
        throw new BadRequestException(
          'Submission ID conflicts with another enquiry',
        );
      insertedId = prior.id;
    }
    void this.crmForwarding
      .forwardEnquiry({
        analyticsSubmissionId: payload.analyticsSubmissionId,
        analyticsSessionId: payload.analyticsSessionId,
        analyticsPageId: payload.analyticsPageId,
        name: (payload.name ?? '').trim(),
        mobile: normalizedMobile,
        email: payload.email,
        source: 'Website – Project page',
        propertyType: projectRow.projectType ?? undefined,
        intent: payload.intent,
        // Same trust rule as the property flow: visit fields forward only for a
        // visit intent (exact YYYY-MM-DD); a stray visitDate on an enquiry is
        // meaningless data the CRM's DATE column would reject.
        ...(payload.intent === 'site_visit'
          ? { visitDate: payload.visitDate, visitSlot: payload.visitSlot }
          : {}),
        projectId: projectRow.id,
        projectCode: projectRow.projectCode ?? undefined,
        projectSlug: projectRow.slug ?? undefined,
        preferences: {
          pageUrl: undefined,
          source: 'project_page',
          ...(offMarket ? { wantsAlternatives: true } : {}),
        },
      })
      .catch(() => undefined);

    return { id: insertedId, submitted: true };
  }

  async createPropertySubmission(payload: CreatePropertySubmissionDto) {
    const result = await this.dataSource
      .createQueryBuilder()
      .insert()
      .into('propertydetails')
      .values({
        name: payload.name ?? null,
        email: payload.email ?? null,
        phone: payload.phone ?? null,
        property_type: payload.propertyType ?? null,
        listing_type: payload.listingType ?? null,
        location: payload.location ?? null,
        message: payload.message ?? null,
        status: 1,
      })
      .execute();

    const insertedId =
      Number(result?.identifiers[0]?.id) ||
      Number((result?.raw as { insertId?: number }|undefined)?.insertId);

    return {
      id: insertedId,
      submitted: true,
    };
  }
}
