-- AlterTable
ALTER TABLE "plugin_deals" ADD COLUMN "network" VARCHAR(16),
ADD COLUMN "buyer_networks" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "traveler_networks" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "wallet_setups" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "last_tx" VARCHAR(66);

-- Every deal so far is on Base's test network.
UPDATE "plugin_deals" SET "network" = 'base' WHERE "deal_id" IS NOT NULL;
UPDATE "plugin_deals" SET "buyer_networks" = ARRAY['base'] WHERE "buyer_wallet" IS NOT NULL;
UPDATE "plugin_deals" SET "traveler_networks" = ARRAY['base'] WHERE "traveler_wallet" IS NOT NULL;
