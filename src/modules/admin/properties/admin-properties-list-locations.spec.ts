jest.mock('bun', () => ({ S3Client: jest.fn(), S3File: jest.fn() }), {
  virtual: true,
});
jest.mock('meilisearch', () => ({ Meilisearch: jest.fn() }), { virtual: true });

import { AdminPropertiesService } from './admin-properties.service';
import { PropertyLocation } from '../../../database/entities/property-location.entity';

// The CRM's property list shows each row's first location. It is read for the
// whole page in one query instead of a findOne (two queries) per row.
describe('AdminPropertiesService.listAll locations', () => {
  const page = [{ id: 7, city: 'Coimbatore', propertyImages: Promise.resolve([]) }, { id: 9, city: 'Madurai', propertyImages: Promise.resolve([]) }, { id: 3, city: 'Salem', propertyImages: Promise.resolve([]) }];
  const city = (id: number, cityName: string) => ({ id, cityName });

  const run = async (locations: any[]) => {
    const qb: any = new Proxy({}, { get: (_t, key) => (key === 'getManyAndCount' ? async () => [page, 3] : () => qb) });
    const find = jest.fn().mockResolvedValue(locations);
    const findOne = jest.fn();
    const getRepository = jest.fn((entity) => (entity === PropertyLocation ? { find, findOne } : { createQueryBuilder: () => qb }));
    const service = new AdminPropertiesService({ getRepository } as any, { resolveImageUrls: (x: any) => x } as any, {} as any);
    return { result: await service.listAll({ page: 1, limit: 10 } as any), find, findOne };
  };

  it('reads the page\'s locations in one query, ordered as findOne picked the first', async () => {
    const { find, findOne } = await run([]);
    expect(findOne).not.toHaveBeenCalled();
    expect(find).toHaveBeenCalledTimes(1);
    const options = find.mock.calls[0][0];
    expect(options.where.propertyId.value).toEqual([7, 9, 3]);
    expect(options.relations).toEqual({ sublocation: { city: true } });
    expect(options.order).toEqual({ propertyId: 'ASC', locationId: 'ASC' });
  });

  it('gives each property its first location, and none to a property without one', async () => {
    const { result } = await run([
      { propertyId: 7, locationId: 4, sublocation: { id: 4, localityName: 'Gandhipuram', city: city(1, 'Coimbatore') } },
      { propertyId: 7, locationId: 8, sublocation: { id: 8, localityName: 'Peelamedu', city: city(1, 'Coimbatore') } },
      { propertyId: 9, locationId: 2, sublocation: { id: 2, localityName: 'Anna Nagar', city: city(3, 'Madurai') } },
    ]);
    const pick = ({ id, cityId, cityName, sublocationId, localityName }: any) => ({ id, cityId, cityName, sublocationId, localityName });
    expect(result.items.map(pick)).toEqual([
      { id: 7, cityId: 1, cityName: 'Coimbatore', sublocationId: 4, localityName: 'Gandhipuram' },
      { id: 9, cityId: 3, cityName: 'Madurai', sublocationId: 2, localityName: 'Anna Nagar' },
      { id: 3, cityId: null, cityName: 'Salem', sublocationId: null, localityName: null },
    ]);
  });
});
