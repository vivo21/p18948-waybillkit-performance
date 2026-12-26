// 合成数据灌入：SEED=20261225，20 万运单 / 800 客户 / 120 线路 / 16 状态字典 / 40 万状态流水。
// 全部公式化生成（无随机库），两次运行结果逐行一致；锚点：id 1-30 的 created_at 固定为
// 2026-12-20T00:00:00Z，其余 199,970 条严格早于该时刻（分布在前 90 天内）。
// 用法：node scripts/seed.mjs
import pg from "pg";

const SEED = 20261225;
const N = 200000;
const BASE_MS = Date.parse("2026-12-20T00:00:00Z");
const HOST = process.env.PGHOST || "127.0.0.1";
const PORT = Number(process.env.PGPORT || 5433);
const USER = process.env.PGUSER || "postgres";
const PASSWORD = process.env.PGPASSWORD || "clawhunt123";
const DB = process.env.PGDATABASE || "waybillkit";

// ---------- 确定性原语 ----------
function hash(i) {
  // 32 位混合（xorshift 乘法），同一 id 恒定
  let x = (i ^ 0x9e3779b9) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 2246822519) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 3266489917) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
}

// 16 个状态字典（sort_no 升序即接口回显顺序），权重合计 1000
const STATUSES = [
  ["created", "已下单", 1, 20],
  ["picked_up", "已揽收", 2, 70],
  ["in_transit", "运输中", 3, 260],
  ["transfer", "中转中", 4, 90],
  ["arrived", "已到达", 5, 80],
  ["out_for_delivery", "派送中", 6, 100],
  ["delivered", "已签收", 7, 190],
  ["delayed", "延误", 8, 50],
  ["held", "滞留", 9, 20],
  ["customs", "清关中", 10, 20],
  ["exception", "异常", 11, 30],
  ["damaged", "破损", 12, 10],
  ["lost", "遗失", 13, 5],
  ["returned", "退回中", 14, 20],
  ["returned_done", "已退回", 15, 15],
  ["cancelled", "已取消", 16, 20],
];
const CUM = [];
{
  let acc = 0;
  for (const [, , , w] of STATUSES) {
    acc += w;
    CUM.push(acc);
  }
}
if (CUM[CUM.length - 1] !== 1000) throw new Error("状态权重合计必须为 1000");

function statusOf(id) {
  const r = hash(id) % 1000;
  for (let k = 0; k < CUM.length; k++) if (r < CUM[k]) return STATUSES[k][0];
  return STATUSES[STATUSES.length - 1][0];
}

// 租户：id % 20 → 0-9:1(10 万) / 10-14:2(5 万) / 15-18:3(4 万) / 19:4(1 万)
function tenantOf(id) {
  const r = id % 20;
  if (r < 10) return 1;
  if (r < 15) return 2;
  if (r < 19) return 3;
  return 4;
}
// 客户与线路按租户分段（各租户的运单只引用本租户的客户/线路）
const CUST_SEG = { 1: [1, 400], 2: [401, 150], 3: [551, 150], 4: [701, 100] };
const LANE_SEG = { 1: [1, 50], 2: [51, 25], 3: [76, 30], 4: [106, 15] };

const CITIES = [
  "北京市", "上海市", "广州市", "深圳市", "杭州市", "南京市", "成都市", "武汉市",
  "西安市", "重庆市", "天津市", "苏州市", "郑州市", "长沙市", "青岛市", "宁波市",
  "厦门市", "合肥市", "济南市", "沈阳市", "大连市", "福州市", "昆明市", "哈尔滨市",
];
const SURNAMES = "赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜戚谢邹喻柏水窦章云苏潘葛奚范彭郎".split("");
const GIVENS = "伟芳娜敏静丽强磊军洋勇艳杰娟涛明超秀霞平刚桂英华建国文博思远雨桐子涵欣怡浩然梓轩诗涵家豪".split("");
const STREETS = ["东风", "和平", "解放", "中山", "建设", "人民", "文化", "振兴", "光明", "长青", "滨江", "园区", "科技", "银河", "幸福", "前进"];
const EVENT_TYPES = ["pickup", "transit", "arrival", "deliver", "exception", "hold"];

function personName(id) {
  const s = SURNAMES[(id * 7) % SURNAMES.length];
  const g1 = GIVENS[(id * 11) % GIVENS.length];
  const g2 = GIVENS[(id * 13 + 5) % GIVENS.length];
  return s + g1 + g2;
}
function phoneOf(id, salt) {
  const prefixes = ["138", "139", "150", "151", "186", "187", "188", "189"];
  const p = prefixes[(id + salt) % prefixes.length];
  const tail = String((hash(id + salt) % 100000000)).padStart(8, "0");
  return p + tail;
}
function cityOf(id, salt) {
  return CITIES[(id * 5 + salt) % CITIES.length];
}

function buildStatuses() {
  return STATUSES.map(([code, label, sort_no]) => [code, label, sort_no]);
}
function buildCustomers() {
  const rows = [];
  for (const t of [1, 2, 3, 4]) {
    const [base, cnt] = CUST_SEG[t];
    for (let k = 0; k < cnt; k++) {
      const id = base + k;
      rows.push([id, t, personName(id + 100), phoneOf(id, 3), cityOf(id, 2)]);
    }
  }
  return rows;
}
function buildLanes() {
  const rows = [];
  for (const t of [1, 2, 3, 4]) {
    const [base, cnt] = LANE_SEG[t];
    for (let k = 0; k < cnt; k++) {
      const id = base + k;
      rows.push([id, t, "LN" + String(id).padStart(3, "0"), cityOf(id, 0), cityOf(id, 11)]);
    }
  }
  return rows;
}

function waybillRow(id) {
  const t = tenantOf(id);
  const [cbase, ccnt] = CUST_SEG[t];
  const [lbase, lcnt] = LANE_SEG[t];
  const customerId = cbase + ((id * 37) % ccnt);
  const laneId = lbase + ((id * 13) % lcnt);
  const createdAtMs = id <= 30 ? BASE_MS : BASE_MS - (1 + ((id * 7919) % 7775999)) * 1000;
  const city = cityOf(id, 4);
  return [
    id,
    t,
    "WB" + String(id).padStart(8, "0"),
    customerId,
    laneId,
    statusOf(id),
    personName(id + 5000),
    phoneOf(id, 5),
    city + "模拟区" + STREETS[(id * 17) % STREETS.length] + "路" + String(((id * 31) % 900) + 100) + "号",
    500 + ((id * 97) % 29500),
    800 + ((id * 53) % 19600),
    new Date(createdAtMs),
    new Date(createdAtMs + ((id % 48) + 1) * 3600 * 1000),
  ];
}

async function insertRows(client, table, cols, rows) {
  if (rows.length === 0) return;
  const colSql = cols.join(",");
  const params = [];
  const tuples = rows
    .map((r) => "(" + cols.map((_, j) => { params.push(r[j]); return "$" + params.length; }).join(",") + ")")
    .join(",");
  await client.query(`INSERT INTO ${table} (${colSql}) VALUES ${tuples}`, params);
}

async function main() {
  const t0 = Date.now();
  const client = new pg.Client({ host: HOST, port: PORT, user: USER, password: PASSWORD, database: DB });
  await client.connect();
  await client.query("TRUNCATE waybill_events, waybills, lanes, customers, statuses RESTART IDENTITY");

  await insertRows(client, "statuses", ["code", "label", "sort_no"], buildStatuses());
  await insertRows(client, "customers", ["id", "tenant_id", "name", "phone", "city"], buildCustomers());
  await insertRows(client, "lanes", ["id", "tenant_id", "code", "origin", "dest"], buildLanes());

  const WB_COLS = [
    "id", "tenant_id", "waybill_no", "customer_id", "lane_id", "status_code",
    "consignee_name", "consignee_phone", "address", "weight_g", "freight_cents", "created_at", "updated_at",
  ];
  const EV_COLS = ["waybill_id", "seq", "event_type", "location", "note", "happened_at"];

  let eventCount = 0;
  const laneCity = new Map();
  for (const row of buildLanes()) laneCity.set(row[0], [row[3], row[4]]);

  const CHUNK = 1000;
  for (let start = 1; start <= N; start += CHUNK) {
    const wbRows = [];
    const evRows = [];
    for (let id = start; id < start + CHUNK && id <= N; id++) {
      const w = waybillRow(id);
      wbRows.push(w);
      const laneId = w[4];
      const [origin, dest] = laneCity.get(laneId);
      const createdAtMs = w[11].getTime();
      const cnt = 1 + (id % 3);
      for (let seq = 1; seq <= cnt; seq++) {
        evRows.push([
          id,
          seq,
          EVENT_TYPES[(hash(id) + seq) % EVENT_TYPES.length],
          seq % 2 === 1 ? origin : dest,
          "扫描记录" + seq + "号",
          new Date(createdAtMs + seq * 3600 * 1000),
        ]);
      }
    }
    await insertRows(client, "waybills", WB_COLS, wbRows);
    await insertRows(client, "waybill_events", EV_COLS, evRows);
    eventCount += evRows.length;
  }

  await client.query("ANALYZE statuses");
  await client.query("ANALYZE customers");
  await client.query("ANALYZE lanes");
  await client.query("ANALYZE waybills");
  await client.query("ANALYZE waybill_events");

  const summary = await client.query(
    "SELECT tenant_id, count(*)::int AS cnt FROM waybills GROUP BY tenant_id ORDER BY tenant_id"
  );
  const anchor = await client.query(
    "SELECT count(*)::int AS cnt FROM waybills WHERE created_at >= $1 AND created_at < $2",
    [new Date(BASE_MS), new Date(BASE_MS + 86400000)]
  );
  const evTotal = await client.query("SELECT count(*)::int AS cnt FROM waybill_events");
  await client.end();
  console.log(
    JSON.stringify({
      seed: SEED,
      waybills: N,
      by_tenant: Object.fromEntries(summary.rows.map((r) => [String(r.tenant_id), r.cnt])),
      statuses: STATUSES.length,
      customers: 800,
      lanes: 120,
      events: evTotal.rows[0].cnt,
      anchor_2026_12_20: anchor.rows[0].cnt,
      elapsed_ms: Date.now() - t0,
    })
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
