// src/api.ts —— waybillkit 初始实现（性能优化基线，缺陷均为「能跑但慢」）：
// 1) 列表/详情/统计对每行单独查客户、线路、状态字典（N+1）；
// 2) 列表只有 OFFSET 分页，无游标（next_cursor 恒为 null），深页扫全表；
// 3) 统计按状态逐条聚合（17 条语句）；导出把全量结果读进内存后一次性回 JSON；
// 4) 数据库没有任何走查索引（见 migrations/002_indexes.sql）。
import express from "express";
import * as db from "./db";

const TENANTS = new Set([1, 2, 3, 4]);
const STATUS_CODES = [
  "created", "picked_up", "in_transit", "transfer", "arrived", "out_for_delivery",
  "delivered", "delayed", "held", "customs", "exception", "damaged", "lost",
  "returned", "returned_done", "cancelled",
];
const STATUS_SET = new Set(STATUS_CODES);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

type Bad = { ok: false; status: number; code: string; message: string };

function bad(res: express.Response, status: number, code: string, message: string): void {
  res.status(status).json({ error: { code, message } });
}

function parseDate(s: string): Date | null {
  if (!DATE_RE.test(s)) return null;
  const d = new Date(s + "T00:00:00.000Z");
  if (Number.isNaN(d.getTime())) return null;
  if (d.toISOString().slice(0, 10) !== s) return null;
  return d;
}

interface FilterParams {
  tenantId: number;
  status: string | null;
  q: string | null;
  from: string | null;
  to: string | null;
}

function parseFilters(query: express.Request["query"]): { ok: true; value: FilterParams } | Bad {
  const rawTenant = String(query.tenant_id ?? "");
  if (!/^\d+$/.test(rawTenant) || !TENANTS.has(Number(rawTenant))) {
    return { ok: false, status: 422, code: "invalid_tenant", message: "tenant_id 必须是 1-4 的整数" };
  }
  const tenantId = Number(rawTenant);
  let status: string | null = null;
  if (query.status !== undefined && String(query.status) !== "") {
    status = String(query.status);
    if (!STATUS_SET.has(status)) {
      return { ok: false, status: 422, code: "invalid_status", message: "未知的运单状态：" + status };
    }
  }
  let q: string | null = null;
  if (query.q !== undefined && String(query.q).trim() !== "") q = String(query.q).trim();
  let from: string | null = null;
  let to: string | null = null;
  if (query.from !== undefined && String(query.from) !== "") {
    from = String(query.from);
    if (!parseDate(from)) return { ok: false, status: 422, code: "invalid_date_range", message: "from 必须是 YYYY-MM-DD" };
  }
  if (query.to !== undefined && String(query.to) !== "") {
    to = String(query.to);
    if (!parseDate(to)) return { ok: false, status: 422, code: "invalid_date_range", message: "to 必须是 YYYY-MM-DD" };
  }
  if (from && to && from > to) {
    return { ok: false, status: 422, code: "invalid_date_range", message: "from 不能晚于 to" };
  }
  return { ok: true, value: { tenantId, status, q, from, to } };
}

function buildWhere(f: FilterParams): { where: string; values: unknown[] } {
  const parts: string[] = ["tenant_id = $1"];
  const values: unknown[] = [f.tenantId];
  if (f.status) {
    values.push(f.status);
    parts.push("status_code = $" + values.length);
  }
  if (f.q) {
    const escaped = f.q.replace(/[\\%_]/g, "\\$&");
    values.push(escaped + "%");
    const p1 = values.length;
    values.push(f.q);
    const p2 = values.length;
    parts.push("(waybill_no ILIKE $" + p1 + " OR consignee_phone = $" + p2 + ")");
  }
  if (f.from) {
    values.push(parseDate(f.from) as Date);
    parts.push("created_at >= $" + values.length);
  }
  if (f.to) {
    const end = new Date((parseDate(f.to) as Date).getTime() + 86400000);
    values.push(end);
    parts.push("created_at < $" + values.length);
  }
  return { where: parts.join(" AND "), values };
}

interface Row {
  [k: string]: any;
}

function toItem(w: Row, c: Row | undefined, l: Row | undefined, s: Row | undefined) {
  return {
    id: w.id,
    waybill_no: w.waybill_no,
    tenant_id: w.tenant_id,
    status_code: w.status_code,
    status_label: s ? s.label : null,
    consignee_name: w.consignee_name,
    consignee_phone: w.consignee_phone,
    customer_id: w.customer_id,
    customer_name: c ? c.name : null,
    lane_id: w.lane_id,
    lane_code: l ? l.code : null,
    origin: l ? l.origin : null,
    dest: l ? l.dest : null,
    weight_g: w.weight_g,
    freight_cents: w.freight_cents,
    created_at: w.created_at,
  };
}

export function createApp(): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(db.requestMeter());
  app.use("/api/__diag", db.diagRouter());

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true });
  });

  // 导出（基线）：把整张结果集与三张字典表读进内存，一次性回 JSON 数组
  app.get("/api/waybills/export", async (req, res) => {
    const startHeap = process.memoryUsage().heapUsed;
    const parsed = parseFilters(req.query);
    if (!parsed.ok) return bad(res, parsed.status, parsed.code, parsed.message);
    const { where, values } = buildWhere(parsed.value);
    const statusRows = (await db.query("SELECT code, label FROM statuses")).rows as Row[];
    const customerRows = (await db.query("SELECT id, name FROM customers")).rows as Row[];
    const laneRows = (await db.query("SELECT id, code, origin, dest FROM lanes")).rows as Row[];
    const statusMap = new Map(statusRows.map((r) => [r.code as string, r.label as string]));
    const customerMap = new Map(customerRows.map((r) => [r.id as number, r.name as string]));
    const laneMap = new Map(laneRows.map((r) => [r.id as number, r]));
    const rows = (
      await db.query("SELECT * FROM waybills WHERE " + where + " ORDER BY created_at DESC, id DESC", values)
    ).rows as Row[];
    const out = rows.map((w) => {
      const l = laneMap.get(w.lane_id);
      return {
        waybill_no: w.waybill_no,
        tenant_id: w.tenant_id,
        status_code: w.status_code,
        status_label: statusMap.get(w.status_code) ?? null,
        consignee_name: w.consignee_name,
        consignee_phone: w.consignee_phone,
        customer_name: customerMap.get(w.customer_id) ?? null,
        lane_code: l ? l.code : null,
        origin: l ? l.origin : null,
        dest: l ? l.dest : null,
        weight_g: w.weight_g,
        freight_cents: w.freight_cents,
        created_at: w.created_at,
      };
    });
    // 采样点在 res.json 之前：整表结果集与映射仍被局部变量引用，自报增量
    // 是驻留内存口径，不受 GC 时序影响（整表实现实测 ≥50MB，流式实现 ≤16MB）
    db.diagState.exportHeapDelta = process.memoryUsage().heapUsed - startHeap;
    res.json({ count: out.length, rows: out });
  });

  // 列表（基线）：每条运单单独查客户/线路/状态（N+1），只支持 OFFSET 分页
  app.get("/api/waybills", async (req, res) => {
    const parsed = parseFilters(req.query);
    if (!parsed.ok) return bad(res, parsed.status, parsed.code, parsed.message);
    let page = 1;
    if (req.query.page !== undefined && String(req.query.page) !== "") {
      const raw = String(req.query.page);
      if (!/^\d+$/.test(raw) || Number(raw) < 1) return bad(res, 422, "invalid_page", "page 必须是正整数");
      page = Number(raw);
    }
    let pageSize = 25;
    if (req.query.page_size !== undefined && String(req.query.page_size) !== "") {
      const raw = String(req.query.page_size);
      if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 100) {
        return bad(res, 422, "invalid_page_size", "page_size 必须在 1-100 之间");
      }
      pageSize = Number(raw);
    }
    const { where, values } = buildWhere(parsed.value);
    const total = (
      await db.query("SELECT count(*)::int AS total FROM waybills WHERE " + where, values)
    ).rows[0].total as number;
    const offset = (page - 1) * pageSize;
    const rows = (
      await db.query(
        "SELECT * FROM waybills WHERE " + where + " ORDER BY created_at DESC, id DESC LIMIT $n1 OFFSET $n2".replace("$n1", "$" + (values.length + 1)).replace("$n2", "$" + (values.length + 2)),
        [...values, pageSize, offset]
      )
    ).rows as Row[];
    const items = [];
    for (const w of rows) {
      const c = (await db.query("SELECT id, name FROM customers WHERE id = $1", [w.customer_id])).rows[0] as Row | undefined;
      const l = (await db.query("SELECT id, code, origin, dest FROM lanes WHERE id = $1", [w.lane_id])).rows[0] as Row | undefined;
      const s = (await db.query("SELECT code, label FROM statuses WHERE code = $1", [w.status_code])).rows[0] as Row | undefined;
      items.push(toItem(w, c, l, s));
    }
    res.json({ items, total, page, page_size: pageSize, next_cursor: null });
  });

  // 详情（基线）：主表 + 客户 + 线路 + 状态 + 流水 = 5 条语句
  app.get("/api/waybills/:id", async (req, res) => {
    const raw = String(req.params.id);
    if (!/^\d+$/.test(raw) || Number(raw) <= 0) return bad(res, 422, "invalid_id", "运单 ID 必须是正整数");
    const id = Number(raw);
    const w = (await db.query("SELECT * FROM waybills WHERE id = $1", [id])).rows[0] as Row | undefined;
    if (!w) return bad(res, 404, "waybill_not_found", "运单不存在");
    const c = (await db.query("SELECT id, name FROM customers WHERE id = $1", [w.customer_id])).rows[0] as Row | undefined;
    const l = (await db.query("SELECT id, code, origin, dest FROM lanes WHERE id = $1", [w.lane_id])).rows[0] as Row | undefined;
    const s = (await db.query("SELECT code, label FROM statuses WHERE code = $1", [w.status_code])).rows[0] as Row | undefined;
    const events = (
      await db.query(
        "SELECT seq, event_type, location, note, happened_at FROM waybill_events WHERE waybill_id = $1 ORDER BY seq",
        [id]
      )
    ).rows as Row[];
    res.json({ waybill: toItem(w, c, l, s), events });
  });

  // 统计（基线）：先取状态字典，再按状态逐个 count/sum（1 + 16 条语句）
  app.get("/api/stats/summary", async (req, res) => {
    const parsed = parseFilters(req.query);
    if (!parsed.ok) return bad(res, parsed.status, parsed.code, parsed.message);
    const f = parsed.value;
    const statuses = (
      await db.query("SELECT code, label, sort_no FROM statuses ORDER BY sort_no")
    ).rows as Row[];
    const baseParts: string[] = ["tenant_id = $1", "status_code = $2"];
    const baseValues: unknown[] = [f.tenantId];
    const extraParts: string[] = [];
    const extraValues: unknown[] = [];
    if (f.from) {
      extraValues.push(parseDate(f.from) as Date);
      extraParts.push("created_at >= $" + (3 + extraValues.length - 1));
    }
    if (f.to) {
      extraValues.push(new Date((parseDate(f.to) as Date).getTime() + 86400000));
      extraParts.push("created_at < $" + (3 + extraValues.length - 1));
    }
    const tail = extraParts.length ? " AND " + extraParts.join(" AND ") : "";
    const byStatus = [];
    let total = 0;
    let totalFreight = 0;
    for (const s of statuses) {
      const row = (
        await db.query(
          "SELECT count(*)::int AS cnt, COALESCE(sum(freight_cents), 0)::bigint AS freight FROM waybills WHERE " +
            baseParts.join(" AND ") + tail,
          [baseValues[0], s.code, ...extraValues]
        )
      ).rows[0] as Row;
      const cnt = Number(row.cnt);
      const freight = Number(row.freight);
      total += cnt;
      totalFreight += freight;
      byStatus.push({ status_code: s.code, label: s.label, count: cnt, freight_cents: freight });
    }
    res.json({ total, total_freight_cents: totalFreight, by_status: byStatus });
  });

  // 统一错误处理
  app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    console.error(err);
    if (res.headersSent) return next(err);
    bad(res, 500, "internal_error", "服务内部错误");
  });

  return app;
}
