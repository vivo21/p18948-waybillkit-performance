# 四轮构建轨迹（任务包如何被反馈推着长大）

本题要求「真实开发场景下、多轮反馈中持续修改并保留既有功能」。
下面按时间顺序记录任务包本身经历的四轮：每轮 = 反馈 → 决策 → 改动 → 影响。
最终数字统一以 `EVIDENCE.md` 的实测台账为准，这里只记演进逻辑。

## 第 1 轮 · 初始构建与判分口径：把「慢」变成可执行的断言

**目标**：交付一个保留模块关系、依赖、业务数据与必要服务的「React + Node 性能优化」初始工程。
20 万条合成运单（4 租户、800 客户、120 线路、16 状态、40 万条流水），四个后端接口 + 一个前端运单页，
四组缺陷按真实现场的写法埋入（`main` 分支）：列表逐行回表（77 条 SQL）、OFFSET 翻页、导出整表
`SELECT *` 后 `res.json`、前端每键请求且全量行进 DOM。

**反馈（转述）**：「性能题不能拿毫秒当判分线——同一份代码换台机器、换次缓存就红绿翻转；
索引检查不能依赖索引名；分页正确性不能只测首页；导出要验内容不能只验状态码。」

**决策与改动**：

1. **访问模式观测层**：`src/db.ts` 用 `AsyncLocalStorage` 记录每个请求经 `query()` / `stream()` /
   `withTransaction()` 发出的全部语句，`GET /api/__diag/last-sql` 回读最近一次业务请求的语句表
   （`stream` 按 1 条主查计）；`GET /api/__diag/mem` 暴露 `heapUsed`。语句计数只认这一条通道。
2. **计划判据改为节点与目录**：把接口当场发出的真实 SQL 与真实参数送进 `EXPLAIN (FORMAT JSON)`
   与 `EXPLAIN (ANALYZE, FORMAT JSON)`，只断言 `waybills` 有无 `Seq Scan`、`Limit` 之下有无 `Sort`、
   `Index Cond` 是否含 `status`/`created_at`、键集深页在 `Limit` 之下的 `Actual Rows` 是否 ≤60；
   索引列序从 `pg_index` + `pg_attribute` 查，不认索引名。
3. **分页用独立 oracle 对拍**：p2/p3 把游标翻完的 id 序列与数据库直查（`ORDER BY created_at DESC, id DESC`）
   逐项比较；为了让「同一时间戳靠 id 决胜」成为必测形态，种子脚本把 id 1–30 的 `created_at` 统一设为
   `2026-12-20T00:00:00Z`（租户 1 占 19 条）。
4. **导出用逐字节 oracle**：e1 用独立 SQL 按 `TASK.md §3` 的列序与 ISO 时间格式拼出 CSV，与响应全文
   `===` 比较；同时把空结果也输出表头、末尾单个 `\n` 写进契约。

**影响**：基线首跑 3 绿 / 25 红——绿的是 f1（挂载单次请求）、f2（空态）、p4（越界空页），
三者本来就是初始工程已有的正确行为；其余 25 例分别落在 N+1、计划、分页、导出与前端交互上。
至少先立住了「初始工程确实坏、但坏得有区分度」。

## 第 2 轮 · SQL 与索引改写：两条正确路径，三种半吊子修复

**反馈（转述）**：「AC4 要能演示『不完整实现与规避测试不通过；不同正确实现均通过』。
只给一份参考解不够——要有结构完全不同的第二实现，也要有专打单点的规避样本，证明每组断言各自有杀伤力。」

**决策与改动**：

1. **参考解 `solution-ref`**：`migrations/002_indexes.sql` 建
   `(tenant_id, created_at, id)`、`(tenant_id, status_code, created_at, id)` 与
   `waybill_events(waybill_id, seq)`；列表改为 JOIN + 独立 count，游标条件
   `(w.created_at, w.id) < ($p1::timestamptz, $p2::int)`，游标载荷为 base64url JSON 并绑定筛选指纹；
   详情两条（JOIN 主查 + 流水）；统计单条 `statuses LEFT JOIN (... GROUP BY status_code)`；
   导出用 `pg-cursor` 每批 500 行边读边写 CSV（处理 drain/error，空结果也写表头）。
2. **第二实现 `alt-ref`**：列表用 `json_agg` + `row_number()` 子查询一次成 JSON、`to_char(... AT TIME ZONE 'UTC', ...)`
   输出毫秒时间串；详情用 `json_build_object` 单条取运单与流水；统计 `statuses LEFT JOIN waybills` 单条聚合；
   导出用 `pg-cursor` 千行批、`rowMode: array` 拼接；游标是 7 元数组；前端改为 effect 驱动防抖、
   窗口 16 行。与 `solution-ref` 不共享实现路径，同样跑到 28/28。
3. **三个规避样本**：
   - `evade-1`：索引、键集游标、流式导出都保留，但列表/详情/统计改回逐行回表 → 计数与深页组判红；
   - `evade-2`：索引去掉 `id` 列、游标条件改 `created_at <= $p1`（忽略 `cursor.i`）→ 并列时间戳需要 Sort、
     翻页出现重复/超量；
   - `evade-3`：导出先 `await db.query(...)` 整表读入数组再按 500 行分块 `write` → 外壳与流式一致，
     只有堆增量能分辨。
4. **判分器对 `json_agg` 实现的两次误伤修正**：
   - 首跑 `alt-ref` 时 i2/i3 误红：`json_agg` 语句计划顶层有一个对聚合结果的 `Sort`；改为只检查
     `Limit` 节点子树里的 `Sort`（`planNodes(limit).some(isSort)`）；
   - i4 按 `from waybills` 文本挑语句时，`alt-ref` 统计语句是 `FROM statuses s LEFT JOIN waybills w`，
     命中不到；改为按 `/\bwaybills\b/` 过滤所有提及运单表的语句；
   - i6 的 `array_agg(attname)` 返回 PostgreSQL `name[]` 与 JS 字符串数组严格不相等；改为
     `array_agg(a.attname::text ORDER BY k.ord)`。

**影响**：`solution-ref`、`alt-ref` 均 28/28；`evade-1` 红 `{p1,q1,q2,q3,q4,q5,q6}`，`evade-2` 红
`{i2,i3,i5,i6,p2,p3,p5}`，三种半吊子修复各自被对应面抓住，没有「顺手全红」。

## 第 3 轮 · 前端优化与判分器收口：内存阈值、空库重建、分支同步

**反馈（转述）**：「导出堆阈值 80MB 拦不住『先整表读入再分块写出』的 evasion；而且合法流式实现
偶发采样为 0 被下限断言误杀。切分支跑判分时，旧的索引会留在库里让基线误过计划组——判分环境必须每次
从空库重建。」

**决策与改动**：

1. **前端 6 例定稿**：`f3` 断言初始与滚到底两个位置的 `data-row` 行数都在 10–18 行（视口 10 行＋上下各
   2 行过扫，参考解 14 行、第二实现 16 行）；`f4` 用假时钟验证 300ms 防抖（连改三键只发最后一次）；
   `f5` mock `fetch` 捕获 `init.signal`，验证新请求触发时旧请求 `aborted=true`、且迟到的旧响应不覆盖
   新结果；`f6` 验证滚底带 `cursor` 加载下一页并追加、`next_cursor=null` 后不再请求。
2. **e2 阈值标定**：用独立脚本对「每次新起服务进程」重复测导出 10 万行的堆增量峰值：
   参考解 9.8 / 12.6 / 10.9MB，第二实现 5.9 / 8.7 / 6.5MB，整表读入的 `evade-3` 57.7–58.5MB，
   初始工程约 122–128MB。阈值从 80MB 收紧为 **35MB**（`HEAP_LIMIT_BYTES = 35 * 1024 * 1024`），
   并去掉「增量必须 >0」的下限断言（流式实现采样时刚发生 GC 可能为 0 或负）。
3. **判分编排空库重建**：`verifier/global-setup.mts` 每次先
   `DROP DATABASE IF EXISTS waybillkit WITH (FORCE)` 再 `CREATE DATABASE`，然后迁移、灌数、起服。
   起因是复跑六分支时发现迁移是 `IF NOT EXISTS` 增量式：先跑过 `solution-ref` 再跑 `main`，
   库里残留的复合索引让没有建任何索引的 `main` 误过 i1–i6，`evade-2` 也因残留索引误过 i6。
   修正后重跑全部台账：`main` 回到 3 绿，`evade-2` 红集变为 `{i2,i3,i5,i6,p2,p3,p5}`。
4. **补丁与文档同步**：生成 `solution/optimize.patch`、`alt/fix.patch` 与三份 evasion diff，在全新
   clone 的 `main` 上验证 `git apply --check` / `git apply` / `git apply -R` 与补丁后代码树和分支一致；
   把 `verifier/` 8 个文件的每次修改都 cherry-pick 到六个分支并核对 blob 聚合哈希一致。

**影响**：九份台账定稿（六分支 + 全新 clone 的基线/参考补丁/第二实现补丁）；`main` 3/28、
`solution-ref` 28/28、`alt-ref` 28/28、`evade-1` 21/28、`evade-2` 21/28、`evade-3` 27/28（仅 e2 红，
报错 `expected 50866576 to be less than 36700160`）。判分器所有文件在六分支逐字节一致，
参考解与替代解只动 `migrations/002_indexes.sql`、`src/api.ts`、`web/src/WaybillPage.tsx`。

## 第 4 轮 · 审核反馈：把「碰运气的峰值采样」换成「自报驻留增量」

**反馈（交叉验证审核，audit_p18948_20261226.md P1）**：「evade-3 的 e2 红绿会翻转——同一棵树同机
11 跑 9 红 2 绿，绿轮规避样本 28/28 全过。外部轮询采样能否落在整表读入的高堆窗口内，取决于
undici 连接复用与事件循环调度，不是稳定判据。」审核还排除了两个假说：`before` 垃圾污染
（export.test.ts 按字母序最先执行，before≈10.7MB 干净）与采样全丢（打点 ok=57–64、err=0）。

**决策与改动**：

1. **判定改驻留内存口径**：`src/db.ts` 观测层新增 `diagState.exportHeapDelta` 并在 `/api/__diag/mem`
   响应中暴露；六个分支的导出路由在处理开始与 `res.end()` 之前各采一次 `heapUsed`——采样点处
   整表读入的实现其结果集必然仍被局部变量引用，GC 只能收走瞬时垃圾、收不走驻留结果集，
   增量因此与调度时序无关。
2. **verifier e2 重写**：删除轮询，改为读 `exportHeapDelta` 并断言 `< 35MB`；阈值不变。
3. **六分支同步与重跑**：`src/db.ts`/`verifier/export.test.ts` 六分支逐字节一致
   （verifier 聚合哈希 `55a92ea8eba0` → `50c0b2dd6bd540b6`），`src/api.ts` 按各分支实现分别插桩；
   五份补丁按原 3 文件格式重建；九份台账全部重跑。

**影响**：六分支红绿集合与修复前完全一致（main 3 绿、双参考解 28/28、evade-1 {p1,q1..q6}、
evade-2 {i2,i3,i5,i6,p2,p3,p5}、evade-3 {e2}）；e2 数值变为确定性口径——流式 ≤1.6MB、
evade-3 手动三连 57.2 / 53.9 / 52.9MB 稳定红（观测区间 47–64MB，判定不翻转）。35MB 阈值
两侧余量约 29× / 1.29×。

## 四轮不变的不变量

- 既有功能与契约从未改动：路由、筛选校验与错误码、响应字段、CSV 列序与时间格式、前端 DOM 钩子
  （`data-viewport`/`data-row`/`data-total`/`data-empty`/`role=alert`/`aria-label="搜索运单"`）在
  `main`、`solution-ref`、`alt-ref` 与三个 evasion 上保持一致。
- `verifier/` 8 个文件在六个分支逐字节一致（聚合哈希 `50c0b2dd6bd540b6`），杜绝「解题顺手改题」。
- 判分不依赖毫秒：语句条数、EXPLAIN 计划节点与扫描行数、SQL/CSV oracle 逐项对比、堆增量阈值。
- `src/db.ts` 观测层、`scripts/seed.mjs`、`migrations/001_waybills.sql` 在所有分支一字未动。
