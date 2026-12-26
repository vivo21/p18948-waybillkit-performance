import { describe, expect, it } from "vitest";
import { get, lastSql } from "./harness";

// SQL 计数判分口径（TASK.md §4）：所有业务 SQL 经 src/db.ts 的 query/stream 发出，
// /api/__diag/last-sql 回读最近一次请求的语句表；stream 按一条主查语句计 1 条。
// 初始 workspace 实测：列表首页 77 条、详情 5 条、统计 17 条、导出 4 条。

async function list(query: string) {
  const r = await get("/api/waybills?" + query);
  expect(r.status).toBe(200);
  const rec = await lastSql();
  expect(rec.path).toBe("/api/waybills");
  return { r, rec };
}

describe("SQL 计数（7 例）", () => {
  it("q1 列表首页 SQL 条数 ≤3（page_size=25）", async () => {
    const { r, rec } = await list("tenant_id=1&page=1&page_size=25");
    expect(r.body.items.length).toBe(25);
    expect(rec.statements.length).toBeGreaterThan(0);
    expect(rec.statements.length).toBeLessThanOrEqual(3);
  });

  it("q2 列表页只发 1 条触及 customers 的语句（禁止逐行取客户）", async () => {
    const { rec } = await list("tenant_id=1&page=1&page_size=25");
    const touched = rec.statements.filter((s) => /\bcustomers\b/i.test(s.text));
    expect(touched.length).toBe(1);
  });

  it("q3 列表页只发 1 条触及 lanes 的语句（禁止逐行取线路）", async () => {
    const { rec } = await list("tenant_id=1&page=1&page_size=25");
    const touched = rec.statements.filter((s) => /\blanes\b/i.test(s.text));
    expect(touched.length).toBe(1);
  });

  it("q4 列表页只发 1 条触及 statuses 的语句（禁止逐行取状态字典）", async () => {
    const { rec } = await list("tenant_id=1&page=1&page_size=25");
    const touched = rec.statements.filter((s) => /\bstatuses\b/i.test(s.text));
    expect(touched.length).toBe(1);
  });

  it("q5 详情页 SQL 条数 ≤4", async () => {
    const r = await get("/api/waybills/12345");
    expect(r.status).toBe(200);
    expect(r.body.waybill.id).toBe(12345);
    expect(r.body.waybill.waybill_no).toBe("WB00012345");
    expect(Array.isArray(r.body.events)).toBe(true);
    const rec = await lastSql();
    expect(rec.path).toBe("/api/waybills/12345");
    expect(rec.statements.length).toBeGreaterThan(0);
    expect(rec.statements.length).toBeLessThanOrEqual(4);
  });

  it("q6 统计页 SQL 条数 ≤2", async () => {
    const r = await get("/api/stats/summary?tenant_id=1");
    expect(r.status).toBe(200);
    expect(r.body.by_status.length).toBe(16);
    const rec = await lastSql();
    expect(rec.path).toBe("/api/stats/summary");
    expect(rec.statements.length).toBeGreaterThan(0);
    expect(rec.statements.length).toBeLessThanOrEqual(2);
  });

  it("q7 导出请求 SQL 条数 ≤2（不整表读字典、不逐行回表）", async () => {
    const r = await get("/api/waybills/export?tenant_id=4");
    expect(r.status).toBe(200);
    const rec = await lastSql();
    expect(rec.path).toBe("/api/waybills/export");
    expect(rec.statements.length).toBeGreaterThan(0);
    expect(rec.statements.length).toBeLessThanOrEqual(2);
  });
});
