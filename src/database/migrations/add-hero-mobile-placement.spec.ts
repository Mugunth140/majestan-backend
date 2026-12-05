import { QueryRunner } from 'typeorm';
import { AddHeroMobilePlacement1787100000000 } from './1787100000000-AddHeroMobilePlacement';

const runner = () => {
  const sql: string[] = [];
  const query = jest.fn(async (q: string) => {
    sql.push(q);
    return [];
  });
  return { sql, queryRunner: { query } as unknown as QueryRunner };
};

describe('add hero_mobile ad placement', () => {
  it('adds hero_mobile to the placement enum', async () => {
    const { sql, queryRunner } = runner();
    await new AddHeroMobilePlacement1787100000000().up(queryRunner);
    expect(sql).toEqual([
      "ALTER TABLE `ads` MODIFY `placement` ENUM('hero','offers','mega_menu','listing_feed','announcement','popup','hero_mobile') NOT NULL DEFAULT 'hero'",
    ]);
  });

  it('deletes hero_mobile ads before restoring the old enum', async () => {
    const { sql, queryRunner } = runner();
    await new AddHeroMobilePlacement1787100000000().down(queryRunner);
    expect(sql).toEqual([
      "DELETE FROM `ads` WHERE `placement` = 'hero_mobile'",
      "ALTER TABLE `ads` MODIFY `placement` ENUM('hero','offers','mega_menu','listing_feed','announcement','popup') NOT NULL DEFAULT 'hero'",
    ]);
  });
});
