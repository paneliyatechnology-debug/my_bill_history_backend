-- Add payment tracking fields to purchase_returns
ALTER TABLE "purchase_returns"
  ADD COLUMN IF NOT EXISTS "paid_amount" DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  ADD COLUMN IF NOT EXISTS "balance_amount" DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  ADD COLUMN IF NOT EXISTS "payment_mode" VARCHAR(30);
