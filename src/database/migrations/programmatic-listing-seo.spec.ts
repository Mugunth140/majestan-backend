import { QueryRunner } from 'typeorm';
import { ProgrammaticListingSeo1787400000000 } from './1787400000000-ProgrammaticListingSeo';

const template = {
  id: 7,
  config_key: 'template:listing:apartment:buy',
  scope: 'template',
  revision: 3,
  meta_title: '{Size} {Property_Type} for Sale',
  settings: { scope: 'listing', intent: 'buy' },
  created_at: new Date('2026-01-01T00:00:00Z'),
  updated_at: new Date('2026-01-02T00:00:00Z'),
};

/** A QueryRunner whose answers depend on the SQL; every call is recorded. */
function runner(answers: {
  rules?: number;
  legacy?: number;
  templates?: any[];
  snapshots?: any[];
}) {
  const calls: Array<[string, any[]]> = [];
  const q = {
    hasTable: jest.fn(async () => true),
    query: jest.fn(async (sql: string, args: any[] = []) => {
      calls.push([sql, args]);
      if (sql.includes('COUNT(*)') && sql.includes('seo_listing_pages'))
        return [{ n: answers.rules ?? 0 }];
      if (sql.includes('COUNT(*)') && sql.includes('listing_page_seo'))
        return [{ n: answers.legacy ?? 0 }];
      if (sql.startsWith('SELECT * FROM seo_configs'))
        return answers.templates ?? [];
      if (sql.startsWith('SELECT') && sql.includes('seo_config_versions'))
        return answers.snapshots ?? [];
      return [];
    }),
  } as unknown as QueryRunner;
  return { q, calls };
}

describe('ProgrammaticListingSeo1787400000000', () => {
  it('aborts_when_rules_exist', async () => {
    await expect(
      new ProgrammaticListingSeo1787400000000().up(runner({ rules: 1 }).q),
    ).rejects.toThrow('seo_listing_pages is not empty');
    await expect(
      new ProgrammaticListingSeo1787400000000().up(runner({ legacy: 2 }).q),
    ).rejects.toThrow('listing_page_seo is not empty');
  });

  it('snapshots_then_deletes_templates', async () => {
    const { q, calls } = runner({ templates: [template] });
    await new ProgrammaticListingSeo1787400000000().up(q);
    const writes = calls
      .map(([sql]) => sql)
      .filter((sql) => !sql.startsWith('SELECT'));
    expect(writes[0]).toContain('INSERT INTO seo_config_versions');
    expect(writes[1]).toBe(
      "DELETE FROM seo_configs WHERE config_key LIKE 'template:listing:%'",
    );
    expect(writes[2]).toBe('DROP TABLE IF EXISTS seo_listing_pages');
    expect(writes[3]).toBe('DROP TABLE IF EXISTS listing_page_seo');
    const [, args] = calls.find(([sql]) =>
      sql.includes('INSERT INTO seo_config_versions'),
    )!;
    expect(args[0]).toBe('template:listing:apartment:buy');
    expect(args[1]).toBe(3);
    expect(JSON.parse(args[2])).toMatchObject({
      reason: 'programmatic-listing-seo',
      config: { id: 7, meta_title: '{Size} {Property_Type} for Sale' },
    });
  });

  it('down_recreates_tables_and_restores_templates', async () => {
    const snapshot = JSON.stringify({
      reason: 'programmatic-listing-seo',
      config: { ...template, created_at: '2026-01-01T00:00:00.000Z' },
    });
    const { q, calls } = runner({
      snapshots: [{ config_key: template.config_key, snapshot }],
    });
    await new ProgrammaticListingSeo1787400000000().down(q);
    const sqls = calls.map(([sql]) => sql);
    expect(
      sqls.some((s) =>
        s.includes('CREATE TABLE IF NOT EXISTS seo_listing_pages'),
      ),
    ).toBe(true);
    expect(
      sqls.some((s) =>
        s.includes('CREATE TABLE IF NOT EXISTS listing_page_seo'),
      ),
    ).toBe(true);
    const [sql, args] = calls.find(([s]) =>
      s.startsWith('INSERT IGNORE INTO seo_configs'),
    )!;
    // Same column types as prod (MySQL 8 rejects timestamp + CURRENT_TIMESTAMP(6)).
    const legacy = sqls.find((s) =>
      s.includes('CREATE TABLE IF NOT EXISTS listing_page_seo'),
    )!;
    expect(legacy).toContain(
      'created_at timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)',
    );
    expect(legacy).toContain(
      'updated_at timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)',
    );
    // Timestamps take their defaults; JSON columns go back as JSON text.
    expect(sql).not.toContain('created_at');
    expect(sql).toContain('`settings`');
    expect(args).toContain(JSON.stringify({ scope: 'listing', intent: 'buy' }));
    expect(args).toContain(7);
  });
});
