// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ROW_HEIGHT, VIEW_HEIGHT, WaybillPage, type WaybillItem } from "../web/src/WaybillPage";

// 前端（6 例）：逐帧虚拟窗口、防抖 300ms、AbortController 竞态守卫、滚动到底加载下一页。
// 不依赖任何内部状态名，只用 TASK.md §3 的页面契约属性：[data-viewport]/[data-row]/
// [data-total]/[data-empty]/role=alert 与 aria-label="搜索运单"。

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

type Call = {
  url: string;
  signal?: AbortSignal;
  aborted: boolean;
  resolve: (res: Response) => void;
};

function makeMockFetch() {
  const calls: Call[] = [];
  const fetchImpl = ((input: any, init?: { signal?: AbortSignal }) => {
    return new Promise<Response>((resolve, reject) => {
      const c: Call = { url: String(input), signal: init?.signal, aborted: false, resolve };
      calls.push(c);
      if (init?.signal) {
        init.signal.addEventListener("abort", () => {
          c.aborted = true;
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
      }
    });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function flush(): Promise<void> {
  return act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
}

function makeItems(from: number, count: number): WaybillItem[] {
  const out: WaybillItem[] = [];
  for (let i = from; i < from + count; i++) {
    out.push({
      id: i,
      waybill_no: "WB" + String(i).padStart(8, "0"),
      tenant_id: 1,
      status_code: "in_transit",
      status_label: "运输中",
      consignee_name: `收货人${i}`,
      consignee_phone: "13800000000",
      customer_id: i,
      customer_name: `客户${i}`,
      lane_id: i,
      lane_code: `LN${String((i % 100) + 1).padStart(3, "0")}`,
      origin: "北京市",
      dest: "上海市",
      weight_g: 1000 + i,
      freight_cents: 1000 + i,
      created_at: "2026-12-01T00:00:00.000Z",
    });
  }
  return out;
}

function bodyPage1(): any {
  return { items: makeItems(1, 50), total: 100000, page: 1, page_size: 50, next_cursor: null };
}

const rows = () => Array.from(document.querySelectorAll("[data-row]"));
const viewport = () => document.querySelector("[data-viewport]") as HTMLElement;
const totalText = () => document.querySelector("[data-total]")?.textContent ?? "";

function scrollToTop(el: HTMLElement, top: number): void {
  act(() => {
    el.scrollTop = top;
    el.dispatchEvent(new Event("scroll", { bubbles: true }));
  });
}

describe("运单页（虚拟列表 / 防抖 / 竞态 / 翻页）", () => {
  it("f1 首屏挂载立即请求一次，且只发一次", async () => {
    const { calls, fetchImpl } = makeMockFetch();
    render(<WaybillPage fetchImpl={fetchImpl} />);
    expect(calls.length).toBe(1);
    expect(calls[0].url).toContain("/api/waybills");
    expect(calls[0].url).toContain("tenant_id=1");
    calls[0].resolve(jsonResponse(bodyPage1()));
    await flush();
    expect(calls.length).toBe(1);
    expect(totalText()).toContain("100000");
  });

  it("f2 空结果显示空态文案「没有匹配的运单」", async () => {
    const { calls, fetchImpl } = makeMockFetch();
    render(<WaybillPage fetchImpl={fetchImpl} />);
    calls[0].resolve(jsonResponse({ items: [], total: 0, page: 1, page_size: 50, next_cursor: null }));
    await flush();
    const empty = document.querySelector("[data-empty]");
    expect(empty?.textContent).toBe("没有匹配的运单");
    expect(rows().length).toBe(0);
  });

  it("f3 可视窗只渲染 10-18 行；滚到底部最后一条进入窗口且首条离屏", async () => {
    const { calls, fetchImpl } = makeMockFetch();
    render(<WaybillPage fetchImpl={fetchImpl} />);
    calls[0].resolve(jsonResponse(bodyPage1()));
    await flush();
    expect(rows().length).toBeGreaterThanOrEqual(10);
    expect(rows().length).toBeLessThanOrEqual(18);
    expect(rows()[0].textContent).toContain("WB00000001");

    const vp = viewport();
    expect(Number(vp.getAttribute("data-row-height"))).toBe(ROW_HEIGHT);
    expect(Number(vp.getAttribute("data-view-height"))).toBe(VIEW_HEIGHT);
    scrollToTop(vp, ROW_HEIGHT * (50 - 10));
    await flush();
    const texts = rows().map((r) => r.textContent ?? "");
    expect(texts.length).toBeGreaterThanOrEqual(10);
    expect(texts.length).toBeLessThanOrEqual(18);
    expect(texts.some((t) => t.includes("WB00000050"))).toBe(true);
    expect(texts.some((t) => t.includes("WB00000001"))).toBe(false);
  });

  it("f4 输入防抖 300ms：连打三键只发一次请求，且发出的是最后一次输入", async () => {
    vi.useFakeTimers();
    const { calls, fetchImpl } = makeMockFetch();
    render(<WaybillPage fetchImpl={fetchImpl} />);
    expect(calls.length).toBe(1);
    calls[0].resolve(jsonResponse(bodyPage1()));
    await flush();

    const input = screen.getByLabelText("搜索运单") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "WB0001" } });
    fireEvent.change(input, { target: { value: "WB00012" } });
    fireEvent.change(input, { target: { value: "WB000123" } });
    await act(async () => {
      vi.advanceTimersByTime(250);
      await Promise.resolve();
    });
    expect(calls.length).toBe(1);
    await act(async () => {
      vi.advanceTimersByTime(60);
      await Promise.resolve();
    });
    await flush();
    expect(calls.length).toBe(2);
    expect(calls[1].url).toContain("q=WB000123");
  });

  it("f5 竞态守卫：新查询取消旧请求（AbortController），旧响应迟到不覆盖新结果", async () => {
    vi.useFakeTimers();
    const { calls, fetchImpl } = makeMockFetch();
    render(<WaybillPage fetchImpl={fetchImpl} />);
    calls[0].resolve(jsonResponse(bodyPage1()));
    await flush();

    const input = screen.getByLabelText("搜索运单") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "WB0001" } });
    await act(async () => {
      vi.advanceTimersByTime(310);
      await Promise.resolve();
    });
    expect(calls.length).toBe(2);
    const callA = calls[1];

    fireEvent.change(input, { target: { value: "WB0002" } });
    await act(async () => {
      vi.advanceTimersByTime(310);
      await Promise.resolve();
    });
    expect(calls.length).toBe(3);
    const callB = calls[2];
    expect(callB.url).toContain("q=WB0002");
    expect(callA.aborted).toBe(true);
    expect(callB.aborted).toBe(false);

    callB.resolve(jsonResponse({ items: makeItems(201, 50), total: 50, page: 1, page_size: 50, next_cursor: null }));
    await flush();
    callA.resolve(jsonResponse({ items: makeItems(101, 50), total: 50, page: 1, page_size: 50, next_cursor: null }));
    await flush();
    const texts = rows().map((r) => r.textContent ?? "");
    expect(texts.some((t) => t.includes("WB00000201"))).toBe(true);
    expect(texts.some((t) => t.includes("WB00000101"))).toBe(false);
  });

  it("f6 滚动到底自动加载下一页：带 cursor 请求并追加，滚到第 100 条时窗口仍 ≤18 行", async () => {
    const { calls, fetchImpl } = makeMockFetch();
    render(<WaybillPage fetchImpl={fetchImpl} />);
    calls[0].resolve(
      jsonResponse({ items: makeItems(1, 50), total: 100, page: 1, page_size: 50, next_cursor: "cur-page-2" })
    );
    await flush();

    const vp = viewport();
    scrollToTop(vp, ROW_HEIGHT * (50 - 10));
    await flush();
    expect(calls.length).toBe(2);
    expect(calls[1].url).toContain("cursor=cur-page-2");
    calls[1].resolve(
      jsonResponse({ items: makeItems(51, 50), total: 100, page: 1, page_size: 50, next_cursor: null })
    );
    await flush();
    expect(rows().length).toBeLessThanOrEqual(18);

    scrollToTop(vp, ROW_HEIGHT * (100 - 10));
    await flush();
    const texts = rows().map((r) => r.textContent ?? "");
    expect(texts.length).toBeLessThanOrEqual(18);
    expect(texts.some((t) => t.includes("WB00000095"))).toBe(true);
    expect(calls.length).toBe(2);
  });
});
