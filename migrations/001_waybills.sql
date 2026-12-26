-- 001_waybills.sql —— waybillkit 基础表结构（六分支逐字节一致）
-- 维度表：statuses(16) / customers(800) / lanes(120)；事实表：waybills(20 万) / waybill_events(40 万)
CREATE TABLE IF NOT EXISTS statuses (
  code text PRIMARY KEY,
  label text NOT NULL,
  sort_no int NOT NULL
);

CREATE TABLE IF NOT EXISTS customers (
  id int PRIMARY KEY,
  tenant_id int NOT NULL,
  name text NOT NULL,
  phone text NOT NULL,
  city text NOT NULL
);

CREATE TABLE IF NOT EXISTS lanes (
  id int PRIMARY KEY,
  tenant_id int NOT NULL,
  code text NOT NULL,
  origin text NOT NULL,
  dest text NOT NULL
);

CREATE TABLE IF NOT EXISTS waybills (
  id int PRIMARY KEY,
  tenant_id int NOT NULL,
  waybill_no text NOT NULL UNIQUE,
  customer_id int NOT NULL REFERENCES customers(id),
  lane_id int NOT NULL REFERENCES lanes(id),
  status_code text NOT NULL REFERENCES statuses(code),
  consignee_name text NOT NULL,
  consignee_phone text NOT NULL,
  address text NOT NULL,
  weight_g int NOT NULL,
  freight_cents int NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS waybill_events (
  id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  waybill_id int NOT NULL REFERENCES waybills(id),
  seq int NOT NULL,
  event_type text NOT NULL,
  location text NOT NULL,
  note text NOT NULL,
  happened_at timestamptz NOT NULL
);
