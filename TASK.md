# 物流运单查询页（waybillkit）：React + Node 全栈性能优化题

> 一单一件：本题是一个完整可运行的「React + Node · 性能优化」任务包——
> 任务说明（本文件）＋ 初始 workspace（`main` 分支）＋ 参考解（`solution-ref` / `alt-ref`）＋
> 程序化 verifier（5 个测试文件 28 例）＋ 规避样本（`evade-1/2/3`）＋ 证据链（`EVIDENCE.md`）。

## 1. 题目背景

「运单查询页」是一个面向物流公司运营人员的内部查询站（虚构业务，数据全为合成数据）：

- 一个租户一户数据，共 4 个租户、20 万条运单（租户 1 有 10 万条）；
- 后端 Express 5 + TypeScript 5 + PostgreSQL 17（`pg` + `pg-cursor`），四个接口：
  - `GET /api/waybills`：按租户/状态/关键字/时间窗筛选的列表，带分页与 `next_cursor`；
  - `GET /api/waybills/:id`：运单详情与状态流水；
  - `GET /api/stats/summary`：按状态汇总的计数与运费合计；
  - `GET /api/waybills/export`：导出当前筛选结果为 CSV；
- 前端 React 18 + Vite 5：`web/src/WaybillPage.tsx` 是带搜索框与滚动列表的运单页；
- 数据库结构、合成数据脚本与 SQL 观测层均已就绪（`migrations/`、`scripts/seed.mjs`、`src/db.ts`）。

初始 workspace（`main` 分支）功能都能用，但性能与交互存在四组缺陷。做题者要**在保留全部既有功能与接口/DOM 契约的前提下**把访问模式改对。

## 2. 现场症状（不给答案）

1. **列表页 N+1**：租户 1 首页 `page_size=25` 一次请求发出 **77 条 SQL**（1 条 count、1 条列表主查、每行再各查 1 次客户 / 线路 / 状态字典）；详情页 5 条，统计接口 17 条（1 条字典 + 16 个状态逐个聚合），导出接口 4 条（3 条字典 + 1 条整表读入）。
2. **深页靠 OFFSET**：列表按 `ORDER BY created_at DESC, id DESC LIMIT ... OFFSET ...` 翻页，页数越深 OFFSET 越大，偏移行全部被读出再丢弃；列表接口虽然回了 `next_cursor: null`，但没有真正的键集分页。
3. **导出整表进内存**：`/api/waybills/export` 用 `SELECT *` 把全部结果一次读进 Node 再 `res.json`（租户 1 为 10 万行、32MB JSON；服务端自报驻留增量实测约 66–70MB，外部峰值口径约 128MB），不是流式 CSV。
4. **前端每键请求且全量渲染**：搜索框每输入一个字符立刻发一次请求，不防抖、不取消旧请求、迟到响应会覆盖新结果；列表把 `items.map` 全部行进 DOM（视口只有 440px 高、行高 44px），没有虚拟窗口，滚到底也不会按 `next_cursor` 加载下一页。

四组问题分别落在「SQL 访问模式」「索引与执行计划」「分页正确性与深页成本」「流式导出与内存」「前端交互」五个面上，互相独立：只修一处，其余组的用例仍会红。

## 3. 必须保留的既有契约

### 3.1 数据

- `statuses(code PK, label, sort_no)` 16 条；`customers(id, tenant_id, name, phone, city)` 800 条；
  `lanes(id, tenant_id, code, origin, dest)` 120 条；`waybills(id PK, tenant_id, waybill_no UNIQUE, customer_id, lane_id, status_code, consignee_name, consignee_phone, address, weight_g, freight_cents, created_at, updated_at)` 20 万条；`waybill_events(id, waybill_id, seq, event_type, location, note, happened_at)` 400,001 条。
- 租户分布：租户 1/2/3/4 分别 100000/50000/40000/10000 条；状态 16 种（`created`、`picked_up`、`in_transit`、`transfer`、`arrived`、`out_for_delivery`、`delivered`、`delayed`、`held`、`customs`、`exception`、`damaged`、`lost`、`returned`、`returned_done`、`cancelled`）。
- 合成数据固定 `SEED=20261225` 公式化生成；其中运单 id 1–30 的 `created_at` 固定为 `2026-12-20T00:00:00Z`（租户 1 占 19 条），其余严格早于该时刻——同一时间戳的并列行必须靠 `id` 决胜排序，这是分页正确性的关键数据形态。

### 3.2 查询参数与校验（现状，必须保持）

- `tenant_id` 必填，1–4 的整数，否则 `422 invalid_tenant`。
- `status` 可选，须是 16 个状态码之一，否则 `422 invalid_status`。
- `from` / `to` 可选，`YYYY-MM-DD`，否则 `422 invalid_date_range`；`from > to` 同样 `422 invalid_date_range`。
- `q` 可选：按 `waybill_no` 前缀匹配（不区分大小写）或 `consignee_phone` 全等匹配。
- `page`（正整数，默认 1）、`page_size`（1–100，默认 25），非法时 `422 invalid_page` / `invalid_page_size`。
- `cursor` 可选：不透明字符串，客户端只负责原样回传；格式由实现自定，不要求与参考解一致。
- 错误响应统一 `{ error: { code, message } }`。

### 3.3 四个接口的响应契约

- **列表** `GET /api/waybills` → `{ items, total, page, page_size, next_cursor }`：
  - `items` 每项至少含：`id, waybill_no, tenant_id, status_code, status_label, consignee_name, consignee_phone, customer_id, customer_name, lane_id, lane_code, origin, dest, weight_g, freight_cents, created_at`；
  - 顺序固定 `created_at DESC, id DESC`；`total` 是当前筛选条件下的总行数；
  - `next_cursor`：还有下一页时为字符串，到达末尾（或无结果）时为 `null`；
  - `page` 越界（如 `page=99999`）返回 `200`、`items: []`、`next_cursor: null`，`total` 仍为总数。
- **游标语义**：带 `cursor` 时按 `(created_at, id)` 键集继续向后取，**不得重复或漏行**（包括 `created_at` 相同的并列行）；游标绑定它发出时的筛选条件，筛选变化后带旧游标返回 `422 cursor_filter_mismatch`；游标格式损坏返回 `422 invalid_cursor`；不带游标按 `page` 返回对应页（保留 OFFSET 兼容）。
- **详情** `GET /api/waybills/:id` → `{ waybill, events }`，`waybill` 至少含与列表项相同的 16 个字段（是否额外带 `address`、`updated_at` 等列由实现决定），`events` 按 `seq` 升序；非正整数 id 返回 `422 invalid_id`，不存在返回 `404 waybill_not_found`。
- **统计** `GET /api/stats/summary`（支持 `tenant_id`、`from`、`to`）→ `{ total, total_freight_cents, by_status: [{ status_code, label, count, freight_cents }] }`，`by_status` 固定 16 项、按 `sort_no` 升序，没有数据的状态 `count` 与 `freight_cents` 为 0。
- **导出** `GET /api/waybills/export`（支持全部筛选参数）→ `200`，`Content-Type: text/csv; charset=utf-8`，按 `created_at DESC, id DESC` 输出 UTF-8 CSV：
  - 表头固定为 `waybill_no,tenant_id,status_code,status_label,consignee_name,consignee_phone,customer_name,lane_code,origin,dest,weight_g,freight_cents,created_at`；
  - 每行 13 列、逗号分隔、`\n` 换行，末尾以单个 `\n` 结束（空结果也输出表头行）；
  - `created_at` 用 ISO 8601 UTC 毫秒格式（等价于 JS `Date.prototype.toISOString()`）；
  - 响应必须分块逐步写出（客户端在完整响应结束前就能读到表头与前面的行）。

### 3.4 前端 DOM 契约（`web/src/WaybillPage.tsx` 原有钩子，必须保留）

- 组件签名与导出不变：`WaybillPage({ fetchImpl?, apiBase?, tenantId?, pageSize? })`，另导出 `ROW_HEIGHT = 44` 与 `VIEW_HEIGHT = 440`（verifier 直接 import 这两个常量）。
- 搜索框 `aria-label="搜索运单"`；总数显示节点带 `data-total`；空态节点带 `data-empty` 且文案为「没有匹配的运单」；加载失败节点 `role="alert"` 且文案为「运单列表加载失败，请稍后重试」。
- 滚动容器带 `data-viewport`、`data-row-height={ROW_HEIGHT}`、`data-view-height={VIEW_HEIGHT}` 且高度为 `VIEW_HEIGHT`；数据行带 `data-row`。
- 首屏挂载立即请求一次列表（`/api/waybills`，含 `tenant_id=1`）；搜索输入 300ms 防抖；新查询取消旧请求并丢弃迟到响应；滚动到列表底部时用上一页返回的 `next_cursor` 加载下一页并追加；任何时刻 DOM 里的 `data-row` 行数保持在 10–18 行之间（视口 10 行＋上下少量过扫），不论已加载多少条。

## 4. 判分口径：访问模式，不赌毫秒

1. **语句计数**：所有业务 SQL 都经 `src/db.ts` 的 `query()` / `stream()` / `withTransaction()` 发出，请求级 `AsyncLocalStorage` 观测层把本次请求的每条语句记入环形缓冲；`GET /api/__diag/last-sql` 回读最近一次非诊断请求的语句表（`kind=stream` 的游标读取按 1 条主查语句计）。`GET /api/__diag/mem` 返回当前进程内存，并带 `exportHeapDelta` 字段（最近一次导出路由自报的驻留内存增量，见第 3 条）。**不得绕过 `src/db.ts` 直连数据库，也不得改动观测层的计数语义**。
2. **执行计划**：verifier 把接口当场发出的真实 SQL 与真实参数交给 PostgreSQL 做 `EXPLAIN (FORMAT JSON)` / `EXPLAIN (ANALYZE, FORMAT JSON)`，只看计划节点（有无 `waybills` 的 `Seq Scan`、`Limit` 之下有无 `Sort`、`Index Cond` 是否含 `status` 与 `created_at`、键集深页在 `Limit` 之下实际扫描行数是否 ≤60）与 `pg_index` 目录里的列序；**不依赖索引名**。
3. **堆内存（服务端自报驻留增量）**：导出路由在处理开始与写完响应体前各采一次 `process.memoryUsage().heapUsed`，差值写入观测层并经 `/api/__diag/mem` 的 `exportHeapDelta` 字段暴露；verifier 断言该值 `< 35MB`。采样点在 `res.end()` 之前，整表读入的实现此时结果集必然仍被局部变量引用——判定只看驻留内存，对 GC 时序与事件循环调度不敏感（旧版「外部每 10ms 轮询 `heapUsed` 取峰值增量」口径在规避样本上实测红绿翻转、11 跑 9 红 2 绿，已弃用）。合法流式实现实测 6–16MB；整表先读入再分块写出的实现实测 47–64MB；初始工程实测约 66–70MB。
4. **毫秒数不参与判分**：耗时随机器、缓存与并发波动；`evidence/bench.mjs` 的实测值仅作参考记录，verifier 的通过与否只由语句条数、执行计划节点/扫描行数、数据正确性与内存阈值决定。

## 5. verifier 的 28 例

五个测试文件（`sqlcount` 7、`indexplan` 6、`pagination` 6、`export` 3、`frontend` 6），加上 `harness.ts`、`global-setup.mts`、`run.sh` 共 8 个文件；各分支逐字节一致（见 §6）。

- **SQL 计数（q1–q7）**
  - q1 列表首页（`tenant_id=1&page_size=25`）SQL 条数 1–3；
  - q2/q3/q4 同一次列表请求里，提及 `customers` / `lanes` / `statuses` 的语句各恰好 1 条（JOIN 或批量 IN 均可，禁止逐行取）；
  - q5 详情 `12345` SQL 条数 ≤4，且返回 `waybill.id=12345`、`waybill_no=WB00012345`、`events` 为数组；
  - q6 统计（`tenant_id=1`）SQL 条数 ≤2 且 `by_status` 为 16 项；
  - q7 导出（`tenant_id=4`）SQL 条数 ≤2。
- **索引与执行计划（i1–i6）**
  - i1 列表首页计划无 `waybills` 的 `Seq Scan` 且含 `Limit`；
  - i2 列表首页 `Limit` 之下无 `Sort`、走 `Index Scan`/`Index Only Scan`，该索引前两列为 `(tenant_id, created_at)`；
  - i3 `status=delayed&from=2026-11-01&to=2026-12-15` 的列表主查 `Limit` 之下无 `Sort`、无 `Seq Scan`、无 `Bitmap`，`Index Cond` 同时含 `status` 与 `created_at`；
  - i4 统计请求（`tenant_id=2&from=2026-11-20&to=2026-12-04`）的所有提及 `waybills` 的语句计划中，`waybills` 节点无 `Seq Scan`；
  - i5 游标连翻 60 页后，第 60 页主查（`EXPLAIN ANALYZE`）无 `Seq Scan`、`Limit` 之下无 `Sort`、`waybills` 节点 `Actual Rows` ≤60；
  - i6 `pg_index` 目录：`waybills` 存在列序前缀 `(tenant_id, created_at, id)` 的索引，`waybill_events` 存在前缀 `(waybill_id, seq)` 的索引。
- **分页（p1–p6）**
  - p1 游标连翻 60 页：每页 25 条、前 59 页 `next_cursor` 非空，首页与第 60 页 SQL 条数相等且 ≤3；
  - p2 `tenant_id=4&page_size=100` 用游标翻完 10,000 行：id 序列与 SQL 直查 oracle（`ORDER BY created_at DESC, id DESC`）全等、无重无漏、每页 `total=10000`、末页 `next_cursor=null`；
  - p3 `tenant_id=1&from=2026-12-20&to=2026-12-20&page_size=10` 翻完 19 条锚点：id 序列与 oracle 全等、降序、每行 `created_at` 均为 `2026-12-20T00:00:00.000Z`（同时间戳并列靠 id 决胜）；
  - p4 `page=99999` 返回 200、`items: []`、`next_cursor: null`、`total: 100000`；
  - p5 第 60 页 `EXPLAIN ANALYZE`：`Limit` 之下 `waybills` 节点 `Actual Rows` ≤60、无 `Sort`、无 `Seq Scan`；
  - p6 先按 `status=delayed` 取到游标，再按 `status=delivered` 带旧游标请求返回 `422 cursor_filter_mismatch`；不带游标请求 `status=delivered` 返回 25 条且全为 `delivered`；`cursor=@@not-a-cursor@@` 返回 `422 invalid_cursor`。
- **导出（e1–e3）**
  - e1 `tenant_id=4`：200、`Content-Type` 含 `text/csv`、响应分块数 ≥2、首块以 `waybill_no,` 开头、全文与独立 SQL 拼出的 oracle CSV **逐字节相等**（10,000 行）；
  - e2 `tenant_id=1`：导出 10 万行的服务端自报驻留增量 `< 35MB`，且响应字节数 >10MB；
  - e3 `tenant_id=4`：首块是 CSV 表头（不是 `{` 或 `[`），导出请求 SQL 条数 1–2。
- **前端（f1–f6，jsdom + Testing Library，mock `fetch` 捕获 `init.signal`）**
  - f1 挂载立即恰 1 次请求，URL 含 `/api/waybills` 与 `tenant_id=1`，返回 `total=100000` 后 `data-total` 文本含 `100000`；
  - f2 返回空数组时显示 `data-empty` 文案「没有匹配的运单」且无 `data-row`；
  - f3 加载 50 条后初始 `data-row` 行数 10–18 且首行含 `WB00000001`，`data-row-height`/`data-view-height` 等于导出常量；滚动到 `ROW_HEIGHT*(50-10)` 后窗口仍 10–18 行、含 `WB00000050`、不含 `WB00000001`；
  - f4 假时钟：连续改三次输入，250ms 时请求数仍为 1，再过 60ms 请求数为 2 且 URL 含 `q=WB000123`；
  - f5 竞态：输入 `WB0001` 等到发请求 A，再输入 `WB0002` 等到发请求 B；B 的 URL 含 `q=WB0002`，A 的 `signal` 已 abort 而 B 未 abort；先解析 B 再解析迟到的 A，DOM 只含 B 的结果（`WB00000201`）不含 A 的（`WB00000101`）；
  - f6 首页返回 `next_cursor: "cur-page-2"`，滚到底触发第 2 次请求且 URL 含 `cursor=cur-page-2`；解析第 2 页（51–100）后行数仍 ≤18，滚到第 100 条时窗口含 `WB00000095` 且总请求数仍为 2（`next_cursor=null` 后不再请求）。

## 6. 分支与台账（完整实测见 EVIDENCE.md）

| 分支 | 内容 | verifier 结果 |
|---|---|---|
| `main` | 初始 workspace：四组性能缺陷 | **3 绿 / 25 红**（绿 = f1、f2、p4：挂载单次请求、空态、越界空页属既有功能；其余 25 例红） |
| `solution-ref` | 参考解：复合索引、JOIN 列表/详情、键集游标、单句统计、pg-cursor 流式 CSV、虚拟列表＋防抖＋AbortController | **28/28** |
| `alt-ref` | 第二正确实现：`json_agg` 与 `row_number()` 单句列表、单句详情、`LEFT JOIN` 单句统计、千行批流式导出、effect 驱动防抖 | **28/28** |
| `evade-1` | 索引、键集游标与流式导出都在，但列表/详情/统计仍逐行回表（N+1） | **21 绿 / 7 红**：红 `{p1, q1, q2, q3, q4, q5, q6}`（列表首页 77 条 SQL、逐行取客户/线路/状态各 25 条、详情 5 条、统计 17 条）；q7 导出通过 |
| `evade-2` | 索引去掉 `id` 列且游标只比较 `created_at`（丢掉 `cursor.i`） | **21 绿 / 7 红**：红 `{i2, i3, i5, i6, p2, p3, p5}`（并列时间戳需要 Sort、索引目录缺 `(tenant_id, created_at, id)` 前缀、游标翻完 10,000 行实得 10,100 行、锚点 19 条实得 100 条、深页 Scan 超过 60 行） |
| `evade-3` | 导出先整表读入内存再按 500 行分块写出 | **27 绿 / 1 红**：红 `{e2}`（自报驻留增量 62,528,152 字节 > 35MB 阈值 36,700,160 字节；不同轮次该值在 47–64MB 间波动，判定稳定红）；e1/e3 壳子通过 |

- 补丁通道：`solution/optimize.patch`（main→solution-ref）、`alt/fix.patch`（main→alt-ref）与三份规避样本 diff（`evidence/evasion/evade-1/2/3.patch`）。
- `solution/optimize.patch` 与 `alt/fix.patch` 均只改动 3 个文件：`migrations/002_indexes.sql`、`src/api.ts`、`web/src/WaybillPage.tsx`；在全新 clone 的 `main` 上用 `git apply` 应用后，代码树分别与 `solution-ref`、`alt-ref` 逐文件一致，verifier 均为 28/28（台账 `evidence/ledger-clone-optimize-patch.json`、`ledger-clone-alt-patch.json`）。
- `solution-ref` / `alt-ref` / `evade-1/2/3` 只携带代码树、`verifier/` 与 `README.md`（各 32 个受控文件）；任务说明、证据链、补丁、实测脚本与 `MANIFEST.sha256` 以 `main` 为准。
- `verifier/` 8 个文件在六个分支上 blob 哈希逐字节一致（聚合哈希 `50c0b2dd6bd540b6`，逐文件哈希见 EVIDENCE §4）。

## 7. 环境要求与启动步骤

已验证环境（EVIDENCE §0 有完整版本台账）：Node.js v22.23.4、npm 10.9.9、PostgreSQL 17.6（127.0.0.1:5433，`postgres/clawhunt123`）、Windows Git Bash（Git 2.55）。脚本未用 shell 专属语法；判分收尾在 Windows 上用 `taskkill /T` 清进程树、其他平台直接 `SIGKILL`。

```bash
# 1) 安装依赖（根目录给后端与判分器，web/ 给前端）
npm ci
npm --prefix web ci

# 2) 建库、建表、灌入 20 万条合成数据（migrate 幂等；库不存在会自动创建）
node scripts/migrate.js
node scripts/seed.mjs          # 约 13 秒，输出 {"seed":20261225,...,"waybills":200000,...}

# 3) 起后端（8143 端口）与构建前端
node server.js --port 8143     # 健康检查 GET /api/health → {"ok":true}
npm --prefix web run build     # 产出 web/dist

# 4) 跑判分器（无人值守：自带空库重建、迁移、灌数、起服、清理）
bash verifier/run.sh
```

- `verifier/run.sh` 每次运行都会**删除并重建 `waybillkit` 库**（`DROP DATABASE ... WITH (FORCE)` → `CREATE DATABASE` → 迁移 → 灌数），保证不受上一次运行或其他实现残留索引的影响；运行期间占用 8143 端口，要求该端口空闲，并会清理自己起的服务进程。
- 连接参数可用 `PGHOST`/`PGPORT`/`PGUSER`/`PGPASSWORD`/`PGDATABASE` 覆盖（`verifier` 内部默认 127.0.0.1:5433 与 `waybillkit`）。

## 8. 验收标准映射（对应工单五条）

1. **题全**：任务说明（本文件）＋初始 workspace（`main`）＋参考解（两条路径）＋verifier（28 例）＋规避样本＋证据链齐全，`MANIFEST.sha256` 覆盖 `main` 全部受控文件（除清单自身）。
2. **独立启动、稳定复现**：全新空目录 clone → `npm ci`、`npm --prefix web ci`、迁移、两次灌数（除 `elapsed_ms` 外输出全等）、`tsc --noEmit`、`vite build`、三棵树的 verifier 台账（基线 3/25、打 `solution/optimize.patch` 28/28、打 `alt/fix.patch` 28/28）均在 EVIDENCE 留档；判分器每次从空库重建，不依赖前序状态。
3. **独立设计、覆盖正确性与性能/交互**：五组 28 例全部程序化断言——SQL 计数、计划节点与目录列序、分页逐行 oracle 对比、CSV 逐字节 oracle 对比、自报驻留内存阈值、jsdom 交互时序；正确性检查（响应字段、id 顺序、CSV 内容、错误码）与性能/交互检查（语句条数、计划、扫描行数、驻留内存、防抖/取消/虚拟窗口）并重。
4. **不完整实现与规避测试不通过；不同正确实现均通过**：`main` 25 红；`evade-1` 被计数组抓住、`evade-2` 被计划与分页组抓住、`evade-3` 仅被堆阈值 e2 抓住；`solution-ref` 与 `alt-ref` 代码路径完全不同（JOIN+游标 vs `json_agg`+`row_number`；同一套 28 例均全过）。
5. **来源与授权**：SOURCES.md 列全部依赖的锁版与许可证（MIT / Apache-2.0），代码与数据均为本题自写与公式化合成，无真实个人信息、无有效凭证、无受限素材。

## 9. 边界与修订边界

- 不考分布式/缓存层/压测 QPS；只改「单进程 Node + 单 PostgreSQL」下的 SQL 访问模式、索引、分页、导出与前端交互。
- 允许修改：`migrations/002_indexes.sql`、`src/api.ts`、`web/src/WaybillPage.tsx`（可新增内部模块，但不得改既有路由路径、响应字段名、状态码、错误码、CSV 列序与前端 DOM 契约）。
- 不允许修改：`verifier/`、`scripts/seed.mjs`、`migrations/001_waybills.sql`、`src/db.ts` 的观测层语义（`query`/`stream`/`withTransaction` 的计数口径与 `/api/__diag/*` 路由）。索引名、游标编码格式、SQL 写法、前端状态组织方式均自由。
- 性能验收以语句条数、执行计划节点/扫描行数、服务端自报驻留内存增量为准；毫秒耗时仅记录不进判定。

## 10. 与竞标承诺的偏差（如实声明，以实测台账为准）

1. **深翻页数**：竞标写「第 500 页」；实际用例按 **60 页**（`page_size=25` 连翻 1500 行，p1/p5/i5）。60 页已足以让 OFFSET 实现的扫描行数远超 60 行阈值、让键集实现保持常数扫描，同时避免 500 页 walk 把用例耗时拉长到超时边缘。
2. **耗时断言**：竞标写「翻页耗时比 OFFSET 基线下 70%」；实际**不把毫秒写进断言**（机器/缓存/负载波动会让判分不稳定），改为「首页与深页 SQL 条数一致且 ≤3」＋「`EXPLAIN ANALYZE` 扫描行数 ≤60」；实测耗时见 `evidence/bench-*.json`（一次同机实测：初始工程连翻 60 页合计 8514ms、参考解 3517ms；同机重跑数值会浮动，故仅作参考）。
3. **虚拟窗口行数**：竞标写「只渲染可视区 20±5 行」；实际断言 **10–18 行**（视口 10 行＋上下各 2 行过扫 = 14 行；参考解 14 行、第二实现 16 行，均落在区间内），并在初始与滚动到底两个位置都断言。
4. **SQL 计数措辞**：竞标写「批量 IN 取客户/线路/字典各 1 条」；实际 q2/q3/q4 断言「同一次列表请求中触及 `customers`/`lanes`/`statuses` 的语句各恰好 1 条」——JOIN 与批量 IN 都能过，只禁逐行回表；q1–q7 的阈值（列表 ≤3、详情 ≤4、统计 ≤2、导出 ≤2）与竞标一致。
5. **文件数**：竞标写「初始 24 源文件与参考解 30 源文件」；实际六个分支的工程文件均为 **24 个**（含 `.gitattributes`、`.gitignore`、`README.md`、配置与锁文件），参考解只修改 3 个文件、不新增文件；`main` 上另有 8 个判分文件与文档/证据/补丁/清单。
6. **verifier 文件数**：竞标写「verifier 5 文件 28 例」按 5 个测试文件计；连同 `harness.ts`、`global-setup.mts`、`run.sh` 共 8 个文件，均同步在六个分支上。
