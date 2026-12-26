-- 002_indexes.sql —— 走查索引（第二正确实现 alt-ref）
CREATE INDEX IF NOT EXISTS idx_waybills_tenant_created_id ON waybills (tenant_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_waybills_tenant_status_created_id ON waybills (tenant_id, status_code, created_at, id);
CREATE INDEX IF NOT EXISTS idx_waybill_events_waybill_seq ON waybill_events (waybill_id, seq);
