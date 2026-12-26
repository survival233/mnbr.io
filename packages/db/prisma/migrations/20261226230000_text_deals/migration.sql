-- CreateTable
CREATE TABLE "text_deals" (
    "id" UUID NOT NULL,
    "marketplace_offer_id" VARCHAR(128) NOT NULL,
    "shopper_key" VARCHAR(255) NOT NULL,
    "shopper_chat_id" VARCHAR(255),
    "traveler_key" VARCHAR(255) NOT NULL,
    "traveler_name" VARCHAR(255) NOT NULL,
    "buyer_id" UUID NOT NULL,
    "traveler_id" UUID NOT NULL,
    "item" VARCHAR(200) NOT NULL,
    "item_url" VARCHAR(2000),
    "from_city" VARCHAR(100) NOT NULL,
    "to_city" VARCHAR(100) NOT NULL,
    "departs" DATE NOT NULL,
    "deliver_by" DATE NOT NULL,
    "item_cost_cents" INTEGER NOT NULL,
    "traveler_fee_cents" INTEGER NOT NULL,
    "mnbr_fee_cents" INTEGER NOT NULL,
    "total_cents" INTEGER NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'agreed',
    "shopper_link_hash" CHAR(64),
    "shopper_link_until" TIMESTAMPTZ,
    "traveler_link_hash" CHAR(64),
    "traveler_link_until" TIMESTAMPTZ,
    "shopper_told" VARCHAR(16),
    "traveler_told" VARCHAR(16),
    "closed" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "text_deals_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "text_deals_marketplace_offer_id_key" ON "text_deals"("marketplace_offer_id");
CREATE UNIQUE INDEX "text_deals_shopper_link_hash_key" ON "text_deals"("shopper_link_hash");
CREATE UNIQUE INDEX "text_deals_traveler_link_hash_key" ON "text_deals"("traveler_link_hash");
CREATE INDEX "text_deals_closed_created_at_idx" ON "text_deals"("closed", "created_at");
CREATE INDEX "text_deals_shopper_key_idx" ON "text_deals"("shopper_key");
CREATE INDEX "text_deals_traveler_key_idx" ON "text_deals"("traveler_key");
