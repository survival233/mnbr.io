-- CreateTable
CREATE TABLE "plugin_deals" (
    "offer_id" UUID NOT NULL,
    "buyer_wallet" VARCHAR(42),
    "traveler_wallet" VARCHAR(42),
    "deal_id" VARCHAR(66),
    "terms" JSONB,
    "agreement" TEXT,
    "traveler_signature" TEXT,
    "state" VARCHAR(16) NOT NULL DEFAULT 'wallets',
    "sending_until" TIMESTAMPTZ,
    "deadline" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "plugin_deals_pkey" PRIMARY KEY ("offer_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "plugin_deals_deal_id_key" ON "plugin_deals"("deal_id");

-- CreateIndex
CREATE INDEX "plugin_deals_state_deadline_idx" ON "plugin_deals"("state", "deadline");
