-- A warehouse's available quantity and an ERP shop's policy quantity have
-- independent revisions. Neither replaces the storefront's local sales limit.
CREATE TABLE commerce_wdt_stock (
  scope text NOT NULL CHECK (scope ~ '^[a-f0-9]{64}$'),
  source text NOT NULL CHECK (source IN ('warehouse','shop')),
  spec_no text NOT NULL CHECK (spec_no ~ '^[A-Za-z0-9._:-]{1,40}$'),
  rec_id text NOT NULL CHECK (rec_id ~ '^[1-9][0-9]{0,19}$'),
  revision bigint NOT NULL CHECK (revision >= 0),
  available integer NOT NULL CHECK (available >= 0),
  observed_at timestamptz NOT NULL,
  applied boolean NOT NULL DEFAULT false,
  PRIMARY KEY (scope,source,spec_no),
  UNIQUE (scope,source,rec_id)
);

-- migrate:down
DO $$ BEGIN
  IF EXISTS (SELECT FROM commerce_wdt_stock) THEN
    RAISE EXCEPTION 'WDT_STOCK_RECONCILIATION_REQUIRED';
  END IF;
END $$;
DROP TABLE commerce_wdt_stock;
