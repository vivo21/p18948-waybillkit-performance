import { useEffect, useMemo, useRef, useState } from "react";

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
const WINDOW_ROWS = Math.ceil(VIEW_HEIGHT / ROW_HEIGHT) + 6;
const OVERSCAN = 3;
const DEBOUNCE_MS = 300;

interface PageState {
  items: WaybillItem[];
  total: number;
}

const EMPTY_PAGE: PageState = { items: [], total: 0 };

// alt-ref：effect 驱动的防抖与查询（输入先进 keyword，300ms 后落到 exact 再触发请求），
// 窗口大小 16 行、上下各留 3 行缓冲；翻页游标与它的检索词绑定在一个 ref 里。
export function WaybillPage({
  fetchImpl,
  apiBase = "",
  tenantId = 1,
  pageSize = 50,
}: WaybillPageProps) {
  const f = fetchImpl ?? fetch;
  const [keyword, setKeyword] = useState("");
  const [exact, setExact] = useState("");
  const [page, setPage] = useState<PageState>(EMPTY_PAGE);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [scrollTop, setScrollTop] = useState(0);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const queryCtrlRef = useRef<AbortController | null>(null);
  const moreCtrlRef = useRef<AbortController | null>(null);
  const loadingMoreRef = useRef(false);
  const cursorRef = useRef<{ cursor: string; q: string } | null>(null);
  const firstRunRef = useRef(true);

  // 首屏立即查询；后续输入 300ms 防抖后写入 exact
  useEffect(() => {
    if (firstRunRef.current) {
      firstRunRef.current = false;
      return;
    }
    const timer = setTimeout(() => setExact(keyword), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [keyword]);

  // exact 变化即发起查询：新请求先 abort 掉旧的（含未完成的翻页请求）
  useEffect(() => {
    queryCtrlRef.current?.abort();
    moreCtrlRef.current?.abort();
    loadingMoreRef.current = false;
    const ctrl = new AbortController();
    queryCtrlRef.current = ctrl;
    const q = exact;
    setLoading(true);
    setError(null);
    const params = new URLSearchParams({
      tenant_id: String(tenantId),
      page: "1",
      page_size: String(pageSize),
    });
    if (q) params.set("q", q);
    f(`${apiBase}/api/waybills?${params.toString()}`, { signal: ctrl.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error("bad status " + res.status);
        const body = (await res.json()) as WaybillListResponse;
        if (ctrl.signal.aborted) return;
        cursorRef.current = body.next_cursor ? { cursor: body.next_cursor, q } : null;
        setPage({ items: body.items ?? [], total: body.total ?? 0 });
        setScrollTop(0);
        if (viewportRef.current) viewportRef.current.scrollTop = 0;
      })
      .catch((e: unknown) => {
        if ((e as { name?: string } | null)?.name === "AbortError" || ctrl.signal.aborted) return;
        cursorRef.current = null;
        setPage(EMPTY_PAGE);
        setError("运单列表加载失败，请稍后重试");
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [exact, apiBase, f, tenantId, pageSize]);

  function loadMore() {
    const info = cursorRef.current;
    if (!info || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    const ctrl = new AbortController();
    moreCtrlRef.current = ctrl;
    const params = new URLSearchParams({
      tenant_id: String(tenantId),
      page_size: String(pageSize),
      cursor: info.cursor,
    });
    if (info.q) params.set("q", info.q);
    f(`${apiBase}/api/waybills?${params.toString()}`, { signal: ctrl.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error("bad status " + res.status);
        const body = (await res.json()) as WaybillListResponse;
        if (ctrl.signal.aborted) return;
        cursorRef.current = body.next_cursor ? { cursor: body.next_cursor, q: info.q } : null;
        setPage((prev) => ({ items: [...prev.items, ...(body.items ?? [])], total: prev.total }));
      })
      .catch(() => {
        // 翻页失败保留已加载内容，下次滚到底再试
      })
      .finally(() => {
        loadingMoreRef.current = false;
      });
  }

  const startIndex = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const visible = useMemo(
    () => page.items.slice(startIndex, startIndex + WINDOW_ROWS),
    [page.items, startIndex]
  );
  const totalHeight = page.items.length * ROW_HEIGHT;

  function handleScroll(e: React.UIEvent<HTMLDivElement>) {
    const el = e.currentTarget;
    setScrollTop(el.scrollTop);
    if (el.scrollTop + VIEW_HEIGHT >= page.items.length * ROW_HEIGHT - ROW_HEIGHT) {
      loadMore();
    }
  }

  return (
    <div className="waybill-page">
      <h1>运单查询</h1>
      <div className="toolbar">
        <input
          aria-label="搜索运单"
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
        />
        <span data-total>共 {page.total} 条</span>
        {loading ? <span data-loading>加载中…</span> : null}
      </div>
      {error ? <div role="alert">{error}</div> : null}
      <div
        ref={viewportRef}
        data-viewport
        data-row-height={ROW_HEIGHT}
        data-view-height={VIEW_HEIGHT}
        onScroll={handleScroll}
        style={{ height: VIEW_HEIGHT }}
      >
        {page.items.length === 0 && !loading ? (
          <div data-empty>没有匹配的运单</div>
        ) : (
          <div style={{ position: "relative", height: totalHeight }}>
            {visible.map((it, i) => (
              <div
                key={it.id}
                data-row
                style={{
                  position: "absolute",
                  top: (startIndex + i) * ROW_HEIGHT,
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
