import { QueryRunner } from 'typeorm';
import { NoindexPhotoSubpages1787000000000 } from './1787000000000-NoindexPhotoSubpages';

describe('noindex photo sub-pages', () => {
  it('turns off indexing for photos in templates and explicit overrides only', async () => {
    const rows = [
      // property template with an indexed photos section
      {
        id: 1,
        config_key: 't1',
        revision: 3,
        scope: 'template',
        settings: '{"scope":"property"}',
        section_seo:
          '{"photos":{"meta_title":"Photos","robots_index":true},"floor_plan":{"robots_index":true}}',
      },
      // project template with no photos section yet
      {
        id: 2,
        config_key: 't2',
        revision: 0,
        scope: 'template',
        settings: { scope: 'project' },
        section_seo: {},
      },
      // listing template: untouched
      {
        id: 3,
        config_key: 't3',
        revision: 0,
        scope: 'template',
        settings: { scope: 'listing' },
        section_seo: {},
      },
      // property override without photos: inherits the template, untouched
      {
        id: 4,
        config_key: 'p4',
        revision: 1,
        scope: 'property',
        settings: null,
        section_seo: '{"floor_plan":{}}',
      },
      // project override that already says noindex: untouched
      {
        id: 5,
        config_key: 'j5',
        revision: 1,
        scope: 'project',
        settings: null,
        section_seo: { photos: { robots_index: 0 } },
      },
      // property override with photos indexed
      {
        id: 6,
        config_key: 'p6',
        revision: 2,
        scope: 'property',
        settings: null,
        section_seo: { photos: { h1: 'Gallery' } },
      },
    ];
    const updates: [number, any][] = [];
    const versions: string[] = [];
    const query = jest.fn(async (sql: string, args: any[] = []) => {
      if (sql.startsWith('SELECT')) return rows;
      if (sql.startsWith('INSERT INTO seo_config_versions'))
        versions.push(args[0]);
      if (sql.startsWith('UPDATE'))
        updates.push([args[1], JSON.parse(args[0])]);
      return [];
    });
    await new NoindexPhotoSubpages1787000000000().up({
      query,
    } as unknown as QueryRunner);

    expect(updates.map(([id]) => id)).toEqual([1, 2, 6]);
    expect(versions).toEqual(['t1', 't2', 'p6']);
    expect(updates[0][1]).toEqual({
      photos: { meta_title: 'Photos', robots_index: false },
      floor_plan: { robots_index: true },
    });
    expect(updates[1][1]).toEqual({ photos: { robots_index: false } });
    expect(updates[2][1]).toEqual({
      photos: { h1: 'Gallery', robots_index: false },
    });
  });
});
