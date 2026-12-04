import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * /photos sub-pages repeat the parent page's gallery with boilerplate around it
 * (SEO audit 2026-12-04): ~2,000 thin URLs competing with their own parents.
 * Mark them noindex (follow stays on) in the property/project templates and in
 * any entity override that sets the photos section. Sitemaps already skip
 * sections with robots_index false. Editors can turn a page back on in the admin.
 */
export class NoindexPhotoSubpages1787000000000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    const rows = await q.query(
      "SELECT * FROM seo_configs WHERE scope IN ('template','property','project')",
    );
    const parse = (v: any) => {
      if (!v) return {};
      if (typeof v !== 'string') return v;
      try {
        return JSON.parse(v);
      } catch {
        return null;
      }
    };
    for (const row of rows) {
      const settings = parse(row.settings) || {};
      const scope = row.scope === 'template' ? settings.scope : row.scope;
      if (!['property', 'project'].includes(scope)) continue;
      const sections = parse(row.section_seo);
      if (!sections || typeof sections !== 'object' || Array.isArray(sections))
        continue;
      const photos = sections.photos;
      // Entity rows without a photos section inherit the template.
      if (!photos && row.scope !== 'template') continue;
      if (
        photos &&
        (photos.robots_index === false || photos.robots_index === 0)
      )
        continue;
      sections.photos = { ...(photos || {}), robots_index: false };
      await q.query(
        'INSERT INTO seo_config_versions (config_key,revision,snapshot) VALUES (?,?,?)',
        [row.config_key, row.revision, JSON.stringify({ config: row })],
      );
      await q.query(
        'UPDATE seo_configs SET section_seo=?,revision=revision+1 WHERE id=?',
        [JSON.stringify(sections), row.id],
      );
    }
  }
  async down(): Promise<void> {
    // Previous values are kept in seo_config_versions and can be restored from the admin.
  }
}
