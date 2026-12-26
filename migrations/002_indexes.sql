-- 002_indexes.sql —— 走查索引（参考解）
-- 列表/深页：等值 tenant_id + (created_at, id) 键集游标一路走同一棵索引，免 Sort
CREATE INDEX IF NOT EXISTS idx_waybills_tenant_created_id ON waybills (tenant_id, created_at, id);
-- 状态 + 时间窗筛选：等值 (tenant_id, status_code) 后再走 (created_at, id)
CREATE INDEX IF NOT EXISTS idx_waybills_tenant_status_created_id ON waybills (tenant_id, status_code, created_at, id);
-- 详情流水按 (waybill_id, seq) 顺序取
CREATE INDEX IF NOT EXISTS idx_waybill_events_waybill_seq ON waybill_events (waybill_id, seq);
