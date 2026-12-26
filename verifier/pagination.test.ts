import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { dbConn, get, lastSql, type ReqRec, type StmtRec } from "./harness";

// 分页（6 例）：键集游标 (created_at, id) 的拼接正确性用数据库直查做独立 oracle；
// 深页开销用 EXPLAIN ANALYZE 的实际扫描行数判定（毫秒数不进判分）。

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

async function explainAnalyze(stmt: StmtRec): Promise<any[]> {
  const res = await client.query({
    text: "EXPLAIN (ANALYZE, FORMAT JSON) " + stmt.text,
    values: stmt.values as any[],
  });
  const raw = res.rows[0]["QUERY PLAN"];
  const plan = typeof raw === "string" ? JSON.parse(raw) : raw;
  return planNodes(plan);
}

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

interface WalkPage {
  body: any;
  rec: ReqRec;
  items: any[];
}

async function walk(startPath: string, maxPages: number): Promise<WalkPage[]> {
  const pages: WalkPage[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < maxPages; i++) {
    const url = i === 0 ? startPath : startPath + "&cursor=" + encodeURIComponent(cursor as string);
    const r = await get(url);
    expect(r.status).toBe(200);
    const rec = await lastSql();
    pages.push({ body: r.body, rec, items: r.body.items as any[] });
    cursor = r.body.next_cursor ?? null;
    if (!cursor) break;
  }
  return pages;
}

describe("分页（6 例）", () => {
  it("p1 首页与第 60 页（游标深翻）SQL 条数一致且 ≤3", async () => {
    const pages = await walk("/api/waybills?tenant_id=1&page_size=25", 60);
    expect(pages.length).toBe(60);
    expect(pages[59].items.length).toBe(25);
    const first = pages[0].rec.statements.length;
    const deep = pages[59].rec.statements.length;
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThanOrEqual(3);
    expect(deep).toBeLessThanOrEqual(3);
    expect(deep).toBe(first);
  });

  it("p2 游标翻完全部 10,000 行：逐行与 SQL oracle 一致、无重无漏、末页 next_cursor 为 null", async () => {
    const pages = await walk("/api/waybills?tenant_id=4&page_size=100", 200);
    const ids: number[] = [];
    for (const p of pages) for (const it of p.items) ids.push(it.id);
    const oracle = (
      await client.query("SELECT id FROM waybills WHERE tenant_id = 4 ORDER BY created_at DESC, id DESC")
    ).rows.map((r: any) => r.id as number);
    expect(oracle.length).toBe(10000);
    expect(pages[pages.length - 1].body.next_cursor).toBeNull();
    expect(ids.length).toBe(oracle.length);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(oracle);
    for (const p of pages) expect(p.body.total).toBe(10000);
  });

  it("p3 同 created_at 的 30 条锚点：复合游标以 id 决胜，19 条租户 1 锚点无重无漏翻完", async () => {
    const pages = await walk(
      "/api/waybills?tenant_id=1&from=2026-12-20&to=2026-12-20&page_size=10",
      10
    );
    const rows = pages.flatMap((p) => p.items);
    const ids = rows.map((it) => it.id as number);
    const oracle = (
      await client.query(
        "SELECT id FROM waybills WHERE tenant_id = 1 AND created_at >= $1 AND created_at < $2 ORDER BY created_at DESC, id DESC",
        ["2026-12-20T00:00:00.000Z", "2026-12-21T00:00:00.000Z"]
      )
    ).rows.map((r: any) => r.id as number);
    expect(oracle.length).toBe(19);
    expect(ids.length).toBe(19);
    expect(new Set(ids).size).toBe(19);
    expect(ids).toEqual(oracle);
    for (const r of rows) expect(r.created_at).toBe("2026-12-20T00:00:00.000Z");
    const sortedDesc = [...ids].sort((a, b) => b - a);
    expect(ids).toEqual(sortedDesc);
  });

  it("p4 越过末尾的 page 返回空数组与 200，next_cursor 为 null", async () => {
    const r = await get("/api/waybills?tenant_id=1&page=99999&page_size=25");
    expect(r.status).toBe(200);
    expect(r.body.items).toEqual([]);
    expect(r.body.next_cursor).toBeNull();
    expect(r.body.total).toBe(100000);
  });

  it("p5 第 60 页扫描行数有界：Limit 之下 waybills 实际行数 ≤60，无 Sort、无顺序扫描", async () => {
    const pages = await walk("/api/waybills?tenant_id=1&page_size=25", 60);
    expect(pages.length).toBe(60);
    const nodes = await explainAnalyze(rowsStmt(pages[59].rec));
    const isSeq = (n: any) => String(n["Node Type"]).includes("Seq Scan");
    const isSort = (n: any) => String(n["Node Type"]).includes("Sort");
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

  it("p6 筛选变化后旧游标被拒绝（422 cursor_filter_mismatch），畸形游标 422 invalid_cursor，不带游标返回第一页", async () => {
    const r1 = await get("/api/waybills?tenant_id=1&status=delayed&page_size=25");
    expect(r1.status).toBe(200);
    expect(r1.body.items.length).toBe(25);
    const c1 = r1.body.next_cursor as string | null;
    expect(c1).toBeTruthy();

    const r2 = await get(
      "/api/waybills?tenant_id=1&status=delivered&page_size=25&cursor=" + encodeURIComponent(c1 as string)
    );
    expect(r2.status).toBe(422);
    expect(r2.body?.error?.code).toBe("cursor_filter_mismatch");

    const r3 = await get("/api/waybills?tenant_id=1&status=delivered&page_size=25");
    expect(r3.status).toBe(200);
    expect(r3.body.items.length).toBe(25);
    expect(r3.body.items.every((it: any) => it.status_code === "delivered")).toBe(true);

    const r4 = await get("/api/waybills?tenant_id=1&page_size=25&cursor=@@not-a-cursor@@");
    expect(r4.status).toBe(422);
    expect(r4.body?.error?.code).toBe("invalid_cursor");
  });
});
