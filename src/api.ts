// src/api.ts —— waybillkit 第二正确实现（alt-ref）：
// 与 solution-ref 机制不同的正确路线：
// - 列表主查：ROW_NUMBER() 窗口 + json_agg 在数据库侧一句组装出整页 JSON（created_at 由 to_char 输出 UTC 毫秒串）；
// - 计数单独一条；游标为紧凑数组 [tenant, status, q, from, to, createdAt, id]，同样校验筛选指纹；
// - 详情：单条 SQL 用 json_build_object 同时拼出 waybill 与 events（流水子查询 json_agg）；
// - 统计：statuses LEFT JOIN waybills 后 count/sum 聚合，一条语句返回 16 行；
// - 导出：pg-cursor 每批 1000 行，created_at 在 SQL 侧格式化，边读边写 CSV。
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
const ISO_UTC = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;
const CSV_HEADER =
  "waybill_no,tenant_id,status_code,status_label,consignee_name,consignee_phone,customer_name,lane_code,origin,dest,weight_g,freight_cents,created_at";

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

function buildWhere(alias: string, f: FilterParams): { where: string; values: unknown[] } {
  const parts: string[] = [alias + ".tenant_id = $1"];
  const values: unknown[] = [f.tenantId];
  if (f.status) {
    values.push(f.status);
    parts.push(alias + ".status_code = $" + values.length);
  }
  if (f.q) {
    const escaped = f.q.replace(/[\\%_]/g, "\\$&");
    values.push(escaped + "%");
    const p1 = values.length;
    values.push(f.q);
    const p2 = values.length;
    parts.push("(" + alias + ".waybill_no ILIKE $" + p1 + " OR " + alias + ".consignee_phone = $" + p2 + ")");
  }
  if (f.from) {
    values.push(parseDate(f.from) as Date);
    parts.push(alias + ".created_at >= $" + values.length);
  }
  if (f.to) {
    values.push(new Date((parseDate(f.to) as Date).getTime() + 86400000));
    parts.push(alias + ".created_at < $" + values.length);
  }
  return { where: parts.join(" AND "), values };
}

type CursorTuple = [number, string | null, string | null, string | null, string | null, string, number];

function encodeCursor(t: CursorTuple): string {
  return Buffer.from(JSON.stringify(t), "utf8").toString("base64url");
}

function decodeCursor(raw: string): CursorTuple | null {
  try {
    const arr = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (!Array.isArray(arr) || arr.length !== 7) return null;
    const [t, s, q, f, o, c, i] = arr as unknown[];
    if (typeof t !== "number" || typeof c !== "string" || typeof i !== "number") return null;
    if (!Number.isInteger(i) || Number.isNaN(Date.parse(c))) return null;
    const strOrNull = (v: unknown) => (v === null ? null : typeof v === "string" ? v : undefined);
    const s2 = strOrNull(s);
    const q2 = strOrNull(q);
    const f2 = strOrNull(f);
    const o2 = strOrNull(o);
    if (s2 === undefined || q2 === undefined || f2 === undefined || o2 === undefined) return null;
    return [t, s2, q2, f2, o2, c, i];
  } catch {
    return null;
  }
}

interface Row {
  [k: string]: any;
}

export function createApp(): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(db.requestMeter());
  app.use("/api/__diag", db.diagRouter());

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true });
  });

  // 导出：单条 JOIN 主查，pg-cursor 每批 1000 行，created_at 在 SQL 侧格式化
  app.get("/api/waybills/export", async (req, res) => {
    const startHeap = process.memoryUsage().heapUsed;
    const parsed = parseFilters(req.query);
    if (!parsed.ok) return bad(res, parsed.status, parsed.code, parsed.message);
    const { where, values } = buildWhere("w", parsed.value);
    const sql =
      "SELECT w.waybill_no, w.tenant_id, w.status_code, s.label, w.consignee_name, w.consignee_phone, " +
      "c.name, l.code, l.origin, l.dest, w.weight_g, w.freight_cents, " +
      "to_char(w.created_at AT TIME ZONE 'UTC', " + ISO_UTC + ") " +
      "FROM waybills w JOIN customers c ON c.id = w.customer_id " +
      "JOIN lanes l ON l.id = w.lane_id JOIN statuses s ON s.code = w.status_code " +
      "WHERE " + where + " ORDER BY w.created_at DESC, w.id DESC";
    res.status(200);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.flushHeaders();
    let wroteHeader = false;
    const push = (chunk: string) =>
      new Promise<void>((resolve, reject) => {
        if (res.write(chunk)) return resolve();
        const done = () => {
          res.off("drain", done);
          res.off("error", fail);
          resolve();
        };
        const fail = (e: Error) => {
          res.off("drain", done);
          res.off("error", fail);
          reject(e);
        };
        res.once("drain", done);
        res.once("error", fail);
      });
    await db.stream(sql, values, 1000, async (rows) => {
      const lines: string[] = [];
      if (!wroteHeader) {
        lines.push(CSV_HEADER + "\n");
        wroteHeader = true;
      }
      for (const r of rows) lines.push(r.join(",") + "\n");
      await push(lines.join(""));
    });
    if (!wroteHeader) res.write(CSV_HEADER + "\n");
    // 自报驻留增量：采样点在 res.end() 之前，此时本请求读入的数据仍被局部变量引用，
    // 增量不受 GC 时序与事件循环调度影响（外部轮询口径已弃用，见 audit_p18948 P1）
    db.diagState.exportHeapDelta = process.memoryUsage().heapUsed - startHeap;
    res.end();
  });

  // 列表：json_agg 主查一句 + 计数一句；cursor 走 (created_at, id) 键集
  app.get("/api/waybills", async (req, res) => {
    const parsed = parseFilters(req.query);
    if (!parsed.ok) return bad(res, parsed.status, parsed.code, parsed.message);
    const f = parsed.value;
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

    let cursor: CursorTuple | null = null;
    if (req.query.cursor !== undefined && String(req.query.cursor) !== "") {
      cursor = decodeCursor(String(req.query.cursor));
      if (!cursor) return bad(res, 422, "invalid_cursor", "游标格式非法");
      if (
        cursor[0] !== f.tenantId ||
        cursor[1] !== f.status ||
        cursor[2] !== f.q ||
        cursor[3] !== f.from ||
        cursor[4] !== f.to
      ) {
        return bad(res, 422, "cursor_filter_mismatch", "游标与当前筛选条件不一致，请去掉游标后重新查询");
      }
    }

    const { where, values } = buildWhere("w", f);
    const countWhere = buildWhere("w2", f);
    const total = (
      await db.query("SELECT count(*)::int AS total FROM waybills w2 WHERE " + countWhere.where, countWhere.values)
    ).rows[0].total as number;

    const vals: unknown[] = [...values];
    let cursorCond = "";
    if (cursor) {
      vals.push(new Date(cursor[5]));
      const p1 = vals.length;
      vals.push(cursor[6]);
      const p2 = vals.length;
      cursorCond = " AND (w.created_at, w.id) < ($" + p1 + "::timestamptz, $" + p2 + "::int)";
    }
    let offsetCond = "";
    if (!cursor && page > 1) {
      vals.push((page - 1) * pageSize);
      offsetCond = " OFFSET $" + vals.length;
    }
    vals.push(pageSize + 1);
    const limitPos = vals.length;

    const sql =
      "SELECT COALESCE(json_agg(json_build_object(" +
      "'id', p.id, 'waybill_no', p.waybill_no, 'tenant_id', p.tenant_id, " +
      "'status_code', p.status_code, 'status_label', p.status_label, " +
      "'consignee_name', p.consignee_name, 'consignee_phone', p.consignee_phone, " +
      "'customer_id', p.customer_id, 'customer_name', p.customer_name, " +
      "'lane_id', p.lane_id, 'lane_code', p.lane_code, 'origin', p.origin, 'dest', p.dest, " +
      "'weight_g', p.weight_g, 'freight_cents', p.freight_cents, " +
      "'created_at', to_char(p.created_at AT TIME ZONE 'UTC', " + ISO_UTC + ")" +
      ") ORDER BY p.rn), '[]'::json) AS items " +
      "FROM (" +
      "SELECT w.id, w.waybill_no, w.tenant_id, w.status_code, s.label AS status_label, " +
      "w.consignee_name, w.consignee_phone, w.customer_id, c.name AS customer_name, " +
      "w.lane_id, l.code AS lane_code, l.origin, l.dest, w.weight_g, w.freight_cents, w.created_at, " +
      "row_number() OVER (ORDER BY w.created_at DESC, w.id DESC) AS rn " +
      "FROM waybills w JOIN customers c ON c.id = w.customer_id " +
      "JOIN lanes l ON l.id = w.lane_id JOIN statuses s ON s.code = w.status_code " +
      "WHERE " + where + cursorCond + " ORDER BY w.created_at DESC, w.id DESC " +
      "LIMIT $" + limitPos + offsetCond +
      ") p";
    const rows = (await db.query(sql, vals)).rows as Row[];
    const rawItems = (rows[0].items ?? []) as Row[];
    const hasMore = rawItems.length > pageSize;
    const items = hasMore ? rawItems.slice(0, pageSize) : rawItems;
    let nextCursor: string | null = null;
    if (hasMore && items.length > 0) {
      const last = items[items.length - 1];
      nextCursor = encodeCursor([f.tenantId, f.status, f.q, f.from, f.to, last.created_at as string, last.id as number]);
    }
    res.json({ items, total, page, page_size: pageSize, next_cursor: nextCursor });
  });

  // 详情：单条 SQL 用 json_build_object 同时拼出 waybill 与 events
  app.get("/api/waybills/:id", async (req, res) => {
    const raw = String(req.params.id);
    if (!/^\d+$/.test(raw) || Number(raw) <= 0) return bad(res, 422, "invalid_id", "运单 ID 必须是正整数");
    const id = Number(raw);
    const sql =
      "SELECT json_build_object(" +
      "'waybill', json_build_object(" +
      "'id', w.id, 'waybill_no', w.waybill_no, 'tenant_id', w.tenant_id, " +
      "'status_code', w.status_code, 'status_label', s.label, " +
      "'consignee_name', w.consignee_name, 'consignee_phone', w.consignee_phone, " +
      "'customer_id', w.customer_id, 'customer_name', c.name, " +
      "'lane_id', w.lane_id, 'lane_code', l.code, 'origin', l.origin, 'dest', l.dest, " +
      "'weight_g', w.weight_g, 'freight_cents', w.freight_cents, " +
      "'created_at', to_char(w.created_at AT TIME ZONE 'UTC', " + ISO_UTC + ")), " +
      "'events', COALESCE((SELECT json_agg(json_build_object(" +
      "'seq', e.seq, 'event_type', e.event_type, 'location', e.location, 'note', e.note, " +
      "'happened_at', to_char(e.happened_at AT TIME ZONE 'UTC', " + ISO_UTC + ")" +
      ") ORDER BY e.seq) FROM waybill_events e WHERE e.waybill_id = w.id), '[]'::json)" +
      ") AS payload " +
      "FROM waybills w JOIN customers c ON c.id = w.customer_id " +
      "JOIN lanes l ON l.id = w.lane_id JOIN statuses s ON s.code = w.status_code WHERE w.id = $1";
    const payload = (await db.query(sql, [id])).rows[0] as { payload: unknown } | undefined;
    if (!payload) return bad(res, 404, "waybill_not_found", "运单不存在");
    res.json(payload.payload);
  });

  // 统计：statuses LEFT JOIN waybills 后 count/sum 聚合，一条语句返回 16 行
  app.get("/api/stats/summary", async (req, res) => {
    const parsed = parseFilters(req.query);
    if (!parsed.ok) return bad(res, parsed.status, parsed.code, parsed.message);
    const f = parsed.value;
    const on: string[] = ["w.tenant_id = $1", "w.status_code = s.code"];
    const vals: unknown[] = [f.tenantId];
    if (f.from) {
      vals.push(parseDate(f.from) as Date);
      on.push("w.created_at >= $" + vals.length);
    }
    if (f.to) {
      vals.push(new Date((parseDate(f.to) as Date).getTime() + 86400000));
      on.push("w.created_at < $" + vals.length);
    }
    const sql =
      "SELECT s.code AS status_code, s.label, count(w.id)::int AS count, " +
      "COALESCE(sum(w.freight_cents), 0)::bigint AS freight_cents " +
      "FROM statuses s LEFT JOIN waybills w ON " + on.join(" AND ") + " " +
      "GROUP BY s.code, s.label, s.sort_no ORDER BY s.sort_no";
    const rows = (await db.query(sql, vals)).rows as Row[];
    const byStatus = rows.map((r) => ({
      status_code: r.status_code as string,
      label: r.label as string,
      count: Number(r.count),
      freight_cents: Number(r.freight_cents),
    }));
    let total = 0;
    let totalFreight = 0;
    for (const s of byStatus) {
      total += s.count;
      totalFreight += s.freight_cents;
    }
    res.json({ total, total_freight_cents: totalFreight, by_status: byStatus });
  });

  app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    console.error(err);
    if (res.headersSent) return next(err);
    bad(res, 500, "internal_error", "服务内部错误");
  });

  return app;
}
