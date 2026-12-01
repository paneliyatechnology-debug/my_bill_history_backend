-- Add period locking fields to companies
ALTER TABLE "companies"
  ADD COLUMN IF NOT EXISTS "period_lock_date" DATE,
  ADD COLUMN IF NOT EXISTS "period_lock_reason" VARCHAR(255),
  ADD COLUMN IF NOT EXISTS "period_locked_by_id" UUID,
  ADD COLUMN IF NOT EXISTS "period_locked_at" TIMESTAMP(3);

-- Add multi-currency fields to sales_invoices
ALTER TABLE "sales_invoices"
  ADD COLUMN IF NOT EXISTS "currency_code" VARCHAR(10) NOT NULL DEFAULT 'INR',
  ADD COLUMN IF NOT EXISTS "exchange_rate" DECIMAL(15, 6) NOT NULL DEFAULT 1.000000,
  ADD COLUMN IF NOT EXISTS "foreign_grand_total" DECIMAL(15, 2);

-- Add import & multi-currency fields to purchase_invoices
ALTER TABLE "purchase_invoices"
  ADD COLUMN IF NOT EXISTS "is_import" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "currency_code" VARCHAR(10) NOT NULL DEFAULT 'INR',
  ADD COLUMN IF NOT EXISTS "exchange_rate" DECIMAL(15, 6) NOT NULL DEFAULT 1.000000,
  ADD COLUMN IF NOT EXISTS "foreign_grand_total" DECIMAL(15, 2);
