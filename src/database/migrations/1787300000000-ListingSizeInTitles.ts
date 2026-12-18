import type { MigrationInterface, QueryRunner } from 'typeorm';

const FIELDS = ['meta_title', 'meta_description', 'h1'] as const;

/** Puts {Size} before the type in a template text; null when it already has it or has no type. */
export function withSize(text: string | null): string | null {
  if (!text || text.includes('{Size}')) return null;
  if (text.includes('{Property_Type}'))
    return text.replace('{Property_Type}', '{Size} {Property_Type}');
  if (/\bProperties\b/.test(text))
    return text.replace(/\bProperties\b/, '{Size} Properties');
  return null;
}

/**
 * BHK listing pages (3-bhk-apartments-for-rent-in-peelamedu-coimbatore) rendered
 * the same title, H1 and description as the plain type page, so Search Console
 * left them "Crawled - currently not indexed" as duplicates (2026-12-18). The
 * sale and rent templates get the {Size} variable the resale ones already
 * have; it renders empty on pages without a size, so those keep their text.
 */
export class ListingSizeInTitles1787300000000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    const rows = await q.query(
      `SELECT * FROM seo_configs WHERE scope='template'
        AND (config_key LIKE 'template:listing:%:buy' OR config_key LIKE 'template:listing:%:rent')`,
    );
    for (const row of rows) {
      const changes = FIELDS.flatMap((field) => {
        const next = withSize(row[field]);
        return next ? [[field, next] as const] : [];
      });
      if (!changes.length) continue;
      await q.query(
        'INSERT INTO seo_config_versions (config_key,revision,snapshot) VALUES (?,?,?)',
        [row.config_key, row.revision, JSON.stringify({ config: row })],
      );
      await q.query(
        `UPDATE seo_configs SET ${changes.map(([f]) => `${f}=?`).join(',')},revision=revision+1 WHERE id=?`,
        [...changes.map(([, v]) => v), row.id],
      );
    }
  }

  async down(): Promise<void> {
    // Previous values are kept in seo_config_versions and can be restored from the admin.
  }
}
