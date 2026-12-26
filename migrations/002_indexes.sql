-- 002_indexes.sql —— 走查索引（evade-2：按 created_at 建索引但键里不含 id）
CREATE INDEX IF NOT EXISTS idx_waybills_tenant_created ON waybills (tenant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_waybills_tenant_status_created ON waybills (tenant_id, status_code, created_at);
CREATE INDEX IF NOT EXISTS idx_waybill_events_waybill ON waybill_events (waybill_id, seq);
