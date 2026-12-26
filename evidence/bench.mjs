// 实测脚本（不进判分口径）：在当前工作树起一个独立服务（8144 端口），
// 量列表/详情/统计的语句条数与耗时、游标连翻 60 页的总耗时、导出的分块数与堆增量。
// 用法：先在仓库根目录 node scripts/migrate.js && node scripts/seed.mjs，再 node evidence/bench.mjs
// 输出一行 JSON，落盘为 evidence/bench-<分支>.json。
import { spawn } from "node:child_process";
import http from "node:http";

const PORT = 8144;
const BASE = `http://127.0.0.1:${PORT}`;
const MB = 1024 * 1024;

function rawGet(path) {
  return new Promise((resolve, reject) => {
    const req = http.get(BASE + path, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          chunks,
          bytes: chunks.reduce((n, c) => n + c.length, 0),
        })
      );
      res.on("error", reject);
    });
    req.on("error", reject);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const child = spawn(process.execPath, ["server.js", `--port=${PORT}`], {
  cwd: process.cwd(),
  stdio: ["ignore", "pipe", "pipe"],
  env: {
    ...process.env,
    PGHOST: "127.0.0.1",
    PGPORT: "5433",
    PGUSER: "postgres",
    PGPASSWORD: "clawhunt123",
    PGDATABASE: "waybillkit",
  },
});

try {
  let up = false;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(BASE + "/api/health");
      if (r.ok) {
        up = true;
        break;
      }
    } catch {
      // 服务还没起来，继续等
    }
    await sleep(150);
  }
  if (!up) throw new Error("服务未在 15 秒内就绪");

  const j = (path) => fetch(BASE + path).then((r) => r.json());
  const last = async () => (await j("/api/__diag/last-sql")).record;

  let t0 = performance.now();
  await fetch(BASE + "/api/waybills?tenant_id=1&page=1&page_size=25").then((r) => r.json());
  const listMs = +(performance.now() - t0).toFixed(1);
  const listStmts = (await last()).statements.length;

  t0 = performance.now();
  await fetch(BASE + "/api/waybills/12345").then((r) => r.json());
  const detailMs = +(performance.now() - t0).toFixed(1);
  const detailStmts = (await last()).statements.length;

  t0 = performance.now();
  const st = await fetch(BASE + "/api/stats/summary?tenant_id=1").then((r) => r.json());
  const statsMs = +(performance.now() - t0).toFixed(1);
  const statsStmts = (await last()).statements.length;

  // 有游标走游标，连翻 60 页（1500 条），记录每页语句数
  let cursor = null;
  const walkMs = [];
  const walkStmts = [];
  for (let p = 1; p <= 60; p++) {
    const q = cursor
      ? `tenant_id=1&page_size=25&cursor=${encodeURIComponent(cursor)}`
      : `tenant_id=1&page_size=25&page=${p}`;
    const s = performance.now();
    const body = await fetch(BASE + "/api/waybills?" + q).then((r) => r.json());
    walkMs.push(+(performance.now() - s).toFixed(1));
    walkStmts.push((await last()).statements.length);
    cursor = body.next_cursor;
  }

  // 直接以 page=60 走 OFFSET 路径对比（初始工程的深页对照）
  t0 = performance.now();
  await fetch(BASE + "/api/waybills?tenant_id=1&page_size=25&page=60").then((r) => r.json());
  const offsetPage60Ms = +(performance.now() - t0).toFixed(1);
  const offsetPage60Stmts = (await last()).statements.length;

  const e1 = await rawGet("/api/waybills/export?tenant_id=4");
  const e1Rec = await last();

  const before = await j("/api/__diag/mem");
  let peak = before.heapUsed;
  let done = false;
  let samples = 0;
  const timer = setInterval(async () => {
    if (done) return;
    try {
      const m = await j("/api/__diag/mem");
      samples++;
      if (m.heapUsed > peak) peak = m.heapUsed;
    } catch {
      // 采样失败不参与判定
    }
  }, 10);
  const s0 = performance.now();
  const e2 = await rawGet("/api/waybills/export?tenant_id=1");
  const exportMs = Math.round(performance.now() - s0);
  done = true;
  clearInterval(timer);
  const after = await j("/api/__diag/mem");

  console.log(
    JSON.stringify(
      {
        branch: process.argv[2] ?? "(unknown)",
        node: process.version,
        listStmts,
        listMs,
        detailStmts,
        detailMs,
        statsStmts,
        statsMs,
        statsTotal: st.total,
        walk60: {
          sumMs: +walkMs.reduce((a, b) => a + b, 0).toFixed(0),
          lastPageMs: walkMs[59],
          firstPageStmts: walkStmts[0],
          lastPageStmts: walkStmts[59],
        },
        offsetPage60: { ms: offsetPage60Ms, stmts: offsetPage60Stmts },
        exportTenant4: {
          status: e1.status,
          bytes: e1.bytes,
          chunks: e1.chunks.length,
          ctype: e1.headers["content-type"],
          stmts: e1Rec.statements.length,
        },
        exportTenant1: {
          status: e2.status,
          bytes: e2.bytes,
          chunks: e2.chunks.length,
          ms: exportMs,
          samples,
          beforeHeapMB: +(before.heapUsed / MB).toFixed(1),
          peakHeapMB: +(peak / MB).toFixed(1),
          peakDeltaHeapMB: +((peak - before.heapUsed) / MB).toFixed(1),
          afterDeltaHeapMB: +((after.heapUsed - before.heapUsed) / MB).toFixed(1),
        },
      },
      null,
      1
    )
  );
} finally {
  child.kill("SIGKILL");
  await sleep(300);
}
