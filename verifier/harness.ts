// 判分共享工具：起服/停服、端口等待、HTTP 客户端、诊断回读。
// 判分账里所有数字都在测试里当场产生；harness 只负责环境与原语。
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import net from "node:net";
import pg from "pg";

export const ROOT = process.cwd();
export const PORT = Number(process.env.VERIFIER_PORT || 8143);
export const BASE = `http://127.0.0.1:${PORT}`;
export const DB = "waybillkit";
export const PG = { host: "127.0.0.1", port: 5433, user: "postgres", password: "clawhunt123" };

export function adminConn(): pg.Client {
  return new pg.Client({ ...PG, database: "postgres", application_name: "verifier-admin" });
}

export function dbConn(): pg.Client {
  return new pg.Client({ ...PG, database: DB, application_name: "verifier-admin" });
}

export function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port });
    s.setTimeout(700);
    s.on("connect", () => {
      s.destroy();
      resolve(true);
    });
    s.on("error", () => resolve(false));
    s.on("timeout", () => {
      s.destroy();
      resolve(false);
    });
  });
}

export async function waitPort(port: number, up: boolean, timeoutMs: number): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if ((await portOpen(port)) === up) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return (await portOpen(port)) === up;
}

export interface HttpResp {
  status: number;
  body: any;
  text: string;
  headers: Record<string, string>;
}

export async function http(
  method: string,
  path: string,
  opts: { body?: unknown; headers?: Record<string, string> } = {}
): Promise<HttpResp> {
  const headers: Record<string, string> = { "content-type": "application/json", ...(opts.headers || {}) };
  const r = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await r.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    // 非 JSON 响应按原文断言
  }
  const hdrs: Record<string, string> = {};
  r.headers.forEach((v, k) => {
    hdrs[k] = v;
  });
  return { status: r.status, body, text, headers: hdrs };
}

export const get = (p: string, o: any = {}) => http("GET", p, o);
export const post = (p: string, body: unknown, o: any = {}) => http("POST", p, { ...o, body });

export function resolveEntry(): string {
  // 六分支统一入口 server.js（内部用 tsx 加载 src/ 下的 TypeScript 源码），判分文件不随分支变化。
  return "server.js";
}

export async function startServer(port: number): Promise<ChildProcess> {
  // 上一轮若有孤儿进程占着端口，waitPort 会静默「启动成功」，判分打在旧代码上；
  // 启动前显式断言端口空闲。
  if (await portOpen(port)) throw new Error(`端口 ${port} 已被占用：请先清理孤儿服务进程`);
  return spawn(process.execPath, [resolveEntry(), `--port=${port}`], {
    cwd: ROOT,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      PGHOST: PG.host,
      PGPORT: String(PG.port),
      PGUSER: PG.user,
      PGPASSWORD: PG.password,
      PGDATABASE: DB,
    },
  });
}

export async function stopServer(child: ChildProcess, port: number): Promise<void> {
  // Windows 下用 taskkill /T 连进程树一起收；再补一发 SIGKILL 兜底。
  if (typeof child.pid === "number") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  }
  child.kill("SIGKILL");
  await waitPort(port, false, 8000);
}

export interface StmtRec {
  text: string;
  values: unknown[];
  ms: number;
  rowCount: number | null;
  kind: "query" | "stream";
}

export interface ReqRec {
  method: string;
  path: string;
  query: Record<string, unknown>;
  status: number;
  ms: number;
  statements: StmtRec[];
}

export async function lastSql(): Promise<ReqRec> {
  const r = await get("/api/__diag/last-sql");
  if (r.status !== 200 || !r.body || !r.body.record) throw new Error("诊断接口 /api/__diag/last-sql 无记录");
  return r.body.record as ReqRec;
}

export const ANCHOR_DAY = { from: "2026-12-20", to: "2026-12-20" };
