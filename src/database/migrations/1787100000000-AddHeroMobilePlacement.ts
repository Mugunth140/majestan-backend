import { MigrationInterface, QueryRunner } from 'typeorm';

// Short 2:1 home banner shown on phones (placement 'hero_mobile').
export class AddHeroMobilePlacement1787100000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      "ALTER TABLE `ads` MODIFY `placement` ENUM('hero','offers','mega_menu','listing_feed','announcement','popup','hero_mobile') NOT NULL DEFAULT 'hero'",
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("DELETE FROM `ads` WHERE `placement` = 'hero_mobile'");
    await queryRunner.query(
      "ALTER TABLE `ads` MODIFY `placement` ENUM('hero','offers','mega_menu','listing_feed','announcement','popup') NOT NULL DEFAULT 'hero'",
    );
  }
}
