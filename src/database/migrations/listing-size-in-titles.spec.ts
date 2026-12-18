import { QueryRunner } from 'typeorm';
import { ListingSizeInTitles1787300000000, withSize } from './1787300000000-ListingSizeInTitles';
import { renderTemplate } from '../../modules/seo-engine/seo-utils';

describe('withSize', () => {
  it('puts {Size} before the type once', () => {
    expect(withSize('{Property_Type} for Rent in {Sub_Locality}, {City}')).toBe(
      '{Size} {Property_Type} for Rent in {Sub_Locality}, {City}',
    );
    expect(withSize('Properties for Rent in {Sub_Locality}')).toBe('{Size} Properties for Rent in {Sub_Locality}');
    expect(withSize('{Size} {Property_Type} for Resale')).toBeNull();
    expect(withSize(null)).toBeNull();
  });

  it('renders the same text on pages without a size', () => {
    const t = withSize('Explore {Property_Type} for Rent in {City}.')!;
    expect(renderTemplate(t, { Size: '', Property_Type: 'Apartments', City: 'Coimbatore' })).toBe(
      'Explore Apartments for Rent in Coimbatore.',
    );
    expect(renderTemplate(t, { Size: '3 BHK', Property_Type: 'Apartments', City: 'Coimbatore' })).toBe(
      'Explore 3 BHK Apartments for Rent in Coimbatore.',
    );
  });
});

describe('ListingSizeInTitles1787300000000', () => {
  it('updates sale and rent templates with a version snapshot', async () => {
    const calls: Array<[string, any[]]> = [];
    const rows = [
      { id: 1, config_key: 'template:listing:apartment:rent', revision: 2, meta_title: '{Property_Type} for Rent', meta_description: 'Explore {Property_Type}.', h1: '{Property_Type} for Rent' },
      { id: 2, config_key: 'template:listing:villa:buy', revision: 1, meta_title: '{Size} {Property_Type}', meta_description: '{Size} x', h1: '{Size} y' },
    ];
    const q = {
      query: jest.fn(async (sql: string, args: any[] = []) => {
        calls.push([sql, args]);
        return sql.startsWith('SELECT') ? rows : [];
      }),
    } as unknown as QueryRunner;
    await new ListingSizeInTitles1787300000000().up(q);
    expect(calls).toHaveLength(3);
    expect(calls[1][0]).toContain('seo_config_versions');
    expect(calls[2][0]).toContain('meta_title=?,meta_description=?,h1=?,revision=revision+1');
    expect(calls[2][1]).toEqual(['{Size} {Property_Type} for Rent', 'Explore {Size} {Property_Type}.', '{Size} {Property_Type} for Rent', 1]);
  });
});
