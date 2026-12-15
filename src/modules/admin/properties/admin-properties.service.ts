import { applyCrmPropertyFilters } from './crm-property-filters';
import { revalidatePublicInventory } from "../../../common/frontend-revalidation";
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { isSameVersion } from './property-version';
import { DataSource, EntityManager, In } from 'typeorm';

/**
 * Run an async map with at most `concurrency` promises in-flight at once.
 * Prevents unbounded Promise.all() from saturating memory on large image uploads.
 */
async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await fn(items[idx], idx);
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, worker);
  await Promise.all(workers);
  return results;
}
import { Property, PropertyStatus, PropertyType } from '../../../database/entities/property.entity';
import { PropertyDetails } from '../../../database/entities/property-details.entity';
import { PropertyLocation } from '../../../database/entities/property-location.entity';
import { PropertyAmenity } from '../../../database/entities/property-amenity.entity';
import { PropertyFurnishing } from '../../../database/entities/property-furnishing.entity';
import { PropertyUnit } from '../../../database/entities/property-unit.entity';
import { PropertyFile } from '../../../database/entities/property-file.entity';
import { PropertyImage } from '../../../database/entities/property-image.entity';
import { PropertyFaq } from '../../../database/entities/property-faq.entity';
import { FileEntity, StorageProvider } from '../../../database/entities/file.entity';
import { PropertyDocumentType } from '../../../database/entities/property-file.entity';
import { CreatePropertyDto } from './dto/create-property.dto';
import { AdminPropertyQueryDto } from './dto/admin-property-query.dto';

import { generateSeoSlug, normalizeSeoSlug, getPropertyTypeCode, enforceSlugSuffix } from '../../properties/utils/property-slug.util';
import { buildRentSlug } from '../../properties/utils/rent-slug.util';

function toSlug(value: string): string {
  return value.trim().toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

import { Sublocation } from '../../../database/entities/sublocation.entity';
import { City } from '../../../database/entities/city.entity';
import { StorageService } from '../../storage/storage.service';
import { SearchService } from '../../search/search.service';

function validatePgCapacity(pg: {roomType?: string;sharingCount?: number;totalCapacity?:number;availableCapacity?:number}|null|undefined) {
 if (!pg) return;
 if (pg.roomType === 'Sharing' && pg.sharingCount != null && pg.sharingCount < 2) throw new BadRequestException('A shared room needs at least two occupants.');
 if (pg.totalCapacity != null && pg.availableCapacity != null && pg.availableCapacity > pg.totalCapacity) throw new BadRequestException('Available capacity cannot exceed total capacity.');
}

function powerSupplyHpFromCapacity(value: unknown): number | null {
  const match = String(value ?? '').match(/^\s*(\d+(?:\.\d+)?)\s*HP\s*$/i);
  const amount = match ? Number(match[1]) : NaN;
  return Number.isFinite(amount) && amount > 0 ? amount : null;
}

@Injectable()
export class AdminPropertiesService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly storageService: StorageService,
    private readonly searchService: SearchService,
  ) {}

  async list(propertyType: string, query: AdminPropertyQueryDto) {
    const qb = this.dataSource.getRepository(Property).createQueryBuilder('p')
      .leftJoinAndSelect('p.propertyImages', 'images', 'images.isPrimary = true');
    
    if (propertyType && propertyType !== 'all') {
      qb.where('p.propertyType = :propertyType', { propertyType });
    }
    
    if (query.listingType) {
      qb.andWhere('p.listingType = :listingType', { listingType: query.listingType });
    }
    
    // Pagination (defaults to 0, 10)
    const page = query.page || 1;
    const limit = query.limit || 10;
    qb.skip((page - 1) * limit).take(limit);

    if (query.search) {
      qb.andWhere('(p.title LIKE :search OR p.propertyCode LIKE :search OR p.city LIKE :search)', { search: `%${query.search}%` });
    }

    const [data, total] = await qb.getManyAndCount();
    
    const mappedData = await Promise.all(data.map(async p => {
      // TypeORM leftJoinAndSelect populates the relation, but it's still wrapped in a Promise
      const images = await p.propertyImages || [];
      return {
        ...p,
        propertyImages: this.storageService.resolveImageUrls(images)
      };
    }));

    return { items: mappedData, total, propertyType, page, limit };
  }

  /**
   * Cross-type list for CRM consumption. Supports status (incl. 'archived'
   * = explicitly archived or legacy unavailable), free-text search, listing type and city.
   */
  async listAll(query: AdminPropertyQueryDto) {
    const qb = this.dataSource.getRepository(Property).createQueryBuilder('p')
      .leftJoinAndSelect('p.propertyImages', 'images', 'images.isPrimary = true')
      .addSelect('p.uploadedByCrmUserId')
      .leftJoin('p.propertyLocations', 'pl')
      .leftJoin('pl.sublocation', 'sl')
      .leftJoin('sl.city', 'c')
      .addSelect(['c.id', 'c.cityName', 'sl.id', 'sl.localityName']);

    // Site submissions stay in review until approved, including an owner
    // submission temporarily marked unavailable while staff edit it.
    const ownerReview = "(COALESCE(p.source, 'staff') = :ownerSource AND COALESCE(p.approvalStatus, 'Pending') = :pendingApproval AND p.status IN (:...reviewStatuses))";
    const reviewParams = { ownerSource: 'owner-post', pendingApproval: 'Pending', reviewStatuses: ['available', 'unavailable'] };
    if (query.statusFilter === 'review') {
      qb.where(ownerReview, reviewParams);
    } else if (query.statusFilter === 'archived') {
      qb.where(`p.status IN ('archived','unavailable')`).andWhere(`NOT ${ownerReview}`, reviewParams);
    } else if (query.statusFilter) {
      // "available" is the CRM's Available tab (still listed, sold or rented);
      // "listed" narrows it to the ones that can still be booked.
      if (query.statusFilter === 'available') qb.where("p.status IN ('available','sold','rented')");
      else if (query.statusFilter === 'listed') qb.where("p.status = 'available'");
      else qb.where('p.status = :status', { status: query.statusFilter });
      if (query.statusFilter === 'available' || query.statusFilter === 'listed') qb.andWhere(`NOT ${ownerReview}`, reviewParams);
    }

    if (query.listingType) {
      qb.andWhere('p.listingType = :listingType', { listingType: query.listingType });
    }

    if (query.propertyType) {
      qb.andWhere('p.propertyType = :propertyType', { propertyType: query.propertyType });
    }

    if (query.cityId) {
      qb.andWhere('c.id = :cityId', { cityId: query.cityId });
    }

    if (query.search) {
      qb.andWhere(
        '(p.title LIKE :search OR p.propertyCode LIKE :search OR p.city LIKE :search OR p.ownerName LIKE :search)',
        { search: `%${query.search}%` },
      );
    }

    applyCrmPropertyFilters(qb, query);

    const page = query.page || 1;
    const limit = query.limit || 10;
    qb.orderBy('p.createdAt', 'DESC').addOrderBy('p.id', 'DESC');
    qb.skip((page - 1) * limit).take(limit);

    const [data, total] = await qb.getManyAndCount();

    // NOTE: the list query joins pl/sl/c without selecting them, so
    // p.propertyLocations is never populated — fetch each property's first
    // location explicitly or localityName/cityName silently degrade to null.
    // One query for the whole page, first by (property_id, location_id) as
    // findOne picked it; a findOne per row cost two queries each.
    const firstLocs = new Map<number, PropertyLocation>();
    if (data.length > 0) {
      const locs = await this.dataSource.getRepository(PropertyLocation).find({
        where: { propertyId: In(data.map((p) => p.id)) },
        relations: { sublocation: { city: true } },
        order: { propertyId: 'ASC', locationId: 'ASC' },
      });
      for (const loc of locs) if (!firstLocs.has(loc.propertyId)) firstLocs.set(loc.propertyId, loc);
    }

    const items = await Promise.all(data.map(async (p: any) => {
      const images = await p.propertyImages || [];
      const firstLoc = firstLocs.get(p.id);
      const sub = firstLoc?.sublocation ?? null;
      const city = sub?.city ?? null;
      return {
        ...p,
        propertyImages: this.storageService.resolveImageUrls(images),
        cityId: city?.id ?? null,
        cityName: city?.cityName ?? p.city,
        sublocationId: sub?.id ?? null,
        localityName: sub?.localityName ?? null,
      };
    }));

    return { items, total, page, limit };
  }

  /**
   * Type-agnostic lookup for CRM consumption (CRM knows only the numeric id).
   */
  async detailsById(id: number) {
    const row = await this.dataSource
      .getRepository(Property)
      .findOne({ where: { id } });
    if (!row) {
      throw new NotFoundException(`Property with ID ${id} not found`);
    }
    return this.details(row.propertyType, id);
  }

  async details(propertyType: string, id: number) {
    const record = await this.dataSource.getRepository(Property).findOne({
      // The CRM editor loads the same independent collections as public
      // details; fetch them separately instead of a Cartesian result set.
      relationLoadStrategy: 'query',
      where: { id, propertyType: propertyType as PropertyType },
      relations: [
        'propertyDetails',
        'propertyLocations',
        'propertyLocations.sublocation',
        'propertyAmenities',
        'propertyFurnishings',
        'propertyFurnishings.furnishingItem',
        'propertyUnits',
        'propertyFiles',
        'propertyImages',
        'faqs',
      ],
    });

    if (!record) {
      throw new NotFoundException(`Property with ID ${id} not found`);
    }

    const contactRecord = await this.dataSource.getRepository(Property).findOne({ where: { id }, select: { id: true, contactDetails: true } });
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
      record.propertyDetails,
      record.propertyLocations,
      record.propertyAmenities,
      record.propertyFurnishings,
      record.propertyUnits,
      record.propertyFiles,
      record.propertyImages,
      record.faqs,
    ]);

    const propertyAmenities = propertyAmenitiesRaw ? await Promise.all(
      propertyAmenitiesRaw.map(async (pa) => {
        const amenity = await pa.amenity;
        return { ...pa, amenity };
      })
    ) : [];

    const propertyFurnishings = propertyFurnishingsRaw ? await Promise.all(
      propertyFurnishingsRaw.map(async (pf: any) => {
        const furnishingItem = await pf.furnishingItem;
        return { ...pf, furnishingItem };
      })
    ) : [];

    const propertyDocuments = propertyFiles ? await Promise.all(
      propertyFiles.map(async (pf: any) => {
        const file = await pf.file;
        return {
          ...pf,
          file: file ? { ...file, fileUrl: this.storageService.generateReadUrl(file.fileUrl) } : null,
        };
      })
    ) : [];

    if (propertyDetails?.floorPlanImages) {
      propertyDetails.floorPlanImages = this.storageService.resolveImageUrls(
        propertyDetails.floorPlanImages as any
      );
    }

    return {
      ...record,
      contactDetails: contactRecord?.contactDetails ?? null,
      propertyDetails,
      propertyLocations,
      propertyAmenities,
      propertyFurnishings,
      propertyUnits,
      propertyFiles: propertyDocuments,
      propertyImages: this.storageService.resolveImageUrls(propertyImages || []),
      faqs,
    };
  }

  async create(propertyType: string, payload: CreatePropertyDto & { source?: 'staff' | 'owner-post' }) {
    if (propertyType === 'pg_service_apartment' && payload.listingType !== 'Rent') {
      throw new BadRequestException('PG / Service Apartment is available for Rent only.');
    }
    if (['investment_property', 'farm_house'].includes(propertyType) && payload.listingType === 'Rent') {
      throw new BadRequestException('This property type is available for Buy only.');
    }
    const ownerTempKeys: string[] = [];
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const selectedLocation = await this.resolveLocation(
        queryRunner.manager,
        payload,
      );

      // 1. Create Base Property
      const property = new Property();
      Object.assign(property, {
        propertyCode: payload.propertyCode || `PROP-${Date.now()}`,
        slug: `temp-slug-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
        title: payload.title,
        uploadedByCrmUserId: payload.uploadedByCrmUserId ?? null,
        source: payload.source || 'staff',
        description: payload.description,
        price: payload.price,
        propertyType: propertyType as PropertyType,
        listingType: payload.listingType || 'Sell',
        status: payload.status,
        city: selectedLocation.city.cityName,
        state: selectedLocation.city.stateName,
        country: selectedLocation.city.countryName,
        ownerId: payload.ownerId,
        builderName: payload.builderName,
        propertyCondition: payload.propertyCondition,
        ownershipType: payload.ownershipType,
        reraNumber: payload.reraNumber,
        projectName: payload.projectName,
        negotiable: payload.negotiable ?? false,
        petFriendly: payload.petFriendly ?? false,
        drainageFacility: payload.drainageFacility ?? false,
        maintenanceCharges: payload.maintenanceCharges,
        securityDeposit: payload.securityDeposit,
        bookingAmount: payload.bookingAmount,
        brokerageType: payload.brokerageType || 'no_brokerage',
        brokerageValue: payload.brokerageValue,
        availableFrom: payload.availableFrom ? new Date(payload.availableFrom) : null,
        availableUntil: payload.availableUntil ? new Date(payload.availableUntil) : null,
        verificationStatus: payload.verificationStatus || 'Pending',
        approvalStatus: payload.approvalStatus || 'Pending',
        metaTitle: payload.metaTitle,
        metaDescription: payload.metaDescription,
        metaKeywords: payload.metaKeywords,
        contactDetails: payload.contactDetails,
        ownerName: payload.ownerName,
        ownerEmail: payload.ownerEmail,
        ownerPhone: payload.ownerPhone,
        // ── CRM-only operational fields ──
        alternateName: payload.alternateName,
        alternatePhone: payload.alternatePhone,
        alternateEmail: payload.alternateEmail,
        transactionType: payload.transactionType,
        handoverDate: payload.handoverDate,
        roadName: payload.roadName,
        roadAccess: payload.roadAccess,
        tenantOccupied: payload.tenantOccupied,
        saleType: payload.saleType,
        agentName: payload.agentName,
        agencyName: payload.agencyName,
        commissionTerms: payload.commissionTerms,
        expectedSalePrice: payload.expectedSalePrice,
        pricePerSqft: payload.pricePerSqft,
        monthlyRent: payload.monthlyRent,
        lockInPeriod: payload.lockInPeriod,
        taxes: payload.taxes,
        registrationCharge: payload.registrationCharge,
        modeOfPayment: payload.modeOfPayment,
        timeForRegistration: payload.timeForRegistration,
        remark: payload.remark,
        demandArea: payload.demandArea,
        rentalYield: payload.rentalYield,
        comparativePrice: payload.comparativePrice,
        marketPrice: payload.marketPrice,
        ownershipTitleVerified: payload.ownershipTitleVerified,
        encumbranceCertificate: payload.encumbranceCertificate,
        rentalAgreementDraft: payload.rentalAgreementDraft,
        tslrFmb: payload.tslrFmb,
        taxReceipt: payload.taxReceipt,
        ebReceipt: payload.ebReceipt,
        pattaChitta: payload.pattaChitta,
        approvals: payload.approvals,
        financeFacing: payload.financeFacing,
        hypothecation: payload.hypothecation,
        deviation: payload.deviation,
        attachment1: payload.attachment1,
        attachment2: payload.attachment2,
        attachment3: payload.attachment3,
        attachment4: payload.attachment4,
        attachment5: payload.attachment5,
        attachment6: payload.attachment6,
        // ── Industrial porting anchors (TEMP, industrial only) ──
        legacySourceId: payload.legacySourceId,
        legacyRowNo: payload.legacyRowNo,
        availableVisitTime: payload.availableVisitTime,
      });
      let savedProperty = await queryRunner.manager.save(property);
      
      // Update with correct slug and propertyCode now that we have ID
      if (payload.slug) {
         savedProperty.slug = enforceSlugSuffix(payload.slug, savedProperty.propertyType, savedProperty.id);
      } else {
         savedProperty.slug = generateSeoSlug(savedProperty.title, savedProperty.propertyType, savedProperty.id);
      }

      if (!payload.propertyCode) {
         const prefix = getPropertyTypeCode(savedProperty.propertyType).toUpperCase();
         savedProperty.propertyCode = `${prefix}${String(savedProperty.id).padStart(3, '0')}`;
      }

      savedProperty = await queryRunner.manager.save(savedProperty);

      // 2. Create Details
      validatePgCapacity(payload.details?.curationDetails?.pgDetails);
      if (payload.details) {
        if (payload.details.curationDetails?.portions?.length && payload.details.numberOfPortions != null
          && payload.details.curationDetails.portions.reduce((sum, p) => sum + p.count, 0) !== payload.details.numberOfPortions) throw new BadRequestException('Portion configuration counts must equal No of Portions.');
        const details = new PropertyDetails();
        Object.assign(details, {
          curationDetails: payload.details.curationDetails,
          measurementUnits: payload.details.measurementUnits,
          plotFacing: payload.details.plotFacing,
          hasGroundFloor: payload.details.hasGroundFloor,
          numberOfPortions: payload.details.numberOfPortions ?? (payload.details.curationDetails?.portions?.length ? payload.details.curationDetails.portions.reduce((sum, p) => sum + p.count, 0) : undefined),
          fundedBy: payload.details.fundedBy,
          specialPurpose: payload.details.specialPurpose,
          containerAccess: payload.details.containerAccess,
          laborRooms: payload.details.laborRooms,
          toilets: payload.details.toilets,
          boreWellCount: payload.details.boreWellCount,
          plotBoundaries: payload.details.plotBoundaries,
          bedrooms: payload.details.bedrooms ?? 0,
          bathrooms: payload.details.curationDetails?.individualBathrooms != null || payload.details.curationDetails?.attachedBathrooms != null
            ? (payload.details.curationDetails.individualBathrooms ?? 0) + (payload.details.curationDetails.attachedBathrooms ?? 0)
            : payload.details.bathrooms ?? 0,
          areaSqft: payload.details.areaSqft ?? 0,
          parking: payload.details.curationDetails?.parkingSpaces != null ? payload.details.curationDetails.parkingSpaces.reduce((sum, p) => sum + p.count, 0) : payload.details.parking ?? 0,
          parkingType: payload.details.parkingType,
          furnished: payload.details.furnished ?? null,
          balconies: payload.details.balconies ?? 0,
          floorNumber: payload.details.floorNumber,
          totalFloors: payload.details.totalFloors ?? 0,
          builtUpArea: payload.details.buildUpArea,
          carpetArea: payload.details.carpetArea,
          superBuiltUpArea: payload.details.superBuiltUpArea,
          plotArea: payload.details.plotArea,
          areaUnit: payload.details.areaUnit || 'Sq Ft',
          propertyFacing: payload.details.facing,
          floorFacing: payload.details.floorFacing,
          propertyAge: payload.details.propertyAge,
          possessionStatus: payload.details.possessionStatus,
          waterSupply: payload.details.waterSupply,
          powerBackup: payload.details.powerBackup,
          roadWidth: payload.details.roadWidth,
          openSides: payload.details.openSides ?? 0,
          // Previously added fields
          plotLength: payload.details.plotLength,
          plotWidth: payload.details.plotWidth,
          boundaryWall: payload.details.boundaryWall,
          suitableFor: payload.details.suitableFor,
          hasPantry: payload.details.hasPantry,
          hasCentralAc: payload.details.hasCentralAc,
          ceilingHeightFt: payload.details.ceilingHeightFt,
          heavyVehicleAccess: payload.details.heavyVehicleAccess,
          // Plot
          plotSizeCents: payload.details.plotSizeCents,
          // Coworking
          minSeats: payload.details.minSeats,
          rentPerSeat: payload.details.rentPerSeat,
          privateCabins: payload.details.privateCabins,
          meetingRooms: payload.details.meetingRooms,
          availableWorkstations: payload.details.availableWorkstations,
          hasRestroom: payload.details.hasRestroom,
          // Commercial
          floorsOccupied: payload.details.floorsOccupied,
          // Industrial
          truckParking: payload.details.truckParking,
          carParking: payload.details.curationDetails?.parkingSpaces != null ? payload.details.curationDetails.parkingSpaces.filter(p => p.vehicle === 'Car').reduce((sum, p) => sum + p.count, 0) : payload.details.carParking,
          bikeParking: payload.details.curationDetails?.parkingSpaces != null ? payload.details.curationDetails.parkingSpaces.filter(p => p.vehicle === 'Bike').reduce((sum, p) => sum + p.count, 0) : payload.details.bikeParking,
          coveredArea: payload.details.coveredArea,
          openArea: payload.details.openArea,
          floorType: payload.details.floorType,
          powerSupplyHp: Object.hasOwn(payload.details.curationDetails ?? {}, 'powerSupplyCapacity') ? powerSupplyHpFromCapacity(payload.details.curationDetails?.powerSupplyCapacity) : payload.details.powerSupplyHp,
          // Apartment
          guestParking: payload.details.guestParking,
          // Floor Plans & Rooms
          roomDimensions: payload.details.roomDimensions,
          // ── CRM-only operational fields ──
          udsArea: payload.details.udsArea,
          unitNumber: payload.details.unitNumber,
          unitType: payload.details.unitType,
          numberOfFlats: payload.details.numberOfFlats,
          towerNos: payload.details.towerNos,
          poojaRoom: payload.details.poojaRoom,
          studyRoom: payload.details.studyRoom,
          architecturalStyle: payload.details.architecturalStyle,
          availablePortion: payload.details.availablePortion,
          amenities: payload.details.amenities,
          plotNos: payload.details.plotNos,
          zoning: payload.details.zoning,
          plotType: payload.details.plotType,
          landType: payload.details.landType,
          topography: payload.details.topography,
          soilType: payload.details.soilType,
          irrigation: payload.details.irrigation,
          fencing: payload.details.fencing,
          cropSuitability: payload.details.cropSuitability,
          existingPlantation: payload.details.existingPlantation,
          boreWell: payload.details.boreWell,
          storageTank: payload.details.storageTank,
          waterSources: payload.details.waterSources,
          sfNumber: payload.details.sfNumber,
          propertyUse: payload.details.propertyUse,
          noOfLifts: payload.details.curationDetails?.passengerLifts != null || payload.details.curationDetails?.serviceLifts != null
            ? (payload.details.curationDetails.passengerLifts ?? 0) + (payload.details.curationDetails.serviceLifts ?? 0) : payload.details.noOfLifts,
          dimension: payload.details.dimension,
          frontage: payload.details.frontage,
          outsideParking: payload.details.outsideParking,
          visitorsParking: payload.details.visitorsParking,
          fireSafety: payload.details.fireSafety,
          electricityConnection: payload.details.electricityConnection,
          conferenceRoom: payload.details.conferenceRoom,
          seater: payload.details.seater,
          tenantMix: payload.details.tenantMix,
          buildingType: payload.details.buildingType,
          numberOfBays: payload.details.numberOfBays,
          numberOfCabins: payload.details.numberOfCabins,
          loadingBays: payload.details.loadingBays,
          warehouseRacks: payload.details.warehouseRacks,
          truckTrailerAccess: payload.details.truckTrailerAccess,
          craneAvailable: payload.details.craneAvailable,
          workerFacilities: payload.details.workerFacilities,
          nearestHighway: payload.details.nearestHighway,
          nearestRailway: payload.details.nearestRailway,
          nearestPort: payload.details.nearestPort,
          nearestAirport: payload.details.nearestAirport,
          labourAvailability: payload.details.labourAvailability,
          advanceRent: payload.details.advanceRent,
          leaseTerm: payload.details.leaseTerm,
          incrementalRent: payload.details.incrementalRent,
          electricityCharges: payload.details.electricityCharges,
          highSpeedWifi: payload.details.highSpeedWifi,
          airConditioning: payload.details.airConditioning,
          cctvSurveillance: payload.details.cctvSurveillance,
          elevatorAccess: payload.details.elevatorAccess,
          securityStaff: payload.details.securityStaff,
          furnitureProvided: payload.details.furnitureProvided,
          outdoorSpaces: payload.details.outdoorSpaces,
          utilitiesProvided: payload.details.utilitiesProvided,
          neighborhoodHighlights: payload.details.neighborhoodHighlights,
          communityFacilities: payload.details.communityFacilities,
          accessibility: payload.details.accessibility,
          furnishingStatus: payload.details.furnishingStatus,
          // ── Industrial porting fields (industrial only) ──
          powerSupply2: payload.details.powerSupply2,
          powerSupply3: payload.details.powerSupply3,
          ownershipProofVerified: payload.details.ownershipProofVerified,
          buildingApprovalCert: payload.details.buildingApprovalCert,
          pollutionClearance: payload.details.pollutionClearance,
          blueprintLayout: payload.details.blueprintLayout,
          otherLegalClearance: payload.details.otherLegalClearance,
          otherLegalDetails: payload.details.otherLegalDetails,
          publicTransportAccess: payload.details.publicTransportAccess,
          truckTrailerCount: payload.details.truckTrailerCount,
          // ── Commercial porting fields (commercial only) ──
          sharedWashrooms: payload.details.sharedWashrooms,
          individualWashrooms: payload.details.individualWashrooms,
          constructionDate: payload.details.constructionDate,
          documentRequire: payload.details.documentRequire,
        });

        if (payload.details.floorPlanImages && payload.details.floorPlanImages.length > 0) {
          const processedImages = await mapWithConcurrency(payload.details.floorPlanImages, 3, async img => {
            let finalKey = img.imageKey;
            if (finalKey && (finalKey.includes('uploads/temp/') || finalKey.startsWith('local/temp/'))) {
              finalKey = await this.storageService.processAndUploadImage(finalKey);
              img.imageKey = finalKey;
              img.imageUrl = finalKey;
            }
            return img;
          });
          details.floorPlanImages = processedImages as any;
        }

        details.propertyId = savedProperty.id;
        await queryRunner.manager.save(details);
      }

      // 3. Create Location
      if (payload.location || payload.sublocationId) {
        const location = new PropertyLocation();
        Object.assign(location, payload.location);
        location.propertyId = savedProperty.id;
        location.locationId = selectedLocation.sublocation.id;
        await queryRunner.manager.save(location);
      }

      // 4. Create Amenities
      if (payload.amenities && payload.amenities.length > 0) {
        const amenities = payload.amenities.map(a => {
          const pa = new PropertyAmenity();
          Object.assign(pa, a);
          pa.propertyId = savedProperty.id;
          return pa;
        });
        await queryRunner.manager.save(amenities);
      }

      // 4b. Create Furnishing Items
      if (payload.furnishingItems && payload.furnishingItems.length > 0) {
        const furnishings = payload.furnishingItems.map(f => {
          const pf = new PropertyFurnishing();
          Object.assign(pf, f);
          pf.propertyId = savedProperty.id;
          return pf;
        });
        await queryRunner.manager.save(furnishings);
      }

      // 5. Create Units
      if (payload.units && payload.units.length > 0) {
        const units = await mapWithConcurrency(payload.units, 3, async u => {
          let finalKey = u.floorPlanImageKey;
          if (finalKey && (finalKey.includes('uploads/temp/') || finalKey.startsWith('local/temp/'))) {
            finalKey = await this.storageService.processAndUploadImage(finalKey);
            u.floorPlanImageKey = finalKey;
            u.floorPlanImageUrl = finalKey;
          }
          const pu = new PropertyUnit();
          Object.assign(pu, u);
          pu.propertyId = savedProperty.id;
          return pu;
        });
        await queryRunner.manager.save(units);
      }

      // 6. Create Images
      if (payload.files && payload.files.length > 0) {
        const images = await mapWithConcurrency(payload.files, 3, async (f, idx) => {
          let finalKey = f.fileKey ?? f.fileUrl;
          
          if (finalKey && (finalKey.includes('uploads/temp/') || finalKey.startsWith('local/temp/'))) {
            if (payload.source === 'owner-post') {
              const originalKey = finalKey;
              finalKey = await this.storageService.processAndUploadImage(originalKey, true);
              if (finalKey !== originalKey) ownerTempKeys.push(originalKey);
            } else {
              finalKey = await this.storageService.processAndUploadImage(finalKey);
            }
          }
          
          const pi = new PropertyImage();
          pi.propertyId = savedProperty.id;
          pi.imageKey = finalKey;
          pi.imageUrl = finalKey; // Assuming frontend uses the key and storage service resolves it
          pi.isPrimary = idx === 0;
          return pi;
        });
        await queryRunner.manager.save(images);
      }

      // 7. Create FAQs
      if (payload.faqs && payload.faqs.length > 0) {
        const faqs = payload.faqs.map(f => {
          const pfaq = new PropertyFaq();
          Object.assign(pfaq, f);
          pfaq.propertyId = savedProperty.id;
          return pfaq;
        });
        await queryRunner.manager.save(faqs);
      }

      // 8. Create Documents; owner uploads remain available until commit succeeds.
      if (payload.documents && payload.documents.length > 0) {
        await this.saveDocuments(
          queryRunner.manager,
          savedProperty.id,
          payload.documents,
          payload.source === 'owner-post' ? ownerTempKeys : undefined,
        );
      }

      // Rent listings get the rent URL pattern (type, BHK, locality, road, city,
      // area) instead of the title, which is often the owner's name. Set once
      // at creation; later edits keep the URL stable.
      if (!payload.slug && savedProperty.listingType === 'Rent') {
        const d = payload.details;
        savedProperty.slug = buildRentSlug({
          id: savedProperty.id,
          slug: savedProperty.slug,
          propertyType: savedProperty.propertyType,
          bedrooms: d?.bedrooms,
          areaSqft:
            d?.buildUpArea ||
            d?.areaSqft ||
            d?.carpetArea ||
            d?.superBuiltUpArea,
          areaUnit: d?.areaUnit || 'Sq Ft',
          propertyUse: d?.propertyUse,
          projectName: savedProperty.projectName,
          ownerName: savedProperty.ownerName,
          locality: selectedLocation?.sublocation?.localityName,
          roadName: savedProperty.roadName,
          city: savedProperty.city,
        });
        await queryRunner.manager.update(Property, savedProperty.id, {
          slug: savedProperty.slug,
        });
      }

      await queryRunner.commitTransaction();
      // Keep staged owner photos available for retry until the DB commit succeeds.
      if (ownerTempKeys.length) this.storageService.deleteFiles(ownerTempKeys).catch(() => {});
      if (savedProperty.slug) {
        this.triggerFrontendRevalidation(savedProperty.slug);
      }
      this.searchService.indexProperty(savedProperty.id).catch(() => {});
      const localitySlug = toSlug(selectedLocation.sublocation.localityName);
      this.triggerListingRevalidation(localitySlug);
      if (selectedLocation?.city?.cityName) {
        this.triggerListingRevalidation(toSlug(selectedLocation.city.cityName));
      }
      return this.details(propertyType, savedProperty.id);

    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  async update(
    propertyType: string,
    id: number,
    payload: Partial<CreatePropertyDto> & { expectedUpdatedAt?: string },
  ) {
    if (['investment_property', 'farm_house'].includes(propertyType) && payload.listingType === 'Rent') {
      throw new BadRequestException('This property type is available for Buy only.');
    }
    if (propertyType === 'pg_service_apartment' && payload.listingType !== undefined && payload.listingType !== 'Rent') {
      throw new BadRequestException('PG / Service Apartment is available for Rent only.');
    }
    const { expectedUpdatedAt, ...changes } = payload;
    payload = changes;
    const storageKeysToDelete: string[] = [];
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      // Version check: the editor sends the updatedAt it loaded. If the record
      // was saved by someone else since, refuse instead of overwriting their
      // work. The row lock makes two simultaneous saves take turns, so the
      // second one always sees the first one's new version.
      if (expectedUpdatedAt !== undefined) {
        const current = await queryRunner.manager.findOne(Property, {
          where: { id },
          lock: { mode: 'pessimistic_write' },
        });
        if (!current) throw new NotFoundException(`Property with ID ${id} not found`);
        if (!isSameVersion(current.updatedAt, expectedUpdatedAt)) {
          throw new ConflictException(
            'This record has been updated by another staff member. Your changes were not saved — load the latest version.',
          );
        }
      }

      const shouldUpdateLocation =
        payload.cityId !== undefined ||
        payload.sublocationId !== undefined ||
        payload.city !== undefined ||
        payload.location !== undefined;
      const selectedLocation = shouldUpdateLocation
        ? await this.resolveLocation(queryRunner.manager, payload)
        : null;

      // 1. Update Base Property
      const updateData: any = {};
      if (payload.title) updateData.title = payload.title;
      if (payload.description) updateData.description = payload.description;
      if (payload.price) updateData.price = payload.price;
      if (payload.listingType) updateData.listingType = payload.listingType;
      if (payload.status) updateData.status = payload.status;
      if (payload.slug) updateData.slug = enforceSlugSuffix(payload.slug, propertyType, id);
      
      if (selectedLocation) {
        updateData.city = selectedLocation.city.cityName;
        updateData.state = selectedLocation.city.stateName;
        updateData.country = selectedLocation.city.countryName;
      }
      if (payload.builderName) updateData.builderName = payload.builderName;
      if (payload.propertyCondition !== undefined) updateData.propertyCondition = payload.propertyCondition;
      if (payload.ownershipType !== undefined) updateData.ownershipType = payload.ownershipType;
      if (payload.reraNumber !== undefined) updateData.reraNumber = payload.reraNumber;
      if (payload.projectName !== undefined) updateData.projectName = payload.projectName;
      if (payload.negotiable !== undefined) updateData.negotiable = payload.negotiable;
      if (payload.petFriendly !== undefined) updateData.petFriendly = payload.petFriendly;
      if (payload.drainageFacility !== undefined) updateData.drainageFacility = payload.drainageFacility;
      if (payload.maintenanceCharges !== undefined) updateData.maintenanceCharges = payload.maintenanceCharges;
      if (payload.securityDeposit !== undefined) updateData.securityDeposit = payload.securityDeposit;
      if (payload.bookingAmount !== undefined) updateData.bookingAmount = payload.bookingAmount;
      if (payload.brokerageType !== undefined) updateData.brokerageType = payload.brokerageType;
      if (payload.brokerageValue !== undefined) updateData.brokerageValue = payload.brokerageValue;
      if (payload.availableFrom !== undefined) updateData.availableFrom = payload.availableFrom ? new Date(payload.availableFrom) : null;
      if (payload.availableUntil !== undefined) updateData.availableUntil = payload.availableUntil ? new Date(payload.availableUntil) : null;
      if (payload.verificationStatus !== undefined) updateData.verificationStatus = payload.verificationStatus;
      if (payload.approvalStatus !== undefined) updateData.approvalStatus = payload.approvalStatus;
      if (payload.metaTitle !== undefined) updateData.metaTitle = payload.metaTitle;
      if (payload.metaDescription !== undefined) updateData.metaDescription = payload.metaDescription;
      if (payload.metaKeywords !== undefined) updateData.metaKeywords = payload.metaKeywords;
      if (payload.ownerName !== undefined) updateData.ownerName = payload.ownerName;
      if (payload.ownerEmail !== undefined) updateData.ownerEmail = payload.ownerEmail;
      if (payload.ownerPhone !== undefined) updateData.ownerPhone = payload.ownerPhone;
      // ── CRM-only operational fields ──
      const crmTopLevelKeys = [
        'alternateName', 'alternatePhone', 'alternateEmail', 'transactionType',
        'handoverDate', 'roadName', 'roadAccess', 'tenantOccupied', 'saleType',
        'contactDetails', 'agentName', 'agencyName', 'commissionTerms', 'expectedSalePrice', 'pricePerSqft',
        'monthlyRent', 'lockInPeriod', 'taxes', 'registrationCharge',
        'modeOfPayment', 'timeForRegistration', 'remark', 'demandArea',
        'rentalYield', 'comparativePrice', 'marketPrice', 'ownershipTitleVerified',
        'encumbranceCertificate', 'rentalAgreementDraft', 'tslrFmb', 'taxReceipt',
        'ebReceipt', 'pattaChitta', 'approvals', 'financeFacing', 'hypothecation',
        'deviation', 'attachment1', 'attachment2', 'attachment3', 'attachment4',
        'attachment5', 'attachment6',
        // ── Industrial porting anchors (TEMP, industrial only) ──
        'legacySourceId', 'legacyRowNo', 'availableVisitTime',
      ] as const;
      for (const key of crmTopLevelKeys) {
        if (payload[key] !== undefined) updateData[key] = payload[key];
      }

      if (payload.contactDetails && typeof payload.contactDetails === 'object') {
        const previous = await queryRunner.manager.findOne(Property, { where: { id }, select: { id: true, contactDetails: true } });
        updateData.contactDetails = { ...previous?.contactDetails, ...payload.contactDetails,
          agentAlternative: payload.contactDetails.agentAlternative ? { ...previous?.contactDetails?.agentAlternative, ...payload.contactDetails.agentAlternative } : previous?.contactDetails?.agentAlternative,
        };
      }

      if (Object.keys(updateData).length > 0) {
        await queryRunner.manager.update(Property, { id }, updateData);
      }

      // 2. Update Details
      if (payload.details) {
        const existingDetails = await queryRunner.manager.findOne(PropertyDetails, { where: { propertyId: id } });
        const existingFloorPlanKeys = existingDetails?.floorPlanImages?.map(img => img.imageKey).filter(Boolean) || [];
        const mergedCuration = payload.details.curationDetails ? { ...existingDetails?.curationDetails, ...payload.details.curationDetails } : existingDetails?.curationDetails;
        if (mergedCuration && payload.details.curationDetails?.pgDetails) mergedCuration.pgDetails = { ...existingDetails?.curationDetails?.pgDetails, ...payload.details.curationDetails.pgDetails };
        const pgPatch = payload.details.curationDetails?.pgDetails;
        const previousPg = existingDetails?.curationDetails?.pgDetails;
        if (mergedCuration?.pgDetails && pgPatch?.roomType && previousPg?.roomType && pgPatch.roomType !== previousPg.roomType) {
          // Beds and rooms are different units. Do not relabel an omitted
          // bed count as a room count during a partial update.
          for (const key of ['sharingCount', 'totalCapacity', 'availableCapacity'] as const) {
            if (!Object.hasOwn(pgPatch, key)) delete mergedCuration.pgDetails[key];
          }
        }
        validatePgCapacity(mergedCuration?.pgDetails);
        if (mergedCuration && payload.details.bathrooms !== undefined && payload.details.curationDetails?.individualBathrooms == null && payload.details.curationDetails?.attachedBathrooms == null
          && (mergedCuration.individualBathrooms != null || mergedCuration.attachedBathrooms != null)
          && payload.details.bathrooms !== (mergedCuration.individualBathrooms ?? 0) + (mergedCuration.attachedBathrooms ?? 0)) {
          delete mergedCuration.individualBathrooms; delete mergedCuration.attachedBathrooms;
        }
        // Legacy aggregate edits invalidate only the breakdown they contradict.
        if (mergedCuration && payload.details.noOfLifts !== undefined && payload.details.curationDetails?.passengerLifts == null && payload.details.curationDetails?.serviceLifts == null
          && (mergedCuration.passengerLifts != null || mergedCuration.serviceLifts != null)
          && payload.details.noOfLifts !== (mergedCuration.passengerLifts ?? 0) + (mergedCuration.serviceLifts ?? 0)) {
          delete mergedCuration.passengerLifts; delete mergedCuration.serviceLifts;
        }
        if (mergedCuration?.parkingSpaces && payload.details.curationDetails?.parkingSpaces == null) {
          const submittedDetails = payload.details;
          const changed = (['carParking', 'bikeParking', 'parking'] as const).some(key => submittedDetails[key] !== undefined && Number(submittedDetails[key]) !== mergedCuration.parkingSpaces!.filter(p => key === 'parking' || p.vehicle === (key === 'carParking' ? 'Car' : 'Bike')).reduce((sum, p) => sum + p.count, 0));
          if (changed) delete mergedCuration.parkingSpaces;
        }
        if (mergedCuration?.portions && payload.details.numberOfPortions !== undefined && payload.details.curationDetails?.portions == null && mergedCuration.portions.reduce((sum, p) => sum + p.count, 0) !== payload.details.numberOfPortions) delete mergedCuration.portions;
        if (payload.details.curationDetails?.portions?.length && (payload.details.numberOfPortions ?? existingDetails?.numberOfPortions) != null
          && payload.details.curationDetails.portions.reduce((sum, p) => sum + p.count, 0) !== (payload.details.numberOfPortions ?? existingDetails?.numberOfPortions)) throw new BadRequestException('Portion configuration counts must equal No of Portions.');
        
        await queryRunner.manager.delete(PropertyDetails, { propertyId: id });
        const details = new PropertyDetails();
        Object.assign(details, {
          curationDetails: mergedCuration,
          measurementUnits: payload.details.measurementUnits ? { ...existingDetails?.measurementUnits, ...payload.details.measurementUnits } : existingDetails?.measurementUnits,
          plotFacing: payload.details.plotFacing ?? existingDetails?.plotFacing,
          hasGroundFloor: payload.details.hasGroundFloor ?? existingDetails?.hasGroundFloor,
          numberOfPortions: payload.details.numberOfPortions ?? existingDetails?.numberOfPortions ?? (payload.details.curationDetails?.portions?.length ? payload.details.curationDetails.portions.reduce((sum, p) => sum + p.count, 0) : undefined),
          fundedBy: payload.details.fundedBy ?? existingDetails?.fundedBy,
          specialPurpose: payload.details.specialPurpose ?? existingDetails?.specialPurpose,
          containerAccess: payload.details.containerAccess ?? existingDetails?.containerAccess,
          laborRooms: payload.details.laborRooms ?? existingDetails?.laborRooms,
          toilets: payload.details.toilets ?? existingDetails?.toilets,
          boreWellCount: payload.details.boreWellCount ?? existingDetails?.boreWellCount,
          plotBoundaries: payload.details.plotBoundaries ?? existingDetails?.plotBoundaries,
          bedrooms: payload.details.bedrooms ?? 0,
          bathrooms: payload.details.curationDetails?.individualBathrooms != null || payload.details.curationDetails?.attachedBathrooms != null
            ? (mergedCuration?.individualBathrooms ?? 0) + (mergedCuration?.attachedBathrooms ?? 0)
            : payload.details.bathrooms ?? 0,
          areaSqft: payload.details.areaSqft ?? 0,
          parking: payload.details.curationDetails?.parkingSpaces != null ? payload.details.curationDetails.parkingSpaces.reduce((sum, p) => sum + p.count, 0) : payload.details.parking ?? 0,
          parkingType: payload.details.parkingType,
          furnished: payload.details.furnished ?? existingDetails?.furnished ?? null,
          balconies: payload.details.balconies ?? 0,
          floorNumber: payload.details.floorNumber,
          totalFloors: payload.details.totalFloors ?? 0,
          builtUpArea: payload.details.buildUpArea,
          carpetArea: payload.details.carpetArea,
          superBuiltUpArea: payload.details.superBuiltUpArea,
          plotArea: payload.details.plotArea,
          areaUnit: payload.details.areaUnit || 'Sq Ft',
          propertyFacing: payload.details.facing,
          floorFacing: payload.details.floorFacing,
          propertyAge: payload.details.propertyAge,
          possessionStatus: payload.details.possessionStatus,
          waterSupply: payload.details.waterSupply,
          powerBackup: payload.details.powerBackup,
          roadWidth: payload.details.roadWidth,
          openSides: payload.details.openSides ?? 0,
          // Previously added fields
          plotLength: payload.details.plotLength,
          plotWidth: payload.details.plotWidth,
          boundaryWall: payload.details.boundaryWall,
          suitableFor: payload.details.suitableFor,
          hasPantry: payload.details.hasPantry,
          hasCentralAc: payload.details.hasCentralAc,
          ceilingHeightFt: payload.details.ceilingHeightFt,
          heavyVehicleAccess: payload.details.heavyVehicleAccess,
          // Plot
          plotSizeCents: payload.details.plotSizeCents,
          // Coworking
          minSeats: payload.details.minSeats,
          rentPerSeat: payload.details.rentPerSeat,
          privateCabins: payload.details.privateCabins,
          meetingRooms: payload.details.meetingRooms,
          availableWorkstations: payload.details.availableWorkstations,
          hasRestroom: payload.details.hasRestroom,
          // Commercial
          floorsOccupied: payload.details.floorsOccupied,
          // Industrial
          truckParking: payload.details.truckParking,
          carParking: payload.details.curationDetails?.parkingSpaces != null ? payload.details.curationDetails.parkingSpaces.filter(p => p.vehicle === 'Car').reduce((sum, p) => sum + p.count, 0) : payload.details.carParking,
          bikeParking: payload.details.curationDetails?.parkingSpaces != null ? payload.details.curationDetails.parkingSpaces.filter(p => p.vehicle === 'Bike').reduce((sum, p) => sum + p.count, 0) : payload.details.bikeParking,
          coveredArea: payload.details.coveredArea,
          openArea: payload.details.openArea,
          floorType: payload.details.floorType,
          powerSupplyHp: Object.hasOwn(payload.details.curationDetails ?? {}, 'powerSupplyCapacity') ? powerSupplyHpFromCapacity(payload.details.curationDetails?.powerSupplyCapacity) : payload.details.powerSupplyHp,
          // Apartment
          guestParking: payload.details.guestParking,
          // Floor Plans & Rooms
          roomDimensions: payload.details.roomDimensions,
          // ── CRM-only operational fields ──
          udsArea: payload.details.udsArea,
          unitNumber: payload.details.unitNumber,
          unitType: payload.details.unitType,
          numberOfFlats: payload.details.numberOfFlats,
          towerNos: payload.details.towerNos,
          poojaRoom: payload.details.poojaRoom,
          studyRoom: payload.details.studyRoom,
          architecturalStyle: payload.details.architecturalStyle,
          availablePortion: payload.details.availablePortion,
          amenities: payload.details.amenities,
          plotNos: payload.details.plotNos,
          zoning: payload.details.zoning,
          plotType: payload.details.plotType,
          landType: payload.details.landType,
          topography: payload.details.topography,
          soilType: payload.details.soilType,
          irrigation: payload.details.irrigation,
          fencing: payload.details.fencing,
          cropSuitability: payload.details.cropSuitability,
          existingPlantation: payload.details.existingPlantation,
          boreWell: payload.details.boreWell,
          storageTank: payload.details.storageTank,
          waterSources: payload.details.waterSources,
          sfNumber: payload.details.sfNumber,
          propertyUse: payload.details.propertyUse,
          noOfLifts: payload.details.curationDetails?.passengerLifts != null || payload.details.curationDetails?.serviceLifts != null
            ? (mergedCuration?.passengerLifts ?? 0) + (mergedCuration?.serviceLifts ?? 0) : payload.details.noOfLifts,
          dimension: payload.details.dimension,
          frontage: payload.details.frontage,
          outsideParking: payload.details.outsideParking,
          visitorsParking: payload.details.visitorsParking,
          fireSafety: payload.details.fireSafety,
          electricityConnection: payload.details.electricityConnection,
          conferenceRoom: payload.details.conferenceRoom,
          seater: payload.details.seater,
          tenantMix: payload.details.tenantMix,
          buildingType: payload.details.buildingType,
          numberOfBays: payload.details.numberOfBays,
          numberOfCabins: payload.details.numberOfCabins,
          loadingBays: payload.details.loadingBays,
          warehouseRacks: payload.details.warehouseRacks,
          truckTrailerAccess: payload.details.truckTrailerAccess,
          craneAvailable: payload.details.craneAvailable,
          workerFacilities: payload.details.workerFacilities,
          nearestHighway: payload.details.nearestHighway,
          nearestRailway: payload.details.nearestRailway,
          nearestPort: payload.details.nearestPort,
          nearestAirport: payload.details.nearestAirport,
          labourAvailability: payload.details.labourAvailability,
          advanceRent: payload.details.advanceRent,
          leaseTerm: payload.details.leaseTerm,
          incrementalRent: payload.details.incrementalRent,
          electricityCharges: payload.details.electricityCharges,
          highSpeedWifi: payload.details.highSpeedWifi,
          airConditioning: payload.details.airConditioning,
          cctvSurveillance: payload.details.cctvSurveillance,
          elevatorAccess: payload.details.elevatorAccess,
          securityStaff: payload.details.securityStaff,
          furnitureProvided: payload.details.furnitureProvided,
          outdoorSpaces: payload.details.outdoorSpaces,
          utilitiesProvided: payload.details.utilitiesProvided,
          neighborhoodHighlights: payload.details.neighborhoodHighlights,
          communityFacilities: payload.details.communityFacilities,
          accessibility: payload.details.accessibility,
          // Preserve CRM-set status when the payload omits it (site wizard
          // sends it now, but older clients don't — never wipe silently).
          furnishingStatus: payload.details.furnishingStatus ?? existingDetails?.furnishingStatus ?? null,
          // ── Industrial porting fields (industrial only) ──
          powerSupply2: payload.details.powerSupply2,
          powerSupply3: payload.details.powerSupply3,
          ownershipProofVerified: payload.details.ownershipProofVerified,
          buildingApprovalCert: payload.details.buildingApprovalCert,
          pollutionClearance: payload.details.pollutionClearance,
          blueprintLayout: payload.details.blueprintLayout,
          otherLegalClearance: payload.details.otherLegalClearance,
          otherLegalDetails: payload.details.otherLegalDetails,
          publicTransportAccess: payload.details.publicTransportAccess,
          truckTrailerCount: payload.details.truckTrailerCount,
          // ── Commercial porting fields (commercial only) ──
          sharedWashrooms: payload.details.sharedWashrooms,
          individualWashrooms: payload.details.individualWashrooms,
          constructionDate: payload.details.constructionDate,
          documentRequire: payload.details.documentRequire,
        });

        // The details row is recreated below. A partial request must not erase
        // omitted legacy measurements, flags or counts while adding new metadata.
        if (existingDetails) for (const key of Object.keys(details)) {
          if (['id', 'propertyId', 'property'].includes(key)) continue;
          const sourceKey = key === 'builtUpArea' ? 'buildUpArea' : key === 'propertyFacing' ? 'facing' : key;
          const splitBathrooms = key === 'bathrooms' && (payload.details.curationDetails?.individualBathrooms != null || payload.details.curationDetails?.attachedBathrooms != null);
          const splitLifts = key === 'noOfLifts' && (payload.details.curationDetails?.passengerLifts != null || payload.details.curationDetails?.serviceLifts != null);
          const structuredParking = ['parking', 'carParking', 'bikeParking'].includes(key) && payload.details.curationDetails?.parkingSpaces != null;
          const structuredPower = key === 'powerSupplyHp' && Object.hasOwn(payload.details.curationDetails ?? {}, 'powerSupplyCapacity');
          const derivedPortions = key === 'numberOfPortions' && existingDetails.numberOfPortions == null && !!payload.details.curationDetails?.portions?.length;
          if (!splitBathrooms && !splitLifts && !structuredParking && !structuredPower && !derivedPortions && payload.details[sourceKey] === undefined && existingDetails[key] !== undefined) details[key] = existingDetails[key];
        }

        if (payload.details.floorPlanImages) {
          const processedImages = await mapWithConcurrency(payload.details.floorPlanImages, 3, async img => {
            let finalKey = img.imageKey;
            if (finalKey && (finalKey.includes('uploads/temp/') || finalKey.startsWith('local/temp/'))) {
              finalKey = await this.storageService.processAndUploadImage(finalKey);
              img.imageKey = finalKey;
              img.imageUrl = finalKey;
            }
            return img;
          });
          details.floorPlanImages = processedImages as any;
        }

        details.propertyId = id;
        await queryRunner.manager.save(details);

        if (payload.details.floorPlanImages) {
          const newFloorPlanKeys = details.floorPlanImages?.map(img => img.imageKey).filter(Boolean) || [];
          const orphanedFloorPlanKeys = existingFloorPlanKeys.filter(k => !newFloorPlanKeys.includes(k));
          if (orphanedFloorPlanKeys.length > 0) {
            storageKeysToDelete.push(...orphanedFloorPlanKeys);
          }
        }
      }

      // 3. Update Location
      if (selectedLocation) {
        await queryRunner.manager.delete(PropertyLocation, { propertyId: id });
        const location = new PropertyLocation();
        Object.assign(location, payload.location);
        location.propertyId = id;
        location.locationId = selectedLocation.sublocation.id;
        await queryRunner.manager.save(location);
      }

      // 4. Update Amenities
      if (payload.amenities !== undefined) {
        await queryRunner.manager.delete(PropertyAmenity, { propertyId: id });
        if (payload.amenities.length > 0) {
          const amenities = payload.amenities.map(a => {
            const pa = new PropertyAmenity();
            Object.assign(pa, a);
            pa.propertyId = id;
            return pa;
          });
          await queryRunner.manager.save(amenities);
        }
      }

      // 4b. Update Furnishing Items
      if (payload.furnishingItems !== undefined) {
        await queryRunner.manager.delete(PropertyFurnishing, { propertyId: id });
        if (payload.furnishingItems.length > 0) {
          const furnishings = payload.furnishingItems.map(f => {
            const pf = new PropertyFurnishing();
            Object.assign(pf, f);
            pf.propertyId = id;
            return pf;
          });
          await queryRunner.manager.save(furnishings);
        }
      }

      // 5. Update Images (diff-delete orphaned R2 files)
      if (payload.files !== undefined) {
        const existingImages = await queryRunner.manager.find(PropertyImage, { where: { propertyId: id } });
        const existingKeys = existingImages.map(img => img.imageKey).filter(Boolean) as string[];
        const requestedKeys = payload.files.map(f => f.fileKey ?? f.fileUrl);
        const orphanedKeys = existingKeys.filter(k => !requestedKeys.includes(k));

        await queryRunner.manager.delete(PropertyImage, { propertyId: id });
        if (payload.files.length > 0) {
          const images = await mapWithConcurrency(payload.files, 3, async (f, idx) => {
            let finalKey = f.fileKey ?? f.fileUrl;
            if (finalKey && (finalKey.includes('uploads/temp/') || finalKey.startsWith('local/temp/'))) {
              finalKey = await this.storageService.processAndUploadImage(finalKey);
            }
            const pi = new PropertyImage();
            pi.propertyId = id;
            pi.imageKey = finalKey;
            pi.imageUrl = finalKey;
            pi.isPrimary = idx === 0;
            return pi;
          });
          await queryRunner.manager.save(images);
        }

        // Delete orphaned R2 files after transaction data is safe
        if (orphanedKeys.length > 0) {
          storageKeysToDelete.push(...orphanedKeys);
        }
      }

      // 5b. Update Units (floor plans) — diff-delete orphaned R2 files
      if (payload.units !== undefined) {
        const existingUnits = await queryRunner.manager.find(PropertyUnit, { where: { propertyId: id } });
        const existingUnitKeys = existingUnits
          .map(u => u.floorPlanImageKey)
          .filter(Boolean) as string[];
        const newUnitKeys = (payload.units || [])
          .map(u => u.floorPlanImageKey)
          .filter(Boolean) as string[];
        const orphanedUnitKeys = existingUnitKeys.filter(k => !newUnitKeys.includes(k));

        await queryRunner.manager.delete(PropertyUnit, { propertyId: id });
        if (payload.units.length > 0) {
          const units = await mapWithConcurrency(payload.units, 3, async u => {
            let finalKey = u.floorPlanImageKey;
            if (finalKey && (finalKey.includes('uploads/temp/') || finalKey.startsWith('local/temp/'))) {
              finalKey = await this.storageService.processAndUploadImage(finalKey);
              u.floorPlanImageKey = finalKey;
              u.floorPlanImageUrl = finalKey;
            }
            const pu = new PropertyUnit();
            Object.assign(pu, u);
            pu.propertyId = id;
            return pu;
          });
          await queryRunner.manager.save(units);
        }

        if (orphanedUnitKeys.length > 0) {
          storageKeysToDelete.push(...orphanedUnitKeys);
        }
      }

      // 6. Update FAQs
      if (payload.faqs !== undefined) {
        await queryRunner.manager.delete(PropertyFaq, { propertyId: id });
        if (payload.faqs.length > 0) {
          const faqs = payload.faqs.map(f => {
            const pfaq = new PropertyFaq();
            Object.assign(pfaq, f);
            pfaq.propertyId = id;
            return pfaq;
          });
          await queryRunner.manager.save(faqs);
        }
      }

      // Only explicit attachment edits send this replacement list. Retained
      // files keep their IDs, privacy and metadata, including on older clients.
      if (payload.documents !== undefined) {
        const existingLinks = await queryRunner.manager.find(PropertyFile, { where: { propertyId: id } });
        const ids = existingLinks.map((link) => link.fileId);
        const files = ids.length ? await queryRunner.manager.find(FileEntity, { where: { id: In(ids) } }) : [];
        const byKey = new Map(files.map((file) => [file.fileKey, file]));
        const requested = new Map(payload.documents.filter((doc) => doc.fileKey).map((doc) => [doc.fileKey, doc]));
        const requestedOrder = new Map([...requested.keys()].map((key, index) => [key, index]));
        for (const link of existingLinks) {
          const file = files.find((entry) => entry.id === link.fileId);
          // Unknown/keyless legacy files cannot be removed by this form.
          if (!file?.fileKey) continue;
          const retained = requested.get(file.fileKey);
          if (retained) {
            // The form may rename a floor plan, but cannot change visibility.
            await queryRunner.manager.update(PropertyFile, { id: link.id }, {
              ...(retained.title !== undefined ? { title: retained.title } : {}),
              sortOrder: requestedOrder.get(file.fileKey),
            });
          } else {
            await queryRunner.manager.delete(PropertyFile, { id: link.id });
            if (!(await queryRunner.manager.count(PropertyFile, { where: { fileId: file.id } }))) {
              await queryRunner.manager.delete(FileEntity, { id: file.id });
              storageKeysToDelete.push(file.fileKey);
            }
          }
        }
        const added = [...requested.values()].filter((doc) => !byKey.has(doc.fileKey));
        if (added.length) await this.saveDocuments(queryRunner.manager, id, added, storageKeysToDelete, new Set(byKey.keys()));
      }

      // Any save — even one touching only details/images/files — marks the
      // property as changed, so the CRM can tell staff editing it at the same
      // time that someone else saved first.
      await queryRunner.manager.update(Property, { id }, { updatedAt: new Date() });

      await queryRunner.commitTransaction();
      if (storageKeysToDelete.length) {
        this.storageService.deleteFiles([...new Set(storageKeysToDelete)]).catch((err) =>
          console.error('[AdminProperties] Failed to clean up committed attachments', err),
        );
      }
      const prop = await this.details(propertyType, id);
      if (prop.slug) {
        this.triggerFrontendRevalidation(prop.slug);
      }
      this.searchService.indexProperty(id).catch(() => {});
      if (selectedLocation) {
        const localitySlug = toSlug(selectedLocation.sublocation.localityName);
        this.triggerListingRevalidation(localitySlug);
      }
      // City-level listing pages are tagged by city slug too — bust that as
      // well so city-only properties don't stay stale after edits.
      if (selectedLocation?.city?.cityName) {
        this.triggerListingRevalidation(toSlug(selectedLocation.city.cityName));
      } else if ((prop as any).city) {
        this.triggerListingRevalidation(toSlug(String((prop as any).city)));
      }
      return prop;

    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  async updateStatus(propertyType: string, id: number, status: string) {
    // Publishing is the single go-live action: going available also approves
    // the property, so one toggle satisfies the public visibility gate
    // (available AND approved). Unpublishing keeps the approval untouched so
    // re-publishing stays one click.
    const update: Record<string, unknown> = { status: status as PropertyStatus };
    if (status === PropertyStatus.AVAILABLE) {
      update.approvalStatus = 'Approved';
    }
    await this.dataSource.getRepository(Property).update({ id }, update);
    const prop = await this.details(propertyType, id);
    if (prop.slug) {
      this.triggerFrontendRevalidation(prop.slug);
    }
    // Visibility toggles must also bust the listing-page caches (tagged by
    // locality/city, 1h TTL) or toggled properties stay stale on the site.
    const listingTags = new Set<string>();
    const plocs: any[] = (prop as any).propertyLocations ?? [];
    for (const pl of plocs) {
      const loc = pl?.sublocation?.localityName;
      if (loc && String(loc).trim()) listingTags.add(toSlug(String(loc)));
    }
    if ((prop as any).city && String((prop as any).city).trim()) {
      listingTags.add(toSlug(String((prop as any).city)));
    }
    listingTags.forEach((tag) => this.triggerListingRevalidation(tag));
    this.searchService.indexProperty(id).catch(() => {});
    return prop;
  }

  async remove(propertyType: string, id: number) {
    // Gather all R2 keys before deleting from DB
    const [images, units, docLinks] = await Promise.all([
      this.dataSource.getRepository(PropertyImage).find({ where: { propertyId: id } }),
      this.dataSource.getRepository(PropertyUnit).find({ where: { propertyId: id } }),
      this.dataSource.getRepository(PropertyFile).find({ where: { propertyId: id } }),
    ]);
    const imageKeys = images.map(img => img.imageKey).filter(Boolean) as string[];
    const unitKeys = units.map(u => u.floorPlanImageKey).filter(Boolean) as string[];
    const docFileIds = docLinks.map(l => l.fileId);
    const docFiles = docFileIds.length > 0
      ? await this.dataSource.getRepository(FileEntity).find({ where: { id: In(docFileIds) } })
      : [];
    const allKeys = [...imageKeys, ...unitKeys, ...docFiles.map(f => f.fileKey).filter(Boolean) as string[]];

    // Capture slug + locations before deleting so caches can be busted after.
    const doomed = await this.details(propertyType, id).catch(() => null);

    const result = await this.dataSource.getRepository(Property).delete({ id });
    if (!result.affected || result.affected === 0) {
      throw new NotFoundException(`Property with ID ${id} not found`);
    }

    // FileEntity rows are not cascade-deleted via the property (only the links are)
    if (docFileIds.length > 0) {
      await this.dataSource.getRepository(FileEntity).delete({ id: In(docFileIds) });
    }

    if (allKeys.length > 0) {
      this.storageService.deleteFiles(allKeys).catch(err =>
        console.error(`[AdminProperties] Failed to delete R2 files for property ${id}`, err)
      );
    }

    this.searchService.deleteProperty(id).catch(() => {});
    // Bust detail + listing caches so the deleted property disappears immediately.
    if (doomed) {
      if ((doomed as any).slug) this.triggerFrontendRevalidation((doomed as any).slug);
      const tags = new Set<string>();
      const dlocs: any[] = (doomed as any).propertyLocations ?? [];
      for (const pl of dlocs) {
        const loc = pl?.sublocation?.localityName;
        if (loc && String(loc).trim()) tags.add(toSlug(String(loc)));
      }
      if ((doomed as any).city && String((doomed as any).city).trim()) {
        tags.add(toSlug(String((doomed as any).city)));
      }
      tags.forEach((tag) => this.triggerListingRevalidation(tag));
    }
    return { deleted: true, id };
  }

  private async resolveLocation(
    manager: EntityManager,
    payload: Partial<CreatePropertyDto>,
  ): Promise<{ city: City; sublocation: Sublocation }> {
    const cityRepository = manager.getRepository(City);
    const sublocationRepository = manager.getRepository(Sublocation);

    const city = payload.cityId
      ? await cityRepository.findOne({
          where: { id: payload.cityId, isActive: 1 },
        })
      : await cityRepository
          .createQueryBuilder('city')
          .where('LOWER(city.cityName) = LOWER(:cityName)', {
            cityName: payload.city?.trim() ?? '',
          })
          .andWhere('city.isActive = :active', { active: 1 })
          .getOne();

    if (!city) {
      throw new BadRequestException('Please select an active city');
    }

    const localityName = payload.location?.subLocation?.trim();
    const sublocation = payload.sublocationId
      ? await sublocationRepository.findOne({
          where: {
            id: payload.sublocationId,
            cityId: city.id,
            isActive: 1,
          },
        })
      : await sublocationRepository
          .createQueryBuilder('sublocation')
          .where('sublocation.cityId = :cityId', { cityId: city.id })
          .andWhere('LOWER(sublocation.localityName) = LOWER(:localityName)', {
            localityName: localityName ?? '',
          })
          .andWhere('sublocation.isActive = :active', { active: 1 })
          .getOne();

    if (!sublocation) {
      throw new BadRequestException(
        'Please select an active sublocation for the selected city',
      );
    }

    return { city, sublocation };
  }

  private async saveDocuments(
    manager: EntityManager,
    propertyId: number,
    documents: { fileKey: string; fileName?: string; mimeType?: string; fileSizeBytes?: number; documentType?: string; title?: string; isPublic?: boolean }[],
    deferredDeleteKeys?: string[],
    /** Keys already stored on this property — kept as-is, never re-moved. */
    alreadySavedKeys: Set<string> = new Set(),
  ): Promise<void> {
    const validTypes = new Set(Object.values(PropertyDocumentType));
    let sortOrder = 0;
    for (const doc of documents) {
      if (!doc.fileKey) continue;
      // A document saved earlier can still carry a temp key (its move was
      // skipped back then). Its temp object may be long gone, so moving it on
      // every later save would fail the whole save — keep the saved reference.
      const isTempKey =
        (doc.fileKey.startsWith('uploads/temp/') || doc.fileKey.startsWith('local/temp/')) &&
        !alreadySavedKeys.has(doc.fileKey);
      let finalKey = doc.fileKey;
      if (isTempKey) {
        try {
          finalKey = await this.storageService.moveFile(doc.fileKey, doc.mimeType || 'application/octet-stream', Boolean(deferredDeleteKeys));
        } catch (err) {
          console.error(`[AdminProperties] Failed to move uploaded document ${doc.fileKey}`, err);
          throw new BadRequestException(
            `The upload "${doc.fileName || doc.title || 'document'}" is no longer available — please upload it again.`,
          );
        }
      }
      if (isTempKey && deferredDeleteKeys) deferredDeleteKeys.push(doc.fileKey);
      const ext = (doc.fileName?.split('.').pop() || '').slice(0, 20) || null;
      const file = new FileEntity();
      Object.assign(file, {
        uploadedBy: null,
        fileName: doc.fileName || doc.fileKey.split('/').pop() || 'document',
        fileExtension: ext,
        mimeType: doc.mimeType || 'application/octet-stream',
        fileSizeBytes: String(doc.fileSizeBytes ?? 0),
        fileUrl: finalKey,
        fileKey: finalKey,
        storageProvider: StorageProvider.R2,
        checksumSha256: null,
      });
      const savedFile = await manager.save(file);
      const link = new PropertyFile();
      Object.assign(link, {
        propertyId,
        fileId: savedFile.id,
        documentType: (doc.documentType && validTypes.has(doc.documentType as PropertyDocumentType)
          ? doc.documentType
          : PropertyDocumentType.OTHER) as PropertyDocumentType,
        title: doc.title || doc.fileName || null,
        isPublic: doc.isPublic ?? true,
        sortOrder: sortOrder++,
      });
      await manager.save(link);
    }
  }

  private triggerListingRevalidation(localitySlug: string) {
    void revalidatePublicInventory({ tag: localitySlug });
  }

  private triggerFrontendRevalidation(slug: string) {
    void revalidatePublicInventory({ slug });
  }
}
