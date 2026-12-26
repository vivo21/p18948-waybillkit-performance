import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import pg from "pg";
import { BASE, dbConn, get, lastSql } from "./harness";

// 导出（3 例）：CSV 流式契约、堆占用上限、语句条数。
// 期望 CSV 由数据库直查按 TASK.md §3 的列序与时间格式独立拼出（oracle），不读实现输出。

const HEADER =
  "waybill_no,tenant_id,status_code,status_label,consignee_name,consignee_phone,customer_name,lane_code,origin,dest,weight_g,freight_cents,created_at";
// 千行级游标批（pg-cursor 每批 500/1000 行）的驻留增量实测 6–16MB；全量读入结果集的实现实测 50–128MB。
// 阈值取 35MB：给合法流式实现留约 2 倍余量，同时稳定拦住先整表读入再分块写出的实现。
// 增量由服务端导出路由自报（/api/__diag/mem 的 exportHeapDelta 字段），不依赖外部轮询采样。
const HEAP_LIMIT_BYTES = 35 * 1024 * 1024;

let client: pg.Client;

beforeAll(async () => {
  client = dbConn();
  await client.connect();
});

afterAll(async () => {
  await client.end();
});

function rawGet(path: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; chunks: Buffer[] }> {
  return new Promise((resolve, reject) => {
    const req = http.get(BASE + path, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(Buffer.from(c)));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, chunks }));
      res.on("error", reject);
    });
    req.on("error", reject);
  });
}

function csvOf(rows: any[]): string {
  const lines = [HEADER];
  for (const r of rows) {
    const created = r.created_at instanceof Date ? r.created_at.toISOString() : new Date(r.created_at).toISOString();
    lines.push(
      [
        r.waybill_no,
        r.tenant_id,
        r.status_code,
        r.status_label,
        r.consignee_name,
        r.consignee_phone,
        r.customer_name,
        r.lane_code,
        r.origin,
        r.dest,
        r.weight_g,
        r.freight_cents,
        created,
      ].join(",")
    );
  }
  return lines.join("\n") + "\n";
}

const EXPORT_SQL = `SELECT w.waybill_no, w.tenant_id, w.status_code, s.label AS status_label,
       w.consignee_name, w.consignee_phone, c.name AS customer_name,
       l.code AS lane_code, l.origin, l.dest, w.weight_g, w.freight_cents, w.created_at
  FROM waybills w
  JOIN customers c ON c.id = w.customer_id
  JOIN lanes l ON l.id = w.lane_id
  JOIN statuses s ON s.code = w.status_code
 WHERE w.tenant_id = $1
 ORDER BY w.created_at DESC, w.id DESC`;

describe("导出（3 例）", () => {
  it("e1 流式 CSV 分块：text/csv、chunk 数 ≥2、首块是表头、全文与 oracle CSV 逐字节一致", async () => {
    const res = await rawGet("/api/waybills/export?tenant_id=4");
    expect(res.status).toBe(200);
    expect(String(res.headers["content-type"] ?? "")).toContain("text/csv");
    expect(res.chunks.length).toBeGreaterThanOrEqual(2);
    const headText = res.chunks[0].toString("utf8");
    expect(headText.startsWith("waybill_no,")).toBe(true);
    const text = Buffer.concat(res.chunks).toString("utf8");
    const oracle = csvOf((await client.query(EXPORT_SQL, [4])).rows);
    expect(oracle.split("\n").filter((l) => l.length > 0).length - 1).toBe(10000);
    expect(text.length).toBe(oracle.length);
    expect(text === oracle).toBe(true);
  });

  it("e2 导出 10 万行的服务端自报驻留增量 < 35MB（流式分批，不把全量结果留在内存）", async () => {
    const res = await rawGet("/api/waybills/export?tenant_id=1");
    expect(res.status).toBe(200);
    const bytes = res.chunks.reduce((n, c) => n + c.length, 0);
    expect(bytes).toBeGreaterThan(10 * 1024 * 1024);
    // 服务端在导出路由开始与写完响应体前自采 heapUsed，差值经 /api/__diag/mem
    // 的 exportHeapDelta 字段回读。采样点在 res.end() 之前，整表读入的实现此时
    // 结果集必然仍被局部变量引用——判定只看驻留内存，对 GC 时序与事件循环
    // 调度不敏感（外部轮询口径在 evade-3 上实测红绿翻转，11 跑 9 红 2 绿，已弃用）。
    const mem = (await get("/api/__diag/mem")).body as { exportHeapDelta: number | null };
    expect(typeof mem.exportHeapDelta).toBe("number");
    expect(mem.exportHeapDelta).toBeLessThan(HEAP_LIMIT_BYTES);
  });

  it("e3 导出不被全量数组与逐行回表拖累：首块为 CSV 表头、导出请求 SQL 条数 ≤2", async () => {
    const res = await rawGet("/api/waybills/export?tenant_id=4");
    expect(res.status).toBe(200);
    const first = res.chunks[0].toString("utf8");
    expect(first.startsWith("waybill_no,")).toBe(true);
    expect(first.startsWith("{")).toBe(false);
    expect(first.startsWith("[")).toBe(false);
    const rec = await lastSql();
    expect(rec.path).toBe("/api/waybills/export");
    expect(rec.statements.length).toBeGreaterThan(0);
    expect(rec.statements.length).toBeLessThanOrEqual(2);
  });
});
