// src/main.ts —— HTTP 入口（六分支逐字节一致）：node server.js --port 8143
import http from "node:http";
import { createApp } from "./api";

export function startServer(argv: string[]): void {
  let port = Number(process.env.PORT || 8143);
  const eq = argv.find((a) => a.startsWith("--port="));
  const spaced = argv.indexOf("--port");
  if (eq) port = Number(eq.split("=")[1]);
  else if (spaced >= 0 && argv[spaced + 1]) port = Number(argv[spaced + 1]);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    console.error("非法端口：" + (eq || argv[spaced + 1]));
    process.exit(2);
  }
  const app = createApp();
  const server = http.createServer(app);
  server.listen(port, "127.0.0.1", () => {
    console.log(`waybillkit listening on http://127.0.0.1:${port}`);
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
