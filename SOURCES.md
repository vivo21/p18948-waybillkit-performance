# 来源与授权说明（SOURCES）

## 1. 自写内容

- 业务源码：`src/api.ts`（四个接口与观测口径）、`src/db.ts`（连接池、`query`/`stream`/`withTransaction`、请求级 SQL 观测与 `__diag` 路由）、`src/main.ts`、`src/pg-cursor.d.ts`、`server.js`、`web/src/*`（运单列表页与 Vite 入口）、`web/vite.config.ts`、`web/index.html`。
- 数据与迁移：`migrations/001_waybills.sql`、`migrations/002_indexes.sql`、`scripts/migrate.js`、`scripts/seed.mjs`。
- 判分器：`verifier/` 下 8 个文件（5 个测试文件 + `harness.ts` + `global-setup.mts` + `run.sh`）。
- 文档、补丁与实测脚本：`TASK.md`、`trajectory.md`、`EVIDENCE.md`、`SELF-CHECK.md`、`README.md`、`solution/optimize.patch`、`alt/fix.patch`、`evidence/bench.mjs`、`evidence/evasion/*.patch`。
- 上述全部内容均为本题构建时自行编写，未复制任何第三方业务代码。

## 2. 第三方依赖与许可证（读自本机安装版本的 package.json）

| 包 | 版本 | 许可证 | 用途 |
|---|---|---|---|
| express | 5.1.0 | MIT | HTTP 路由（运行时） |
| pg | 8.13.1 | MIT | PostgreSQL 驱动（运行时） |
| pg-cursor | 2.22.1 | MIT | 服务端游标流式读取（运行时，参考解与第二实现） |
| react / react-dom | 18.3.1 | MIT | 前端 UI（运行时） |
| vite | 5.4.11 | MIT | 前端构建与开发服 |
| @vitejs/plugin-react | 4.3.4 | MIT | Vite React 插件 |
| typescript | 5.7.2 | Apache-2.0 | 类型检查 |
| tsx | 4.19.2 | MIT | 直接运行 TypeScript 入口 |
| vitest | 2.1.8 | MIT | 判分器运行器 |
| jsdom | 25.0.1 | MIT | 前端用例的 DOM 环境 |
| @testing-library/react | 16.1.0 | MIT | 前端用例渲染与事件 |
| @testing-library/dom | 10.4.0 | MIT | 前端用例查询工具 |
| @types/node | 22.10.2 | MIT | 类型（dev） |
| @types/pg | 8.11.10 | MIT | 类型（dev） |
| @types/express | 5.0.0 | MIT | 类型（dev） |
| @types/react / @types/react-dom | 18.3.12 / 18.3.1 | MIT | 类型（dev） |

- 版本台账由 `evidence/runtime/licenses.txt` 留档；vitest 的传递依赖里另有 vite 5.4.21（同为 MIT，仅判分器使用）。
- 全部为 MIT 或 Apache-2.0 许可，允许商用、再分发与修改；未使用 GPL/AGPL 传染许可依赖，未使用任何第三方字体、图片或图标素材。

## 3. 数据与凭证

- 运单数据：`scripts/seed.mjs` 用固定 `SEED=20261225` 的公式化生成（`hash` / `statusOf` / `tenantOf`），20 万运单、800 客户、120 线路、16 状态、400,001 条状态流水；姓名（常见姓氏字表 + 名字字表拼接）、手机号、地址均为程序按 id 拼出的合成串，不对应任何真实个人或真实订单。
- 锚点行：id 1–30 的 `created_at` 固定为 `2026-12-20T00:00:00Z`（用于验证同一时间戳下按 id 决胜的分页），其余严格早于该时刻。
- `clawhunt123`：仅为本地 PostgreSQL 5433 测试实例的口令，不是任何真实系统凭证；换环境时用 `PGPASSWORD` 覆盖即可。
- 不含真实生产数据、个人隐私、有效凭证或有权属争议的素材。

## 4. 授权声明

本题全部交付物（代码、合成数据、判分器、文档、补丁）由解题方原创，有权再许可：
授权覆盖 AI 模型的训练与评测使用，并允许改写、加工与再分发；第三方依赖照常遵循其 MIT / Apache-2.0 许可。
