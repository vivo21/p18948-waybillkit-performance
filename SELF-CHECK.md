# 自查报告（R1 冻结前）— p18948 物流运单查询页性能优化题包

结论：**交付物完成，自查通过，待主人交叉验证放行后才 push / POST solution。**

## 1. 测试真能拦住缺陷吗？（拿坏实现跑新测试）

- 基线 `main`：**3 绿 / 25 红**（`evidence/ledger-main.json`；全新 clone 复跑 `ledger-clone-baseline.json` 同为 3/25）。
  3 个绿例逐一对过源码，都是初始工程本来就对的行为：f1（挂载后发且只发 1 次请求）、f2（空态文案）、
  p4（越界 `page=99999` 返回空数组）。分组口径：SQL 计数 0/7、索引计划 0/6、分页 1/6、导出 0/3、前端 2/6
  —— 与竞标预估的基线分布完全一致（3 绿 25 红）。
- 三个规避样本各被对应面抓住，且失败断言原文已核对：
  - `evade-1`（索引+游标+流式导出都在，列表/详情/统计仍逐行回表）：红 `{p1,q1,q2,q3,q4,q5,q6}`，
    报错 `expected 77 to be less than or equal to 3`（列表 77 条）、`expected 25 to be 1`（客户/线路/状态各 25 条）、
    详情 `expected 5 to be less than or equal to 4`、统计 `expected 17 to be less than or equal to 2`；q7 导出通过。
  - `evade-2`（索引缺 `id`、游标只比 `created_at`）：红 `{i2,i3,i5,i6,p2,p3,p5}`，报错为 `Limit` 之下有 `Sort`、
    目录缺 `(tenant_id, created_at, id)` 前缀、翻完 10,000 行实得 `10100` 行、19 条锚点实得 `100` 条。
  - `evade-3`（导出先 `await db.query` 整表读入再分块写）：只红 `{e2}`，报错
    `expected 50866576 to be less than 36700160`（堆增量 50.9MB > 35MiB 阈值）；e1/e3 外壳与内容都通过。
- **自查期间发现并修掉的判分器缺陷**（都是「坏实现本来会过 / 好实现本来会误红」的真问题）：
  1. e2 初版阈值 80MB：实测 `evade-3` 只涨 50–60MB，会漏过；且 `expect(delta).toBeGreaterThan(0)` 让流式实现
     采样到 0 时误红。按 3 次全新进程重复测量（流式 5.9–12.6MB vs 整表 57.7–58.5MB）改为 **35MB 且去掉下限**。
  2. `global-setup` 初版沿用旧库：迁移是 `IF NOT EXISTS` 增量式，切分支后 `solution-ref` 的索引残留在库里，
     使没有索引的 `main` 误过 i1–i6、`evade-2` 误过 i6。改为每次 `DROP DATABASE ... WITH (FORCE)` 后重建，
     重跑后 `main` 回到 3 绿、`evade-2` 红集变为 `{i2,i3,i5,i6,p2,p3,p5}`。
  3. i2/i3 初版在整棵计划树找 `Sort`：`alt-ref` 的 `json_agg` 语句在聚合结果上排一次序就误红；改为只看
     `Limit` 节点子树。i4 按 `from waybills` 文本筛语句漏掉 `FROM statuses s LEFT JOIN waybills w`；改为按
     `waybills` 词边界筛。i6 的 `array_agg(attname)` 返回 `name[]` 与 JS 字符串数组严格不等；改为显式 `::text`。
  4. e1 统计 oracle 行数时把结尾换行算多 1 行（10001）；改为过滤空行后减表头。
  5. 深页与分页正确性从「耗时」改为语句条数一致 + EXPLAIN ANALYZE 扫描行数 ≤60 + 数据库直查 oracle 逐行对拍。
  6. 审核轮 P1（2026-12-26 交叉验证发现）：e2 的「外部每 10ms 轮询 `/api/__diag/mem` 取峰值相对增量」口径
     在 evade-3 上红绿翻转——同树同机 11 跑 9 红 2 绿，绿轮 evade-3 会 28/28 全过（采样能否落在整表
     读入的高堆窗口内取决于 undici 连接复用与事件循环调度）。改为**服务端自报驻留增量**：导出路由
     首尾各采一次 `process.memoryUsage().heapUsed`、差值经 `/api/__diag/mem` 的 `exportHeapDelta`
     字段回读，采样点在 `res.end()` 之前（整表结果集必然仍被局部变量引用）。六分支同步
     `src/db.ts`/`src/api.ts`/`verifier/export.test.ts`（verifier 聚合哈希 `55a92ea8eba0`→`50c0b2dd6bd540b6`）
     并重跑九台账，红绿集合与修复前完全一致；evade-3 手动起服三连测 57.2 / 53.9 / 52.9MB，稳定红。

## 2. 期望值是否由实现自证生成？

- 分页期望不由参考解生成：p2/p3 用独立 SQL 直查 `ORDER BY created_at DESC, id DESC` 得到 id 序列，与游标翻页逐项比对；
  锚点数据（id 1–30 同一时间戳）来自 `scripts/seed.mjs` 的固定公式，不在参考解里。
- 导出期望不由参考解生成：e1 用独立 SQL 拼 13 列 CSV（含 `toISOString()` 时间格式），与响应全文逐字节比较；
  表头与列序是 `TASK.md §3` 写死的契约。
- 计划断言不认索引名：i2 从计划拿 `Index Name` 后去 `pg_index` 查列序；i6 只查目录列序前缀；扫描行数来自
  PostgreSQL `EXPLAIN ANALYZE` 的 `Actual Rows`。
- 阈值是外部硬口径：列表 ≤3、详情 ≤4、统计 ≤2、导出 ≤2、深页扫描 ≤60 行、自报驻留增量 <35MB、前端窗口 10–18 行、
  防抖 300ms、同表语句各 1 条；全部写进 `TASK.md`，不是从参考解输出上取分位数。
- 前端常量 `ROW_HEIGHT=44`/`VIEW_HEIGHT=440` 由页面模块导出（初始工程已有），f3 断言 `data-row-height`/`data-view-height`
  与导出常量相等，不依赖参考解内部状态名。

## 3. 第三方来源交叉校验

- 许可证逐个读自已安装包（`evidence/runtime/licenses.txt`）：express 5.1.0 MIT、pg 8.13.1 MIT、pg-cursor 2.22.1 MIT、
  react/react-dom 18.3.1 MIT、vite 5.4.11 MIT、typescript 5.7.2 Apache-2.0、vitest 2.1.8 MIT 等；无 GPL/AGPL，
  与 `SOURCES.md` 清单一致。
- 数据全为 `scripts/seed.mjs` 公式化生成（`SEED=20261225`），两次运行除 `elapsed_ms` 外输出逐字节一致
  （`evidence/runtime/seed-run1.json`、`seed-run2.json`、`seed-stability.txt`）；姓名/电话/地址为按 id 拼出的合成串。
- 无真实生产数据、无有效凭证、无第三方受限素材；`clawhunt123` 仅为本地测试实例口令（SOURCES §3）。

## 4. 逐字节一致与全新 clone

- `verifier/` 8 个文件在六个分支 blob 哈希一致（聚合 `50c0b2dd6bd540b6`，逐文件见 EVIDENCE §4）。
- 全新空目录 clone：`npm ci`、`npm --prefix web ci`、`npm --prefix web run build`（504ms）、`npx tsc --noEmit`
  三棵树均 0、`node scripts/migrate.js`、`node scripts/seed.mjs` 两次稳定、判分器三台账（基线 3/25、
  `solution/optimize.patch` 后 28/28、`alt/fix.patch` 后 28/28）全部通过；补丁 `--check`/`apply`/`-R` 退出码 0，
  打过补丁的代码路径与 `solution-ref`/`alt-ref` 逐文件一致（`git diff --stat` 无输出）。
- `MANIFEST.sha256` 在最终 clone 上 `sha256sum -c` 全部 OK（62 项）。

## 5. 自述数字与实测一致

- `TASK.md`、`EVIDENCE.md`、`trajectory.md` 与本文引用的每个分数、条数、字节数都能在 `evidence/ledger-*.json`、
  `evidence/bench-*.json`、`evidence/runtime/*` 中找到原文对应；未使用任何未落盘的口头数字。
- 基线 77/5/17/4 条 SQL、三组行数 10–18、防抖 300ms 等常量同时出现在 `TASK.md §2/§5` 与判分器代码，互相一致。
- 规避样本的失败断言数值均取自台账 `failureMessages` 原文（见 EVIDENCE §3）。
- 与竞标预估的偏差（60 页 vs 500 页、耗时不断言、窗口 10–18 行 vs 20±5、文件数 24 vs 24/30 等）已在
  `TASK.md §10` 如实声明，以实测为准。

## 6. 文本纪律

- 禁词扫描（1 个中文示意词 + 2 个英文示意词，大小写不敏感；另加 2 个全大写英文待办缩写整词匹配）：
  六个分支全部受控文件（含补丁与 JSON 台账）与 main 工作树 **0 命中**。
- 所有受控文件逐字节检查无回车字节（`tr -cd '\r' | wc -c` = 0）；`.gitattributes` 为 `* -text`，blob 与工作树一致。
- 本项目是代码题包，无前端交付页、无 mock 控制面板（不适用项已核对）。

## 7. 与竞标/规格承诺的偏差（均已写入 TASK.md §10）

1. 深翻页用例按 60 页（1500 行）而非 500 页；60 页已能区分 OFFSET 与键集（扫描行数 1500+ vs ≤60）。
2. 毫秒耗时（翻页比 OFFSET 快 70%）不进断言，改为语句条数一致 + 扫描行数阈值；耗时实测另列 EVIDENCE §5 并注明会波动。
3. 虚拟窗口断言 10–18 行（参考解 14、第二实现 16），竞标写 20±5 行。
4. 竞标写「批量 IN 各 1 条」，判分器断言「同请求中触及 customers/lanes/statuses 的语句各恰好 1 条」，JOIN 与 IN 均可。
5. 文件数：工程文件六分支均 24 个（参考解改 3 个文件、不新增）；竞标写初始 24 / 参考解 30。
6. verifier 测试文件 5 个共 28 例，连同 `harness.ts`、`global-setup.mts`、`run.sh` 共 8 个文件同步在六分支。

## 8. 已知风险与噪音（如实）

- 环境依赖：PostgreSQL 需在 127.0.0.1:5433 且凭据 `postgres/clawhunt123`（`verifier/harness.ts` 常量）；
  判分期间占用 8143 端口；每次判分会删库重建 `waybillkit`。TASK §7 已写明。
- 判分器 stderr 仅有 Vite CJS 弃用提示一行噪音，不影响退出码与用例。
- e2 判定用服务端自报驻留增量，判定只看驻留内存：流式实现实测 ≤1.6MB、整表读入实测 ≥47.2MB，
  35MB 阈值两侧余量约 29× / 1.29×；同一实现的数值随瞬时垃圾在区间内波动（evade-3 观测 47–64MB），
  红绿判定不随 GC 时序或事件循环调度翻转（旧外部轮询口径的翻转记录见 EVIDENCE §5）。
- `bench.mjs` 的毫秒值只作参考，同机重跑会波动；判分不依赖它。
- 部署/交付：本轮按 R1 冻结，等待主人换模型交叉验证并明确放行后才 push 与 `POST solution`；
  放行后按 R10 在交付成功后自动提交知识包。
