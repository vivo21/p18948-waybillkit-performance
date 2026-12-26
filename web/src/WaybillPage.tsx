import { useCallback, useEffect, useState } from "react";

export interface WaybillItem {
  id: number;
  waybill_no: string;
  tenant_id: number;
  status_code: string;
  status_label: string;
  consignee_name: string;
  consignee_phone: string;
  customer_id: number;
  customer_name: string;
  lane_id: number;
  lane_code: string;
  origin: string;
  dest: string;
  weight_g: number;
  freight_cents: number;
  created_at: string;
}

export interface WaybillListResponse {
  items: WaybillItem[];
  total: number;
  page: number;
  page_size: number;
  next_cursor: string | null;
}

export interface WaybillPageProps {
  fetchImpl?: typeof fetch;
  apiBase?: string;
  tenantId?: number;
  pageSize?: number;
}

export const ROW_HEIGHT = 44;
export const VIEW_HEIGHT = 440;

export function WaybillPage({
  fetchImpl,
  apiBase = "",
  tenantId = 1,
  pageSize = 50,
}: WaybillPageProps) {
  const f = fetchImpl ?? fetch;
  const [items, setItems] = useState<WaybillItem[]>([]);
  const [total, setTotal] = useState(0);
  const [keyword, setKeyword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (q: string) => {
      setLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams({
          tenant_id: String(tenantId),
          page: "1",
          page_size: String(pageSize),
        });
        if (q) params.set("q", q);
        const res = await f(`${apiBase}/api/waybills?${params.toString()}`);
        if (!res.ok) throw new Error("bad status " + res.status);
        const body = (await res.json()) as WaybillListResponse;
        setItems(body.items ?? []);
        setTotal(body.total ?? 0);
      } catch {
        setError("运单列表加载失败，请稍后重试");
      } finally {
        setLoading(false);
      }
    },
    [apiBase, f, tenantId, pageSize]
  );

  useEffect(() => {
    void load("");
  }, [load]);

  return (
    <div className="waybill-page">
      <h1>运单查询</h1>
      <div className="toolbar">
        <input
          aria-label="搜索运单"
          value={keyword}
          onChange={(e) => {
            const v = e.target.value;
            setKeyword(v);
            void load(v);
          }}
        />
        <span data-total>共 {total} 条</span>
        {loading ? <span data-loading>加载中…</span> : null}
      </div>
      {error ? <div role="alert">{error}</div> : null}
      <div
        data-viewport
        data-row-height={ROW_HEIGHT}
        data-view-height={VIEW_HEIGHT}
        style={{ height: VIEW_HEIGHT }}
      >
        {items.length === 0 && !loading ? (
          <div data-empty>没有匹配的运单</div>
        ) : (
          items.map((it) => (
            <div key={it.id} data-row style={{ height: ROW_HEIGHT }}>
              <span className="wb-no">{it.waybill_no}</span>
              <span className="wb-status">{it.status_label}</span>
              <span className="wb-consignee">{it.consignee_name}</span>
              <span className="wb-customer">{it.customer_name}</span>
              <span className="wb-lane">
                {it.lane_code} {it.origin}→{it.dest}
              </span>
              <span className="wb-freight">¥{(it.freight_cents / 100).toFixed(2)}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
