# 物流运单查询页（waybillkit）：React + Node 全栈性能优化题

Express 5 + TypeScript 5 + PostgreSQL（pg 8 + pg-cursor）与 React 18 + Vite 5 组成的运单查询小站：
20 万条合成运单，前端列表页带搜索框与滚动加载，后端提供列表、详情、状态统计与 CSV 导出四个接口。
本分支（`main`）是**带性能缺陷的初始工程**：功能都能用，但列表逐行回表、翻页用 OFFSET、
导出整表读入内存、前端每键请求且全量行入 DOM。

任务说明、验收口径、参考解与证据以 `main` 分支的 `TASK.md`、`EVIDENCE.md` 为准；
`main` 上另有 `solution/optimize.patch`、`alt/fix.patch` 与 `MANIFEST.sha256`。
其余分支（`solution-ref`、`alt-ref`、`evade-1/2/3`）只带同一份代码树与逐字节一致的 `verifier/`。

## 分支一览

| 分支 | 内容 |
|---|---|
| `main` | 初始 workspace（带缺陷基线）＋任务说明、证据、补丁、清单 |
| `solution-ref` | 参考解：复合索引＋JOIN 列表/详情＋键集游标＋单句统计＋pg-cursor 流式导出＋虚拟列表与防抖取消 |
| `alt-ref` | 第二正确实现：`json_agg` 单句列表带 `row_number`、单句详情、LEFT JOIN 统计、千行批流式导出、effect 驱动防抖 |
| `evade-1` | 半吊子修复：索引、游标与流式导出都在，但列表/详情/统计仍逐行回表 |
| `evade-2` | 半吊子修复：索引不含 `id` 且游标只比较 `created_at` |
| `evade-3` | 半吊子修复：导出接口先整表读入内存再分块写出 |

## 本机启动

已验证环境：Node.js 22.23.4、npm 10.9.9、PostgreSQL 17.6（127.0.0.1:5433，用户 postgres / 口令 clawhunt123）。
连接参数可用 `PGHOST`、`PGPORT`、`PGUSER`、`PGPASSWORD`、`PGDATABASE` 覆盖。

```bash
npm ci
createdb -h 127.0.0.1 -p 5433 -U postgres waybillkit   # 可省略：migrate.js 发现库不存在会自动建
node scripts/migrate.js      # 顺序执行 migrations/*.sql（幂等）
node scripts/seed.mjs        # 灌入 20 万运单与关联数据（SEED=20261225，约 13 秒）
node server.js --port 8143   # 后端 API，默认 8143

npm --prefix web ci
npm --prefix web run build   # 前端产物 web/dist；开发时用 npm --prefix web run dev
```

## 运行判分器

```bash
bash verifier/run.sh
```

判分器自带空库重建、迁移、灌数、起服（8143 端口）与收尾清进程，全程无人值守；
它只要求 PostgreSQL 在 127.0.0.1:5433 且 8143 端口空闲。5 个测试文件共 28 例，
分组与逐例口径见 `main` 分支的 `TASK.md`。

## 目录

- `migrations/`：`001_waybills.sql` 表结构；`002_indexes.sql` 索引（初始工程为空注释，优化时补充）
- `scripts/`：`migrate.js` 建库迁移，`seed.mjs` 确定性造数
- `src/`：`api.ts` 四个接口，`db.ts` 连接池与 SQL 观测层，`main.ts` 入口，`server.js` 启动壳
- `web/`：`src/WaybillPage.tsx` 运单列表页，Vite 配置把 `/api` 代理到 8143
- `verifier/`：`run.sh` 入口、`harness.ts` 工具、`global-setup.mts` 编排与 5 个测试文件
