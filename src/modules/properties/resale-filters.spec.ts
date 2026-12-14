import {
  RESALE_TYPES,
  findSizeStep,
  normalisedAreaSql,
  resaleConditionSql,
  sizeStepSql,
  sizeStepsFor,
} from './resale-filters';

const keys = (t: string) => sizeStepsFor(t).map((s) => s.key);
const cols = {
  plotArea: 'd.plot_area',
  areaSqft: 'd.area_sqft',
  superBuiltUp: 'd.super_built_up_area',
  carpet: 'd.carpet_area',
  areaUnit: 'd.area_unit',
  plotSizeCents: 'd.plot_size_cents',
};

describe('resale-filters', () => {
  it('lists size steps per type', () => {
    expect(keys('farmland')).toEqual([
      'below-1-acre',
      '1-acre-to-2-acres',
      '2-acres-to-5-acres',
      '5-acres-to-10-acres',
      'above-10-acres',
    ]);
    expect(keys('plot')).toEqual([
      'below-3-cents',
      '3-cents-to-5-cents',
      '5-cents-to-10-cents',
      'above-10-cents',
    ]);
    const sq = [
      'below-1000-sq-ft',
      '1000-sq-ft-to-2000-sq-ft',
      '2000-sq-ft-to-5000-sq-ft',
      '5000-sq-ft-to-10000-sq-ft',
      'above-10000-sq-ft',
    ];
    expect(keys('commercial')).toEqual(sq);
    expect(keys('industrial')).toEqual(sq);
    const bhk = ['1-bhk', '2-bhk', '3-bhk', '4-bhk'];
    for (const t of ['apartment', 'villa', 'individual_portion', 'portion', 'farm_house']) {
      expect(keys(t)).toEqual(bhk);
    }
    expect(sizeStepsFor('coworking')).toEqual([]);
    expect(sizeStepsFor('')).toEqual([]);
  });

  it('exposes resale types without coworking', () => {
    expect(RESALE_TYPES).toContain('farm_house');
    expect(RESALE_TYPES).not.toContain('coworking');
  });

  it('finds steps by key and type', () => {
    expect(findSizeStep('farmland', '1-acre-to-2-acres')).toMatchObject({
      minSqft: 43560,
      maxSqft: 87120,
      label: '1–2 Acre',
    });
    const above = findSizeStep('plot', 'above-10-cents')!;
    expect(above.minSqft).toBe(4356);
    expect(above.maxSqft).toBeNull();
    expect(findSizeStep('plot', 'below-3-cents')!.label).toBe('Below 3 Cent');
    expect(findSizeStep('commercial', 'above-10000-sq-ft')!.label).toBe('Above 10,000 Sq Ft');
    expect(findSizeStep('commercial', '1000-sq-ft-to-2000-sq-ft')!.label).toBe('1,000–2,000 Sq Ft');
    expect(findSizeStep('apartment', '2-bhk')).toMatchObject({
      label: '2 BHK',
      bedrooms: 2,
      minSqft: null,
      maxSqft: null,
    });
    expect(findSizeStep('apartment', 'below-3-cents')).toBeNull();
    expect(findSizeStep('plot', '2-bhk')).toBeNull();
  });

  it('matches every resale variant', () => {
    const sql = resaleConditionSql('c', 't');
    expect(sql).toContain("LIKE 'resale%'");
    expect(sql).not.toMatch(/IN \('resale'\)/);
    expect(sql).toContain("REPLACE(");
    expect(sql).toContain("NULLIF(TRIM(c), '')");
  });

  it('trims the transaction type fallback too', () => {
    expect(resaleConditionSql('c', 't')).toContain("TRIM(COALESCE(NULLIF(TRIM(c), ''), t))");
  });

  it('normalises acres and cents to sq ft', () => {
    const land = normalisedAreaSql('land', cols);
    for (const f of ['43560', '435.6', '2400', '9']) expect(land).toContain(f);
    expect(land).toContain('d.area_unit');
    expect(land).toMatch(/NULLIF\(d\.plot_size_cents, 0\) \* 435\.6/);
    // area_sqft is already sq ft: bare fallback, no unit factor
    expect(land).toMatch(/NULLIF\(d\.area_sqft, 0\)\)$/);
    const built = normalisedAreaSql('built', cols);
    const i = (s: string) => built.indexOf(s);
    expect(i('d.super_built_up_area')).toBeGreaterThanOrEqual(0);
    expect(i('d.super_built_up_area')).toBeLessThan(i('d.area_sqft'));
    expect(i('d.area_sqft')).toBeLessThan(i('d.carpet_area'));
  });

  it('builds step SQL', () => {
    expect(sizeStepSql(findSizeStep('apartment', '4-bhk')!, 'A', 'd.bedrooms')).toEqual({
      sql: 'd.bedrooms >= ?',
      params: [4],
    });
    expect(sizeStepSql(findSizeStep('apartment', '2-bhk')!, 'A', 'd.bedrooms')).toEqual({
      sql: 'd.bedrooms = ?',
      params: [2],
    });
    expect(sizeStepSql(findSizeStep('commercial', '1000-sq-ft-to-2000-sq-ft')!, 'A', 'b')).toEqual({
      sql: '(A) >= ? AND (A) < ?',
      params: [1000, 2000],
    });
    expect(sizeStepSql(findSizeStep('commercial', 'below-1000-sq-ft')!, 'A', 'b')).toEqual({
      sql: '(A) < ?',
      params: [1000],
    });
    expect(sizeStepSql(findSizeStep('commercial', 'above-10000-sq-ft')!, 'A', 'b')).toEqual({
      sql: '(A) >= ?',
      params: [10000],
    });
  });
});
