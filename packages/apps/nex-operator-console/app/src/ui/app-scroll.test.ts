import { expect, it, vi } from "vitest";
import { cancelScroll, scheduleLogsScroll } from "./app-scroll.ts";

it("retires deferred log renders on detach and scrolls again on reattach", async () => {
  vi.useFakeTimers();
  try {
    let render!: () => void;
    const host = {
      updateComplete: new Promise<void>(resolve => { render = resolve; }) as Promise<unknown>,
      querySelector: vi.fn().mockReturnValue({ scrollHeight: 2000, scrollTop: 1500, clientHeight: 500 }),
      style: { setProperty: vi.fn() } as unknown as CSSStyleDeclaration,
      logsScrollFrame: null as number | null,
      logsAtBottom: true,
      topbarObserver: null as ResizeObserver | null,
    };
    scheduleLogsScroll(host);
    cancelScroll(host);
    render();
    await vi.advanceTimersByTimeAsync(200);
    expect(host.querySelector).not.toHaveBeenCalled();
    scheduleLogsScroll(host);
    scheduleLogsScroll(host);
    await vi.advanceTimersByTimeAsync(20);
    expect(host.querySelector).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
