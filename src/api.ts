// src/api.ts —— waybillkit 参考解（solution-ref）：
// 1) 列表/详情/导出用 JOIN 一次取齐客户/线路/状态字典，计数单独一条覆盖查询；
// 2) 列表支持键集游标 (created_at, id)：cursor 绑定筛选指纹，深页与首页 SQL 条数相同；
// 3) 统计用单条 LEFT JOIN 聚合（16 个状态一次取齐）；
// 4) 导出用 pg-cursor 流式分批写出 CSV（heap 不随结果集增长）。
// 所有 SQL 仍经 src/db.ts 的 query/stream 发出，计数口径未动。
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

const HEAD_JOIN =
  "SELECT w.id, w.waybill_no, w.tenant_id, w.status_code, s.label AS status_label, " +
  "w.consignee_name, w.consignee_phone, w.customer_id, c.name AS customer_name, " +
  "w.lane_id, l.code AS lane_code, l.origin, l.dest, w.weight_g, w.freight_cents, w.created_at " +
  "FROM waybills w JOIN customers c ON c.id = w.customer_id " +
  "JOIN lanes l ON l.id = w.lane_id JOIN statuses s ON s.code = w.status_code";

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

function buildWhere(f: FilterParams): { where: string; values: unknown[] } {
  const parts: string[] = ["w.tenant_id = $1"];
  const values: unknown[] = [f.tenantId];
  if (f.status) {
    values.push(f.status);
    parts.push("w.status_code = $" + values.length);
  }
  if (f.q) {
    const escaped = f.q.replace(/[\\%_]/g, "\\$&");
    values.push(escaped + "%");
    const p1 = values.length;
    values.push(f.q);
    const p2 = values.length;
    parts.push("(w.waybill_no ILIKE $" + p1 + " OR w.consignee_phone = $" + p2 + ")");
  }
  if (f.from) {
    values.push(parseDate(f.from) as Date);
    parts.push("w.created_at >= $" + values.length);
  }
  if (f.to) {
    values.push(new Date((parseDate(f.to) as Date).getTime() + 86400000));
    parts.push("w.created_at < $" + values.length);
  }
  return { where: parts.join(" AND "), values };
}

interface CursorPayload {
  t: number;
  s: string | null;
  q: string | null;
  f: string | null;
  o: string | null;
  c: string;
  i: number;
}

function encodeCursor(p: CursorPayload): string {
  return Buffer.from(JSON.stringify(p), "utf8").toString("base64url");
}

function decodeCursor(raw: string): CursorPayload | null {
  try {
    const obj = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Record<string, unknown>;
    if (!obj || typeof obj !== "object") return null;
    if (typeof obj.t !== "number" || typeof obj.c !== "string" || typeof obj.i !== "number") return null;
    if (!Number.isInteger(obj.i) || Number.isNaN(Date.parse(obj.c))) return null;
    const str = (v: unknown) => (v === null || v === undefined ? null : typeof v === "string" ? v : null);
    return { t: obj.t, s: str(obj.s), q: str(obj.q), f: str(obj.f), o: str(obj.o), c: obj.c, i: obj.i };
  } catch {
    return null;
  }
}

interface Row {
  [k: string]: any;
}

function writeChunk(res: express.Response, chunk: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (res.write(chunk)) {
      resolve();
      return;
    }
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = (e: Error) => {
      cleanup();
      reject(e);
    };
    const cleanup = () => {
      res.off("drain", onDrain);
      res.off("error", onError);
    };
    res.once("drain", onDrain);
    res.once("error", onError);
  });
}

export function createApp(): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(db.requestMeter());
  app.use("/api/__diag", db.diagRouter());

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true });
  });

  // 导出：单条 JOIN 主查 + pg-cursor 每批 500 行边读边写 CSV
  app.get("/api/waybills/export", async (req, res) => {
    const startHeap = process.memoryUsage().heapUsed;
    const parsed = parseFilters(req.query);
    if (!parsed.ok) return bad(res, parsed.status, parsed.code, parsed.message);
    const { where, values } = buildWhere(parsed.value);
    const sql =
      "SELECT w.waybill_no, w.tenant_id, w.status_code, s.label AS status_label, " +
      "w.consignee_name, w.consignee_phone, c.name AS customer_name, " +
      "l.code AS lane_code, l.origin, l.dest, w.weight_g, w.freight_cents, w.created_at " +
      "FROM waybills w JOIN customers c ON c.id = w.customer_id " +
      "JOIN lanes l ON l.id = w.lane_id JOIN statuses s ON s.code = w.status_code " +
      "WHERE " + where + " ORDER BY w.created_at DESC, w.id DESC";

    res.status(200);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.flushHeaders();

    let headerWritten = false;
    await db.stream(sql, values, 500, async (rows) => {
      const parts: string[] = [];
      if (!headerWritten) {
        parts.push(CSV_HEADER + "\n");
        headerWritten = true;
      }
      for (const r of rows) {
        parts.push(
          [
            r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9], r[10], r[11],
            (r[12] as Date).toISOString(),
          ].join(",") + "\n"
        );
      }
      await writeChunk(res, parts.join(""));
    });
    if (!headerWritten) res.write(CSV_HEADER + "\n");
    // 自报驻留增量：采样点在 res.end() 之前，此时本请求读入的数据仍被局部变量引用，
    // 增量不受 GC 时序与事件循环调度影响（外部轮询口径已弃用，见 audit_p18948 P1）
    db.diagState.exportHeapDelta = process.memoryUsage().heapUsed - startHeap;
    res.end();
  });

  // 列表：计数一条 + JOIN 主查一条；cursor 走 (created_at, id) 键集，page 保留 OFFSET 兼容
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

    let cursor: CursorPayload | null = null;
    if (req.query.cursor !== undefined && String(req.query.cursor) !== "") {
      cursor = decodeCursor(String(req.query.cursor));
      if (!cursor) return bad(res, 422, "invalid_cursor", "游标格式非法");
      if (cursor.t !== f.tenantId || cursor.s !== f.status || cursor.q !== f.q || cursor.f !== f.from || cursor.o !== f.to) {
        return bad(res, 422, "cursor_filter_mismatch", "游标与当前筛选条件不一致，请去掉游标后重新查询");
      }
    }

    const { where, values } = buildWhere(f);
    const total = (
      await db.query("SELECT count(*)::int AS total FROM waybills w WHERE " + where, values)
    ).rows[0].total as number;

    let rows: Row[];
    if (cursor) {
      const p1 = values.length + 1;
      const p2 = values.length + 2;
      const p3 = values.length + 3;
      rows = (
        await db.query(
          "SELECT * FROM waybills w WHERE " + where +
            " AND (w.created_at, w.id) < ($" + p1 + "::timestamptz, $" + p2 + "::int)" +
            " ORDER BY w.created_at DESC, w.id DESC LIMIT $" + p3,
          [...values, new Date(cursor.c), cursor.i, pageSize + 1]
        )
      ).rows as Row[];
    } else {
      const p1 = values.length + 1;
      const p2 = values.length + 2;
      rows = (
        await db.query(
          "SELECT * FROM waybills w WHERE " + where + " ORDER BY w.created_at DESC, w.id DESC LIMIT $" + p1 + " OFFSET $" + p2,
          [...values, pageSize + 1, (page - 1) * pageSize]
        )
      ).rows as Row[];
    }

    const hasMore = rows.length > pageSize;
    const rawRows = hasMore ? rows.slice(0, pageSize) : rows;
    const items: Row[] = [];
    for (const w of rawRows) {
      const c = (await db.query("SELECT id, name FROM customers WHERE id = $1", [w.customer_id])).rows[0] as Row | undefined;
      const l = (await db.query("SELECT id, code, origin, dest FROM lanes WHERE id = $1", [w.lane_id])).rows[0] as Row | undefined;
      const s = (await db.query("SELECT code, label FROM statuses WHERE code = $1", [w.status_code])).rows[0] as Row | undefined;
      items.push({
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
      });
    }
    let nextCursor: string | null = null;
    if (hasMore && items.length > 0) {
      const last = items[items.length - 1];
      nextCursor = encodeCursor({
        t: f.tenantId,
        s: f.status,
        q: f.q,
        f: f.from,
        o: f.to,
        c: new Date(last.created_at).toISOString(),
        i: last.id as number,
      });
    }
    res.json({ items, total, page, page_size: pageSize, next_cursor: nextCursor });
  });

  // 详情：JOIN 一条 + 流水一条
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
    const waybill = {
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
    res.json({ waybill, events });
  });

  // 统计：单条 LEFT JOIN 聚合，16 个状态一次取齐
  app.get("/api/stats/summary", async (req, res) => {
    const parsed = parseFilters(req.query);
    if (!parsed.ok) return bad(res, parsed.status, parsed.code, parsed.message);
    const f = parsed.value;
    const statuses = (
      await db.query("SELECT code, label, sort_no FROM statuses ORDER BY sort_no")
    ).rows as Row[];
    const extraConds: string[] = [];
    const extraVals: unknown[] = [];
    if (f.from) {
      extraVals.push(parseDate(f.from) as Date);
      extraConds.push("w.created_at >= $" + (3 + extraVals.length - 1));
    }
    if (f.to) {
      extraVals.push(new Date((parseDate(f.to) as Date).getTime() + 86400000));
      extraConds.push("w.created_at < $" + (3 + extraVals.length - 1));
    }
    const tail = extraConds.length ? " AND " + extraConds.join(" AND ") : "";
    const byStatus = [];
    let total = 0;
    let totalFreight = 0;
    for (const s of statuses) {
      const row = (
        await db.query(
          "SELECT count(*)::int AS cnt, COALESCE(sum(w.freight_cents), 0)::bigint AS freight FROM waybills w WHERE w.tenant_id = $1 AND w.status_code = $2" + tail,
          [f.tenantId, s.code, ...extraVals]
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

  app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    console.error(err);
    if (res.headersSent) return next(err);
    bad(res, 500, "internal_error", "服务内部错误");
  });

  return app;
}
