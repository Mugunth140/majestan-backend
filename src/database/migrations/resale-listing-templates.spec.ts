import { QueryRunner } from 'typeorm';
import { ResaleListingTemplates1787200000000 } from './1787200000000-ResaleListingTemplates';

const RESALE_TYPES = [
  'properties',
  'apartment',
  'villa',
  'individual_portion',
  'portion',
  'farm_house',
  'farmland',
  'plot',
  'commercial',
  'industrial',
];

function runner() {
  const calls: Array<[string, any[]]> = [];
  const query = jest.fn(async (sql: string, args: any[] = []) => {
    calls.push([sql, args]);
    return [];
  });
  return { calls, q: { query } as unknown as QueryRunner };
}

describe('ResaleListingTemplates1787200000000', () => {
  it('seeds ten resale templates and the missing buy and rent templates', async () => {
    const { calls, q } = runner();
    await new ResaleListingTemplates1787200000000().up(q);
    expect(calls).toHaveLength(14);
    expect(calls.every(([sql]) => sql.includes('INSERT'))).toBe(true);

    const resale = calls.filter(([, a]) => a[0].endsWith(':resale'));
    expect(resale.map(([, a]) => a[0]).sort()).toEqual(
      RESALE_TYPES.map((t) => `template:listing:${t}:resale`).sort(),
    );
    for (const [sql, a] of resale) {
      expect(sql).toContain('ON DUPLICATE KEY UPDATE');
      expect(sql).not.toContain('INSERT IGNORE');
      expect(a[1]).toBe(
        '{Size} {Property_Type} for Resale in {Sub_Locality}, {City} | Majestan Realty',
      );
      expect(a[2]).toBe(
        'Explore {Size} {Property_Type} for resale in {Sub_Locality}, {City}. Compare second-hand listings and prices with Majestan Realty.',
      );
      expect(a[3]).toBe(
        '{Size} {Property_Type} for Resale in {Sub_Locality}, {City}',
      );
      const type = a[0].split(':')[2];
      expect(JSON.parse(a[4])).toEqual({
        scope: 'listing',
        property_type: type === 'properties' ? null : type,
        intent: 'resale',
      });
    }
  });

  it('inserts only portion and farm_house buy keys, never overwriting', async () => {
    const { calls, q } = runner();
    await new ResaleListingTemplates1787200000000().up(q);
    const buy = calls.filter(([, a]) => a[0].endsWith(':buy'));
    expect(buy.map(([, a]) => a[0]).sort()).toEqual([
      'template:listing:farm_house:buy',
      'template:listing:portion:buy',
    ]);
    for (const [sql, a] of buy) {
      expect(sql).toContain('INSERT IGNORE');
      expect(sql).not.toContain('ON DUPLICATE');
      expect(a[1]).toBe(
        '{Property_Type} for Sale in {Sub_Locality}, {City} | Majestan Realty',
      );
      expect(a[2]).toBe(
        'Explore {Property_Type} for Sale in {Sub_Locality}, {City}. Compare current listings and prices with Majestan Realty.',
      );
      expect(a[3]).toBe('{Property_Type} for Sale in {Sub_Locality}, {City}');
      expect(JSON.parse(a[4])).toEqual({
        scope: 'listing',
        property_type: a[0].split(':')[2],
        intent: 'buy',
      });
    }
  });

  it('inserts only portion and farm_house rent keys, worded as sibling rent templates', async () => {
    const { calls, q } = runner();
    await new ResaleListingTemplates1787200000000().up(q);
    const rent = calls.filter(([, a]) => a[0].endsWith(':rent'));
    expect(rent.map(([, a]) => a[0]).sort()).toEqual([
      'template:listing:farm_house:rent',
      'template:listing:portion:rent',
    ]);
    for (const [sql, a] of rent) {
      expect(sql).toContain('INSERT IGNORE');
      expect(sql).not.toContain('ON DUPLICATE');
      expect(a[1]).toBe(
        '{Property_Type} for Rent in {Sub_Locality}, {City} | Majestan Realty',
      );
      expect(a[2]).toBe(
        'Explore {Property_Type} for Rent in {Sub_Locality}, {City}. Compare current listings and prices with Majestan Realty.',
      );
      expect(a[3]).toBe('{Property_Type} for Rent in {Sub_Locality}, {City}');
      expect(JSON.parse(a[4])).toEqual({
        scope: 'listing',
        property_type: a[0].split(':')[2],
        intent: 'rent',
      });
    }
  });

  it('down deletes only the ten resale keys and no buy or rent key', async () => {
    const { calls, q } = runner();
    await new ResaleListingTemplates1787200000000().down(q);
    expect(calls).toHaveLength(1);
    const [sql, args] = calls[0];
    expect(sql).toContain('DELETE FROM seo_configs');
    expect(sql).toContain("scope='template'");
    expect(args[0]).toHaveLength(10);
    expect(args[0].some((k: string) => k.endsWith(':buy') || k.endsWith(':rent'))).toBe(false);
    expect([...args[0]].sort()).toEqual(
      RESALE_TYPES.map((t) => `template:listing:${t}:resale`).sort(),
    );
  });
});
