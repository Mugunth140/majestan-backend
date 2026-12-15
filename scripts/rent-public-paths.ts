/**
 * Rent listing URLs → the rent pattern (src/modules/properties/utils/rent-slug.util.ts).
 *
 *   bun scripts/rent-public-paths.ts            dry run: CSV of every rent listing to stdout
 *   bun scripts/rent-public-paths.ts --apply    move changed listings (301 from old URLs)
 *
 * --apply needs SEO_ACTOR_ID (the CRM user id recorded on versions/redirects).
 */
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { SeoEngineService } from '../src/modules/seo-engine/seo-engine.service';

const csv = (v: string | number | boolean | null | undefined) =>
  `"${String(v ?? '').replace(/"/g, '""')}"`;

async function main() {
  const apply = process.argv.includes('--apply');
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error'],
  });
  try {
    const seo = app.get(SeoEngineService);
    if (!apply) {
      const plan = await seo.rentPathPlan();
      console.log('id,property_type,changed,old_path,new_path');
      for (const r of plan)
        console.log(
          [
            r.id,
            r.property_type,
            r.changed ? 'yes' : 'no',
            r.old_path,
            r.new_path,
          ]
            .map(csv)
            .join(','),
        );
      console.error(
        `${plan.length} rent listings, ${plan.filter((r) => r.changed).length} would change`,
      );
      return;
    }
    const actor = Number(process.env.SEO_ACTOR_ID);
    if (!Number.isSafeInteger(actor) || actor < 1)
      throw new Error('Set SEO_ACTOR_ID to a CRM user id');
    const { moved, failed } = await seo.applyRentPaths(actor);
    console.log('id,status,old_path,new_path,error');
    for (const r of moved)
      console.log(
        [r.id, 'moved', r.old_path, r.new_path, ''].map(csv).join(','),
      );
    for (const r of failed)
      console.log([r.id, 'failed', '', r.new_path, r.error].map(csv).join(','));
    console.error(`moved ${moved.length}, failed ${failed.length}`);
  } finally {
    await app.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
