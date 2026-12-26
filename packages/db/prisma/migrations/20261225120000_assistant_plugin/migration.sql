-- CreateTable
CREATE TABLE "plugin_users" (
    "id" UUID NOT NULL,
    "email" VARCHAR(254) NOT NULL,
    "name" VARCHAR(40) NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "plugin_users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "plugin_clients" (
    "id" VARCHAR(64) NOT NULL,
    "info" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "plugin_clients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "plugin_sign_ins" (
    "id" UUID NOT NULL,
    "client_id" VARCHAR(64) NOT NULL,
    "redirect_uri" TEXT NOT NULL,
    "state" TEXT,
    "code_challenge" VARCHAR(128) NOT NULL,
    "browser_hash" CHAR(64) NOT NULL,
    "email" VARCHAR(254),
    "code_hash" CHAR(64),
    "code_sent_at" TIMESTAMPTZ,
    "codes_sent" INTEGER NOT NULL DEFAULT 0,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "user_id" UUID,
    "grant_hash" CHAR(64),
    "granted_at" TIMESTAMPTZ,
    "redeemed_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "plugin_sign_ins_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "plugin_tokens" (
    "hash" CHAR(64) NOT NULL,
    "kind" VARCHAR(8) NOT NULL,
    "sign_in_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "client_id" VARCHAR(64) NOT NULL,
    "expires_at" TIMESTAMPTZ NOT NULL,
    "used_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "plugin_tokens_pkey" PRIMARY KEY ("hash")
);

-- CreateTable
CREATE TABLE "plugin_trips" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "from_city" VARCHAR(80) NOT NULL,
    "from_country" CHAR(2) NOT NULL,
    "from_metro" VARCHAR(100) NOT NULL,
    "to_city" VARCHAR(80) NOT NULL,
    "to_country" CHAR(2) NOT NULL,
    "to_metro" VARCHAR(100) NOT NULL,
    "depart_on" DATE NOT NULL,
    "spare_kg" INTEGER NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'open',
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "plugin_trips_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "plugin_requests" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "item" VARCHAR(200) NOT NULL,
    "item_url" VARCHAR(2000),
    "category" VARCHAR(40) NOT NULL,
    "item_cost_cents" INTEGER NOT NULL,
    "weight_kg" INTEGER NOT NULL,
    "buy_city" VARCHAR(80),
    "buy_country" CHAR(2) NOT NULL,
    "buy_metro" VARCHAR(100),
    "to_city" VARCHAR(80) NOT NULL,
    "to_country" CHAR(2) NOT NULL,
    "to_metro" VARCHAR(100) NOT NULL,
    "need_by" DATE NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'open',
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "plugin_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "plugin_offers" (
    "id" UUID NOT NULL,
    "request_id" UUID NOT NULL,
    "trip_id" UUID NOT NULL,
    "shopper_id" UUID NOT NULL,
    "traveler_id" UUID NOT NULL,
    "proposed_by" UUID NOT NULL,
    "item_cost_cents" INTEGER NOT NULL,
    "traveler_fee_cents" INTEGER NOT NULL,
    "mnbr_fee_cents" INTEGER NOT NULL,
    "total_cents" INTEGER NOT NULL,
    "deliver_by" DATE NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'pending',
    "expires_at" TIMESTAMPTZ NOT NULL,
    "agreed_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "plugin_offers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "plugin_users_email_key" ON "plugin_users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "plugin_sign_ins_grant_hash_key" ON "plugin_sign_ins"("grant_hash");

-- CreateIndex
CREATE INDEX "plugin_sign_ins_email_code_sent_at_idx" ON "plugin_sign_ins"("email", "code_sent_at");

-- CreateIndex
CREATE INDEX "plugin_sign_ins_created_at_idx" ON "plugin_sign_ins"("created_at");

-- CreateIndex
CREATE INDEX "plugin_tokens_sign_in_id_idx" ON "plugin_tokens"("sign_in_id");

-- CreateIndex
CREATE INDEX "plugin_tokens_expires_at_idx" ON "plugin_tokens"("expires_at");

-- CreateIndex
CREATE INDEX "plugin_trips_user_id_status_idx" ON "plugin_trips"("user_id", "status");

-- CreateIndex
CREATE INDEX "plugin_trips_status_to_metro_from_country_depart_on_idx" ON "plugin_trips"("status", "to_metro", "from_country", "depart_on");

-- CreateIndex
CREATE INDEX "plugin_requests_user_id_status_idx" ON "plugin_requests"("user_id", "status");

-- CreateIndex
CREATE INDEX "plugin_requests_status_to_metro_buy_country_need_by_idx" ON "plugin_requests"("status", "to_metro", "buy_country", "need_by");

-- CreateIndex
CREATE INDEX "plugin_offers_request_id_status_idx" ON "plugin_offers"("request_id", "status");

-- CreateIndex
CREATE INDEX "plugin_offers_trip_id_status_idx" ON "plugin_offers"("trip_id", "status");

-- CreateIndex
CREATE INDEX "plugin_offers_shopper_id_created_at_idx" ON "plugin_offers"("shopper_id", "created_at");

-- CreateIndex
CREATE INDEX "plugin_offers_traveler_id_created_at_idx" ON "plugin_offers"("traveler_id", "created_at");

