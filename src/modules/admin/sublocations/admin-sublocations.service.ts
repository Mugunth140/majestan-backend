import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { City } from '../../../database/entities/city.entity';
import { Sublocation } from '../../../database/entities/sublocation.entity';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto';
import { UpsertSublocationDto } from './dto/upsert-sublocation.dto';
import { cleanLocalityName, localityKey } from './locality-name';

@Injectable()
export class AdminSublocationsService {
  constructor(
    @InjectRepository(Sublocation)
    private readonly sublocationRepository: Repository<Sublocation>,
    @InjectRepository(City)
    private readonly cityRepository: Repository<City>,
  ) {}

  async list(query: PaginationQueryDto) {
    const queryBuilder = this.sublocationRepository
      .createQueryBuilder('sublocation')
      .innerJoin('sublocation.city', 'city')
      .select([
        'sublocation.id AS id',
        'sublocation.cityId AS city_id',
        'sublocation.localityName AS locality_name',
        'sublocation.postalCode AS postal_code',
        'sublocation.description AS description',
        'sublocation.isActive AS is_active',
        'sublocation.createdAt AS created_at',
        'sublocation.updatedAt AS updated_at',
        'city.cityName AS city_name',
        'city.stateName AS state_name',
        'city.countryName AS country_name',
      ]);

    const search = query.search?.trim();
    if (search) {
      queryBuilder.where(
        '(sublocation.localityName LIKE :search OR city.cityName LIKE :search)',
        { search: `%${search}%` },
      );
    }

    if (query.status !== undefined) {
      queryBuilder.andWhere('sublocation.isActive = :status', {
        status: query.status,
      });
    }

    const total = await queryBuilder.clone().getCount();
    const items = await queryBuilder
      .orderBy(
        'sublocation.localityName',
        (query.sortDirection || 'DESC').toUpperCase() as 'ASC' | 'DESC',
      )
      .offset((query.page - 1) * query.limit)
      .limit(query.limit)
      .getRawMany<Record<string, unknown>>();

    return { items, total, page: query.page, limit: query.limit };
  }

  async listAll() {
    return this.sublocationRepository
      .createQueryBuilder('sublocation')
      .innerJoin('sublocation.city', 'city')
      .select([
        'sublocation.id AS id',
        'sublocation.cityId AS city_id',
        'sublocation.localityName AS locality_name',
        'sublocation.postalCode AS postal_code',
        'sublocation.description AS description',
        'sublocation.isActive AS is_active',
        'city.cityName AS city_name',
        'city.stateName AS state_name',
        'city.countryName AS country_name',
      ])
      .where('sublocation.isActive = :active', { active: 1 })
      .andWhere('city.isActive = :active', { active: 1 })
      .orderBy('city.cityName', 'ASC')
      .addOrderBy('sublocation.localityName', 'ASC')
      .getRawMany<Record<string, unknown>>();
  }

  async details(id: number) {
    const sublocation = await this.sublocationRepository
      .createQueryBuilder('sublocation')
      .innerJoin('sublocation.city', 'city')
      .select([
        'sublocation.id AS id',
        'sublocation.cityId AS city_id',
        'sublocation.localityName AS locality_name',
        'sublocation.postalCode AS postal_code',
        'sublocation.description AS description',
        'sublocation.isActive AS is_active',
        'city.cityName AS city_name',
      ])
      .where('sublocation.id = :id', { id })
      .getRawOne<Record<string, unknown>>();

    if (!sublocation) {
      throw new NotFoundException('Sublocation not found');
    }

    return sublocation;
  }

  async create(payload: UpsertSublocationDto) {
    const city = await this.ensureCityExists(payload.data.city_id);
    const localityName = cleanLocalityName(
      payload.data.locality_name,
      city.cityName,
    );
    await this.ensureUnique(city, localityName);

    const sublocation = this.sublocationRepository.create({
      cityId: payload.data.city_id,
      localityName,
      postalCode: payload.data.postal_code,
      description: payload.data.description ?? null,
      isActive: payload.data.is_active,
    });
    const saved = await this.sublocationRepository.save(sublocation);
    return { id: saved.id, record: await this.details(saved.id) };
  }

  async update(id: number, payload: UpsertSublocationDto) {
    const sublocation = await this.getSublocation(id);
    const city = await this.ensureCityExists(payload.data.city_id);
    const localityName = cleanLocalityName(
      payload.data.locality_name,
      city.cityName,
    );
    await this.ensureUnique(city, localityName, sublocation);

    sublocation.cityId = payload.data.city_id;
    sublocation.localityName = localityName;
    sublocation.postalCode = payload.data.postal_code;
    sublocation.description = payload.data.description ?? null;
    sublocation.isActive = payload.data.is_active;
    await this.sublocationRepository.save(sublocation);

    return { id, record: await this.details(id) };
  }

  async updateStatus(id: number, status: number) {
    const sublocation = await this.getSublocation(id);
    sublocation.isActive = status === 1 ? 1 : 0;
    await this.sublocationRepository.save(sublocation);
    return { id, record: await this.details(id) };
  }

  async remove(id: number) {
    const sublocation = await this.getSublocation(id);
    await this.sublocationRepository.delete(sublocation.id);
    return { id, deleted: true };
  }

  private async getSublocation(id: number): Promise<Sublocation> {
    const sublocation = await this.sublocationRepository.findOne({
      where: { id },
    });
    if (!sublocation) {
      throw new NotFoundException('Sublocation not found');
    }
    return sublocation;
  }

  private async ensureCityExists(cityId: number): Promise<City> {
    const city = await this.cityRepository.findOne({
      where: { id: cityId, isActive: 1 },
    });
    if (!city) {
      throw new NotFoundException('Active city not found');
    }
    return city;
  }

  /**
   * Refuses a name another locality of the city already has, once case,
   * spaces and punctuation are ignored ("JP Nagar" vs "J. P. Nagar,"). An
   * edit that keeps a record's own name passes even if an older duplicate
   * exists, so such records can still be edited and merged.
   */
  private async ensureUnique(
    city: City,
    localityName: string,
    current?: Sublocation,
  ): Promise<void> {
    const key = localityKey(localityName, city.cityName);
    const keepsOwnName =
      !!current &&
      current.cityId === city.id &&
      localityKey(current.localityName, city.cityName) === key;
    const others = await this.sublocationRepository.find({
      where: { cityId: city.id },
      select: { id: true, localityName: true },
    });
    const clash = others.find(
      (other) =>
        other.id !== current?.id &&
        (other.localityName.toLowerCase() === localityName.toLowerCase() ||
          (!keepsOwnName &&
            localityKey(other.localityName, city.cityName) === key)),
    );
    if (clash) {
      throw new ConflictException(
        `"${clash.localityName}" already exists for the selected city`,
      );
    }
  }
}
