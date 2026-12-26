import { useCallback, useEffect, useRef, useState } from "react";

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
const OVERSCAN = 2;
const DEBOUNCE_MS = 300;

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
  const [scrollTop, setScrollTop] = useState(0);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const moreAbortRef = useRef<AbortController | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seqRef = useRef(0);
  const loadingMoreRef = useRef(false);
  // 游标与发起它时的检索词绑定：翻页请求沿用同一筛选，避免 cursor_filter_mismatch
  const cursorRef = useRef<{ cursor: string; q: string } | null>(null);

  const runQuery = useCallback(
    async (q: string) => {
      abortRef.current?.abort();
      moreAbortRef.current?.abort();
      loadingMoreRef.current = false;
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      const seq = ++seqRef.current;
      setLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams({
          tenant_id: String(tenantId),
          page: "1",
          page_size: String(pageSize),
        });
        if (q) params.set("q", q);
        const res = await f(`${apiBase}/api/waybills?${params.toString()}`, { signal: ctrl.signal });
        if (!res.ok) throw new Error("bad status " + res.status);
        const body = (await res.json()) as WaybillListResponse;
        if (seq !== seqRef.current) return;
        setItems(body.items ?? []);
        setTotal(body.total ?? 0);
        cursorRef.current = body.next_cursor ? { cursor: body.next_cursor, q } : null;
        setScrollTop(0);
        if (viewportRef.current) viewportRef.current.scrollTop = 0;
      } catch (e) {
        if ((e as { name?: string } | null)?.name === "AbortError") return;
        if (seq === seqRef.current) {
          setItems([]);
          setTotal(0);
          cursorRef.current = null;
          setError("运单列表加载失败，请稍后重试");
        }
      } finally {
        if (seq === seqRef.current) setLoading(false);
      }
    },
    [apiBase, f, tenantId, pageSize]
  );

  useEffect(() => {
    void runQuery("");
    return () => {
      abortRef.current?.abort();
      moreAbortRef.current?.abort();
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [runQuery]);

  const loadMore = useCallback(async () => {
    const cur = cursorRef.current;
    if (!cur || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    const seq = seqRef.current;
    const ctrl = new AbortController();
    moreAbortRef.current = ctrl;
    try {
      const params = new URLSearchParams({
        tenant_id: String(tenantId),
        page_size: String(pageSize),
        cursor: cur.cursor,
      });
      if (cur.q) params.set("q", cur.q);
      const res = await f(`${apiBase}/api/waybills?${params.toString()}`, { signal: ctrl.signal });
      if (!res.ok) throw new Error("bad status " + res.status);
      const body = (await res.json()) as WaybillListResponse;
      if (seq !== seqRef.current) return;
      setItems((prev) => [...prev, ...(body.items ?? [])]);
      cursorRef.current = body.next_cursor ? { cursor: body.next_cursor, q: cur.q } : null;
    } catch (e) {
      if ((e as { name?: string } | null)?.name === "AbortError") return;
      // 翻页失败保留已加载内容，下次滚到底再重试
    } finally {
      if (seq === seqRef.current) loadingMoreRef.current = false;
    }
  }, [apiBase, f, tenantId, pageSize]);

  function onKeywordChange(v: string) {
    setKeyword(v);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      debounceRef.current = null;
      void runQuery(v);
    }, DEBOUNCE_MS);
  }

  const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const windowSize = Math.ceil(VIEW_HEIGHT / ROW_HEIGHT) + OVERSCAN * 2;
  const end = Math.min(items.length, start + windowSize);
  const visible = items.slice(start, end);
  const totalHeight = items.length * ROW_HEIGHT;

  function onScroll(e: React.UIEvent<HTMLDivElement>) {
    const el = e.currentTarget;
    setScrollTop(el.scrollTop);
    if (el.scrollTop + VIEW_HEIGHT >= items.length * ROW_HEIGHT - ROW_HEIGHT) {
      void loadMore();
    }
  }

  return (
    <div className="waybill-page">
      <h1>运单查询</h1>
      <div className="toolbar">
        <input
          aria-label="搜索运单"
          value={keyword}
          onChange={(e) => onKeywordChange(e.target.value)}
        />
        <span data-total>共 {total} 条</span>
        {loading ? <span data-loading>加载中…</span> : null}
      </div>
      {error ? <div role="alert">{error}</div> : null}
      <div
        ref={viewportRef}
        data-viewport
        data-row-height={ROW_HEIGHT}
        data-view-height={VIEW_HEIGHT}
        onScroll={onScroll}
        style={{ height: VIEW_HEIGHT }}
      >
        {items.length === 0 && !loading ? (
          <div data-empty>没有匹配的运单</div>
        ) : (
          <div style={{ position: "relative", height: totalHeight }}>
            {visible.map((it, k) => (
              <div
                key={it.id}
                data-row
                style={{
                  position: "absolute",
                  top: (start + k) * ROW_HEIGHT,
                  left: 0,
                  right: 0,
                  height: ROW_HEIGHT,
                  padding: "0 12px",
                  display: "flex",
                  alignItems: "center",
                  gap: 12,
                  borderBottom: "1px solid #f0f1f2",
                  boxSizing: "border-box",
                  fontSize: 13,
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                }}
              >
                <span className="wb-no">{it.waybill_no}</span>
                <span className="wb-status">{it.status_label}</span>
                <span className="wb-consignee">{it.consignee_name}</span>
                <span className="wb-customer">{it.customer_name}</span>
                <span className="wb-lane">
                  {it.lane_code} {it.origin}→{it.dest}
                </span>
                <span className="wb-freight">¥{(it.freight_cents / 100).toFixed(2)}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
