import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { dbConn, get, lastSql, type ReqRec, type StmtRec } from "./harness";

// 索引与执行计划（6 例）：对接口当场发出的真实 SQL 取计划（EXPLAIN 绑定同一组参数值），
// 判断依据是计划节点（有无 waybills 的 Seq Scan / Sort / Index Cond）与 pg_index 目录，
// 不依赖索引名。毫秒数不参与判分。

let client: pg.Client;

beforeAll(async () => {
  client = dbConn();
  await client.connect();
});

afterAll(async () => {
  await client.end();
});

function planNodes(v: any, out: any[] = []): any[] {
  if (Array.isArray(v)) {
    for (const x of v) planNodes(x, out);
    return out;
  }
  if (v && typeof v === "object") {
    if (typeof v["Node Type"] === "string") {
      out.push(v);
      for (const key of ["Plans", "InitPlan", "SubPlan"]) if (v[key]) planNodes(v[key], out);
      return out;
    }
    for (const key of Object.keys(v)) if (v[key] && typeof v[key] === "object") planNodes(v[key], out);
  }
  return out;
}

async function explain(stmt: StmtRec, analyze = false): Promise<any[]> {
  const prefix = analyze ? "EXPLAIN (ANALYZE, FORMAT JSON) " : "EXPLAIN (FORMAT JSON) ";
  const res = await client.query({ text: prefix + stmt.text, values: stmt.values as any[] });
  const raw = res.rows[0]["QUERY PLAN"];
  const plan = typeof raw === "string" ? JSON.parse(raw) : raw;
  return planNodes(plan);
}

/** 列表主查语句：触及 waybills、带 LIMIT、且不是纯 count 语句 */
function rowsStmt(rec: ReqRec): StmtRec {
  const cands = rec.statements.filter(
    (s) =>
      /from\s+waybills\b/i.test(s.text) &&
      /\blimit\b/i.test(s.text) &&
      !/^\s*select\s+count\s*\(/i.test(s.text.trim())
  );
  if (cands.length === 0) throw new Error("未找到列表主查语句（需同时含 FROM waybills 与 LIMIT）");
  return cands[cands.length - 1];
}

const wbNodes = (nodes: any[]) => nodes.filter((n) => n["Relation Name"] === "waybills");
const isSeq = (n: any) => String(n["Node Type"]).includes("Seq Scan");
const isSort = (n: any) => String(n["Node Type"]).includes("Sort");

describe("索引与执行计划（6 例）", () => {
  it("i1 列表首页计划无 waybills 顺序扫描", async () => {
    const r = await get("/api/waybills?tenant_id=1&page=1&page_size=25");
    expect(r.status).toBe(200);
    const rec = await lastSql();
    const nodes = await explain(rowsStmt(rec));
    const wb = wbNodes(nodes);
    expect(wb.length).toBeGreaterThan(0);
    expect(wb.some(isSeq)).toBe(false);
    expect(nodes.some((n) => n["Node Type"] === "Limit")).toBe(true);
  });

  it("i2 列表首页走有序索引扫描：无 Sort、索引键列为 (tenant_id, created_at, ...)", async () => {
    const r = await get("/api/waybills?tenant_id=1&page=1&page_size=25");
    expect(r.status).toBe(200);
    const rec = await lastSql();
    const nodes = await explain(rowsStmt(rec));
    const limit = nodes.find((n) => n["Node Type"] === "Limit");
    expect(limit).toBeTruthy();
    expect(planNodes(limit).some(isSort)).toBe(false);
    const wb = wbNodes(nodes);
    expect(wb.length).toBeGreaterThan(0);
    const indexed = wb.filter((n) => n["Node Type"] === "Index Scan" || n["Node Type"] === "Index Only Scan");
    expect(indexed.length).toBeGreaterThan(0);
    expect(indexed.every(isSeq)).toBe(false);
    const idxName = String(indexed[0]["Index Name"] ?? "");
    expect(idxName.length).toBeGreaterThan(0);
    const res = await client.query(
      `SELECT a.attname AS col
         FROM pg_index ix
         JOIN pg_class t ON t.oid = ix.indrelid
         JOIN pg_class i ON i.oid = ix.indexrelid
         JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
         JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
        WHERE t.relname = 'waybills' AND i.relname = $1 AND k.ord <= ix.indnkeyatts
        ORDER BY k.ord`,
      [idxName]
    );
    const cols = res.rows.map((x: any) => x.col);
    expect(cols.slice(0, 2)).toEqual(["tenant_id", "created_at"]);
  });

  it("i3 状态加时间窗筛选计划无顺序扫描、无 Sort，索引条件含 status 与 created_at", async () => {
    const r = await get("/api/waybills?tenant_id=1&status=delayed&from=2026-11-01&to=2026-12-15&page_size=25");
    expect(r.status).toBe(200);
    const rec = await lastSql();
    const nodes = await explain(rowsStmt(rec));
    const limit = nodes.find((n) => n["Node Type"] === "Limit");
    expect(limit).toBeTruthy();
    expect(planNodes(limit).some(isSort)).toBe(false);
    const wb = wbNodes(nodes);
    expect(wb.length).toBeGreaterThan(0);
    expect(wb.some(isSeq)).toBe(false);
    expect(wb.some((n) => String(n["Node Type"]).includes("Bitmap"))).toBe(false);
    const cond = wb.map((n) => String(n["Index Cond"] ?? "")).join(" | ");
    expect(cond).toContain("status");
    expect(cond).toContain("created_at");
  });

  it("i4 统计聚合请求的计划里没有 waybills 顺序扫描", async () => {
    const r = await get("/api/stats/summary?tenant_id=2&from=2026-11-20&to=2026-12-04");
    expect(r.status).toBe(200);
    const rec = await lastSql();
    const stmts = rec.statements.filter((s) => /\bwaybills\b/i.test(s.text));
    expect(stmts.length).toBeGreaterThan(0);
    for (const s of stmts) {
      const wb = wbNodes(await explain(s));
      expect(wb.length).toBeGreaterThan(0);
      expect(wb.some(isSeq)).toBe(false);
    }
  });

  it("i5 第 60 页游标深翻：Limit 之下扫描行数有界（≤60）且无 Sort、无顺序扫描", async () => {
    let path = "/api/waybills?tenant_id=1&page_size=25";
    let lastBody: any = null;
    let lastRec: ReqRec | null = null;
    for (let i = 0; i < 60; i++) {
      const r = await get(path);
      expect(r.status).toBe(200);
      expect(r.body.items.length).toBe(25);
      lastBody = r.body;
      lastRec = await lastSql();
      if (i < 59) {
        expect(lastBody.next_cursor, `第 ${i + 1} 页未返回 next_cursor`).toBeTruthy();
        path = "/api/waybills?tenant_id=1&page_size=25&cursor=" + encodeURIComponent(lastBody.next_cursor);
      }
    }
    const nodes = await explain(rowsStmt(lastRec as ReqRec), true);
    expect(nodes.some((n) => n["Relation Name"] === "waybills" && isSeq(n))).toBe(false);
    const limit = nodes.find((n) => n["Node Type"] === "Limit");
    expect(limit).toBeTruthy();
    const under = planNodes(limit).filter((n) => n["Relation Name"] === "waybills");
    expect(under.length).toBeGreaterThan(0);
    expect(planNodes(limit).some(isSort)).toBe(false);
    const scanned = Math.max(...under.map((n) => Number(n["Actual Rows"] ?? 0)));
    expect(scanned).toBeGreaterThan(0);
    expect(scanned).toBeLessThanOrEqual(60);
  });

  it("i6 索引目录：waybills 有列序 (tenant_id, created_at, id) 复合索引，waybill_events 有 (waybill_id, seq) 索引", async () => {
    const res = await client.query(
      `SELECT t.relname AS tbl, i.relname AS idx,
              array_agg(a.attname::text ORDER BY k.ord) AS cols
         FROM pg_index ix
         JOIN pg_class t ON t.oid = ix.indrelid
         JOIN pg_class i ON i.oid = ix.indexrelid
         JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
         JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
        WHERE t.relname IN ('waybills', 'waybill_events') AND k.ord <= ix.indnkeyatts
        GROUP BY t.relname, i.relname`
    );
    const waybillIdx = res.rows.filter((r: any) => r.tbl === "waybills").map((r: any) => r.cols as string[]);
    const eventIdx = res.rows.filter((r: any) => r.tbl === "waybill_events").map((r: any) => r.cols as string[]);
    const hasPrefix = (cols: string[], prefix: string[]) =>
      cols.length >= prefix.length && prefix.every((c, i) => cols[i] === c);
    expect(waybillIdx.some((c) => hasPrefix(c, ["tenant_id", "created_at", "id"]))).toBe(true);
    expect(eventIdx.some((c) => hasPrefix(c, ["waybill_id", "seq"]))).toBe(true);
  });
});
