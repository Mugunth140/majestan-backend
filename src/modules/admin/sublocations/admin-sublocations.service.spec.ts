import { ConflictException } from '@nestjs/common';
import { AdminSublocationsService } from './admin-sublocations.service';

const bangalore = { id: 2, cityName: 'Bangalore', isActive: 1 };

function setup(existing: { id: number; localityName: string }[]) {
  const saved: Record<string, unknown>[] = [];
  const sublocations = {
    find: jest.fn().mockResolvedValue(existing),
    findOne: jest.fn(({ where }: { where: { id: number } }) =>
      Promise.resolve(
        existing
          .map((e) => ({ ...e, cityId: bangalore.id }))
          .find((e) => e.id === where.id) ?? null,
      ),
    ),
    create: jest.fn((row: Record<string, unknown>) => row),
    save: jest.fn((row: Record<string, unknown>) => {
      saved.push({ ...row });
      return Promise.resolve({ id: 99, ...row });
    }),
  };
  const cities = { findOne: jest.fn().mockResolvedValue(bangalore) };
  const service = new AdminSublocationsService(
    sublocations as never,
    cities as never,
  );
  jest.spyOn(service, 'details').mockResolvedValue({});
  return { service, saved };
}

const payload = (locality_name: string) => ({
  data: { city_id: bangalore.id, locality_name, is_active: 1 },
});

describe('AdminSublocationsService locality names', () => {
  it('saves a pasted address part without the comma and city', async () => {
    const { service, saved } = setup([]);
    await service.create(payload('Whitefield, Bangalore,') as never);
    expect(saved[0].localityName).toBe('Whitefield');
  });

  it('refuses a new spelling of an existing locality', async () => {
    const { service } = setup([{ id: 5, localityName: 'J. P. Nagar,' }]);
    await expect(service.create(payload('JP Nagar') as never)).rejects.toThrow(
      new ConflictException(
        '"J. P. Nagar," already exists for the selected city',
      ),
    );
  });

  it('lets an older duplicate be cleaned up in place', async () => {
    const { service, saved } = setup([
      { id: 5, localityName: 'Sarjapur Road,' },
      { id: 6, localityName: 'Sarjapur Road, Bangalore' },
    ]);
    await service.update(5, payload('Sarjapur Road,') as never);
    expect(saved[0].localityName).toBe('Sarjapur Road');
  });

  it('still refuses an edit to a name another record has exactly', async () => {
    const { service } = setup([
      { id: 5, localityName: 'Sarjapur Road,' },
      { id: 6, localityName: 'Sarjapur Road' },
    ]);
    await expect(
      service.update(5, payload('Sarjapur Road') as never),
    ).rejects.toThrow(ConflictException);
  });
});
