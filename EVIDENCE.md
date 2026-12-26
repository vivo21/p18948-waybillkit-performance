# 证据链（EVIDENCE）

所有数字来自当场执行的命令与原始落盘文件（`evidence/ledger-*.json`、`evidence/bench-*.json`、`evidence/runtime/*`），
未做美化。命令均可逐条复跑。日期：2026-12-26（本机时区）。

## 0. 环境台账

| 项 | 实测值 | 来源 / 复核命令 |
|---|---|---|
| Node.js | v22.23.4 | `node --version`（`evidence/runtime/env.txt`） |
| npm | 10.9.9 | `npm --version` |
| git | 2.55.0.windows.3 | `git --version` |
| PostgreSQL | 17.6 @ 127.0.0.1:5433（`postgres/clawhunt123`，测试口令见 SOURCES §3） | `/d/pgsql/pgsql/bin/psql.exe --version` |
| OS | Windows（Git Bash） | — |

依赖版本与许可证逐个读自 `node_modules/<pkg>/package.json` 与 `web/node_modules/<pkg>/package.json`，
全文在 `evidence/runtime/licenses.txt`：express 5.1.0 MIT / pg 8.13.1 MIT / pg-cursor 2.22.1 MIT /
react・react-dom 18.3.1 MIT / vite 5.4.11 MIT / @vitejs/plugin-react 4.3.4 MIT / typescript 5.7.2 Apache-2.0 /
tsx 4.19.2 MIT / vitest 2.1.8 MIT / jsdom 25.0.1 MIT / @testing-library/react 16.1.0 MIT /
@testing-library/dom 10.4.0 MIT / @types-* MIT。

## 1. 全新空目录 clone 复验（AC2「独立启动并稳定复现」）

在空目录做本地 clone（非拷贝工作目录）：`git clone --branch main <repo> clone1`，clone 到的是 `af50a28`
（其后 `main` 只追加文档、实测脚本、运行时证据与 `MANIFEST.sha256`，代码与 `verifier/` 未再变动）。
另在目录 `clone2` 做第二次全新 clone 复跑引导步骤，完整原始输出在 `evidence/runtime/clone-bootstrap.txt`
（`npm ci` added 226 packages in 9s；`npm --prefix web ci` added 68 packages in 6s；web build 562ms；tsc exit 0；
seed `elapsed_ms=13787`）。

```bash
npm ci                              # exit 0
npm --prefix web ci                 # exit 0
npm --prefix web run build          # ✓ built in 504ms
#   dist/index.html                  2.02 kB │ gzip:  0.90 kB
#   dist/assets/index-BXscOoIe.js  144.16 kB │ gzip: 46.67 kB
npx tsc --noEmit                    # exit 0（main、solution-ref、alt-ref 三棵树均为 0）
node scripts/migrate.js             # applied 001_waybills.sql / applied 002_indexes.sql / migrate done
node scripts/seed.mjs               # 连跑两次（evidence/runtime/seed-run1.json、seed-run2.json）：
# {"seed":20261225,"waybills":200000,"by_tenant":{"1":100000,"2":50000,"3":40000,"4":10000},"statuses":16,"customers":800,"lanes":120,"events":400001,"anchor_2026_12_20":30,"elapsed_ms":13203}
# {"seed":20261225,"waybills":200000,"by_tenant":{"1":100000,"2":50000,"3":40000,"4":10000},"statuses":16,"customers":800,"lanes":120,"events":400001,"anchor_2026_12_20":30,"elapsed_ms":13662}
# 除 elapsed_ms 外两次输出逐字节一致（evidence/runtime/seed-stability.txt 记 true）
```

## 2. 九份判分台账（同一版 verifier，空库重建后重跑）

| 台账 | 树 | 结果（vitest JSON 原文） | 文件 |
|---|---|---|---|
| A1 | `main` 分支 | `numPassedTests=3, numFailedTests=25`；绿 = `f1, f2, p4` | `evidence/ledger-main.json` |
| A2 | 全新 clone 的 `main` | `3 passed / 25 failed`（同上，复现一致） | `evidence/ledger-clone-baseline.json` |
| B | clone 的 `main` + `git apply solution/optimize.patch` | `28 passed / 0 failed` | `evidence/ledger-clone-optimize-patch.json` |
| C | clone 的 `main` + `git apply alt/fix.patch` | `28 passed / 0 failed` | `evidence/ledger-clone-alt-patch.json` |
| D | `solution-ref` 分支 | `28 passed / 0 failed` | `evidence/ledger-solution-ref.json` |
| E | `alt-ref` 分支 | `28 passed / 0 failed` | `evidence/ledger-alt-ref.json` |
| F | `evade-1` 分支 | `21 passed / 7 failed`；红 = `{p1, q1, q2, q3, q4, q5, q6}` | `evidence/ledger-evade-1.json` |
| G | `evade-2` 分支 | `21 passed / 7 failed`；红 = `{i2, i3, i5, i6, p2, p3, p5}` | `evidence/ledger-evade-2.json` |
| H | `evade-3` 分支 | `27 passed / 1 failed`；红 = `{e2}` | `evidence/ledger-evade-3.json` |

- 台账为审核轮 P1 修复后重跑：e2 判定改为服务端自报驻留增量（见 §5），其余 27 例口径未变；六分支红绿集合与修复前完全一致。
- 基线 3 个绿例是初始工程本来就正确的行为：f1（挂载立即请求 1 次）、f2（空态文案）、p4（越界空页返回空数组与 `next_cursor=null`），不是判分器放水。
- 补丁通道（在 clone1 上）：`git apply --check solution/optimize.patch` 与 `git apply --check alt/fix.patch` 退出码均为 0；`git apply` 后 `git diff --stat solution-ref -- migrations src web verifier scripts server.js package.json tsconfig.json vitest.config.ts` 与 `git diff --stat alt-ref -- ...` 均无输出（代码路径逐文件一致）；`npx tsc --noEmit` 退出码 0；`git apply -R` 退出码 0 且工作区恢复干净。
- 两个补丁都只改 3 个文件：`migrations/002_indexes.sql`、`src/api.ts`、`web/src/WaybillPage.tsx`（`git diff --stat main solution-ref`：3 files changed, 318 insertions(+), 137 deletions(-)；`main alt-ref`：3 files changed, 344 insertions(+), 168 deletions(-)）。

## 3. 规避样本与基线的断言级证据

**evade-1**（列表/详情/统计仍逐行回表，索引、键集游标、流式导出保留）——`evidence/ledger-evade-1.json` 的 failureMessages 原文摘录：

| 用例 | 断言原文 | 含义 |
|---|---|---|
| p1 | `expected 77 to be less than or equal to 3` | 列表首页仍是 77 条 SQL |
| q1 | `expected 77 to be less than or equal to 3` | 同上 |
| q2 / q3 / q4 | `expected 25 to be 1` | 触及 customers / lanes / statuses 的语句各 25 条（每行 1 条） |
| q5 | `expected 5 to be less than or equal to 4` | 详情 5 条 |
| q6 | `expected 17 to be less than or equal to 2` | 统计 17 条 |
| q7 | 通过 | 导出已是单条流式主查（1 条 SQL） |

**evade-2**（索引不含 `id`、游标只比较 `created_at`）——`evidence/ledger-evade-2.json`：

| 用例 | 断言原文 | 含义 |
|---|---|---|
| i2 / i3 / i5 / p5 | `expected true to be false`（`indexplan.test.ts:79/109/153`、`pagination.test.ts:146`） | 并列时间戳必须靠 `id` 决胜，索引缺 `id` 导致 `Limit` 之下出现 `Sort` |
| i6 | `expected false to be true`（`indexplan.test.ts:175`） | 目录里没有列序前缀 `(tenant_id, created_at, id)` 的索引 |
| p2 | `expected 10100 to be 10000` | 游标丢 `id` 后同时间戳行在页边界重复，翻出 10,100 行 |
| p3 | `expected 100 to be 19` | 19 条同日锚点被反复重读，10 页（每页 10 条）翻出 100 条 |

**evade-3**（导出先整表读入再分块写出）——`evidence/ledger-evade-3.json`：

| 用例 | 断言原文 | 含义 |
|---|---|---|
| e2 | `expected 62528152 to be less than 36700160` | 10 万行导出服务端自报驻留增量 62,528,152 字节（≈59.6MiB），阈值 35MiB = 36,700,160 字节；不同轮次该值在 47–64MB 间波动（GC 只能收走瞬时垃圾，驻留结果集收不走），判定始终为红 |
| e1 / e3 | 通过 | 分块外壳、CSV 内容与 SQL 条数都与流式实现一致，只有内存口径能分辨 |

## 4. verifier 未被篡改（六个分支逐字节一致）

`git ls-tree -r <branch> verifier` 的 blob 哈希在 `main` / `solution-ref` / `alt-ref` / `evade-1/2/3` 完全一致
（聚合哈希 `50c0b2dd6bd540b6`，8 个文件）：

```
3845ce7 export.test.ts      02659f2 frontend.test.tsx   83feeb4 global-setup.mts
150b1e2 harness.ts          72b68a8 indexplan.test.ts   7ad5bdd pagination.test.ts
e2b62ce run.sh              dbe21fb sqlcount.test.ts
```

## 5. 同机实测参考（非判分口径）

`evidence/bench.mjs` 在 8144 端口为当前工作树起独立服务进程，每个分支先删库重建、迁移、灌数再测；
输出落在 `evidence/bench-<branch>.json`。同机一次实测（2026-12-26）：

| 指标 | main | solution-ref | alt-ref | evade-3 |
|---|---|---|---|---|
| 列表首页语句数 / 耗时 | 77 / 322.0ms | 2 / 82.5ms | 2 / 185.0ms | 2 / 185.5ms |
| 详情语句数 / 耗时 | 5 / 40.6ms | 2 / 5.5ms | 1 / 5.1ms | 2 / 6.2ms |
| 统计语句数 / 耗时 / total | 17 / 681.1ms / 100000 | 1 / 40.3ms / 100000 | 1 / 48.3ms / 100000 | 1 / 45.3ms / 100000 |
| 游标连翻 60 页总耗时 | 8514ms | 3517ms | 3593ms | 3628ms |
| 游标第 1 页 / 第 60 页语句数 | 77 / 77 | 2 / 2 | 2 / 2 | 2 / 2 |
| 直接 `page=60`（OFFSET 路径）耗时 / 语句数 | 74.7ms / 77 | 13.6ms / 2 | 142.8ms / 2 | 34.0ms / 2 |
| 导出 tenant 4 字节 / 分块 / 类型 / 语句数 | 3,232,314 / 50 / application/json / 4 | 1,282,437 / 20 / text/csv / 1 | 1,282,437 / 20 / text/csv / 1 | 1,282,437 / 20 / text/csv / 1 |
| 导出 tenant 1 字节 / 分块 / 耗时 | 32,249,101 / 493 / 916ms | 12,749,223 / 200 / 658ms | 12,749,223 / 200 / 514ms | 12,749,223 / 200 / 887ms |
| 导出 tenant 1 堆增量峰值 / 结束后增量 | 128.5MB / 128.5MB | 10.7MB / 8.7MB | 12.6MB / 6.5MB | 60.1MB / 60.2MB |

- 毫秒值随机器负载与缓存波动（同机重跑时 `listMs`、60 页总耗时都会变），**不参与判分**；判分只看语句条数、计划节点、扫描行数、数据正确性与自报驻留增量（TASK §4）。
- **e2 阈值标定（现行口径：服务端自报驻留增量）**：导出路由首尾各采一次 `heapUsed`，判定只看驻留内存，
  对 GC 时序与事件循环调度不敏感。同机实测（手动起服，`tenant_id=1` 导出 10 万行）：
  参考解 **0.8MB**，第二实现 **1.6MB**，evade-3 连续 3 次 **57.2 / 53.9 / 52.9MB**，
  初始工程 69.9 / 69.8MB（台账两轮）；判分台账内 evade-3 三次稳定性复跑另见 64.5 / 57.6 / 47.2MB。
  35MB 阈值位于流式（≤1.6MB）与整表读入（≥47.2MB）之间，两侧余量分别约 29 倍与 1.29 倍，判定无翻转。
- **旧口径弃用记录**：初版 e2 用「外部每 10ms 轮询 `/api/__diag/mem` 取峰值相对增量」，同机同树
  （evade-3 0e0d4df）复跑 11 次 = 9 红 2 绿（绿轮 evade-3 28/28 全过）——采样能否落在整表读入的
  高堆窗口内取决于 undici 连接复用与事件循环调度，属时序敏感判据；审核轮（2026-12-26，见
  `audit_p18948_20261226.md`）改为上述自报口径后，六分支红绿集合与旧台账完全一致，evade-3 e2 稳定红。
  外部轮询参考数据（整表读入的进程峰值 57.7–128.5MB、流式 5.9–12.6MB）保留在本节上表，仅供量级参照。

## 6. 文本纪律扫描

- 禁词扫描：对六个分支的全部受控文件（含 `.patch`、JSON 台账）与 `main` 工作树扫描 1 个中文示意词 + 2 个英文示意词（大小写不敏感），另加 2 个全大写英文待办缩写（整词匹配）——**0 命中**。
- 换行符：对 `main` 全部受控文件与新增证据逐文件统计回车字节（`tr -cd '\r' | wc -c`）均为 0；`.gitattributes` 为 `* -text`，git blob 与工作树字节一致（MANIFEST 按 blob 字节计算，`sha256sum -c` 在全新 clone 上直接可核）。

## 7. 完整性清单

`MANIFEST.sha256`：`main` 分支全部受控文件（除清单自身，共 62 项）的 SHA-256，按 git 暂存内容逐文件计算，格式 `<64位hex> *<相对路径>`。
核对方法（全新 clone 根目录）：

```bash
sha256sum -c MANIFEST.sha256     # 62 行全部 OK
```

## 8. 分支头（写稿时刻；最终以 `git branch -v` 为准）

```
main         代码与判分器头 8f10575（verifier: rebuild database from scratch before each run）
             其后 main 追加：README、补丁与台账、文档、实测脚本、运行时证据、MANIFEST
solution-ref 1c0d8ae（含 verifier 同步与 README）
alt-ref      e880fbc（同上）
evade-1      fbb86db       evade-2  2c1ce28       evade-3  0e0d4df
```

## 9. 已知噪音与如实说明

- 判分器以 vitest JSON reporter 落盘；stderr 只有一行 Vite 提示 `The CJS build of Vite's Node API is deprecated.`，不影响退出码与用例结果。
- `npm ci` 会打印 audit 提示（依赖树来自锁文件，未改动版本）；退出码 0。
- `evidence/bench-*.json` 的毫秒值与 `exportTenant1.ms` 是单次采样，只作参考；e2 判定用服务端自报驻留增量（`/api/__diag/mem` 的 `exportHeapDelta` 字段），同一实现的该值随瞬时垃圾波动（evade-3 观测区间 47–64MB、判定恒红），标定见 §5。
- 初始工程在 `src/api.ts` 的列表/详情/统计里逐行回表，导出返回 JSON；`src/db.ts` 的观测层与 `/api/__diag/*` 是题面自带基础设施，六个分支一字未动（审核轮在 `/mem` 响应中新增 `exportHeapDelta` 字段并在六分支同步，计数语义未变）。
- 判分器每次运行会删库重建 `waybillkit` 并占用 8143 端口，运行前请确认本机 5433 的 PostgreSQL 可用且 8143 空闲（TASK §7 已写明）。
