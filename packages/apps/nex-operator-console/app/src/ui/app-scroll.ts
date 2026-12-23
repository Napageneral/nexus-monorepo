type ScrollHost = {
  isConnected?: boolean;
  tab?: string;
  systemSubTab?: string;
  updateComplete: Promise<unknown>;
  querySelector: (selectors: string) => Element | null;
  style: CSSStyleDeclaration;
  logsScrollFrame: number | null;
  logsAtBottom: boolean;
  topbarObserver: ResizeObserver | null;
};

function nearBottom(target: Element, threshold: number) {
  return target.scrollHeight - target.scrollTop - target.clientHeight < threshold;
}

const logScrolls = new WeakMap<ScrollHost, symbol>();

export function cancelScroll(host: ScrollHost) {
  logScrolls.delete(host);
  if (host.logsScrollFrame != null) cancelAnimationFrame(host.logsScrollFrame);
  host.logsScrollFrame = null;
}

export function scheduleLogsScroll(host: ScrollHost, force = false) {
  const revision = Symbol();
  logScrolls.set(host, revision);
  const current = () => logScrolls.get(host) === revision && host.isConnected !== false &&
    (!host.tab || (host.tab === "system" && host.systemSubTab === "logs"));
  if (host.logsScrollFrame != null) {
    cancelAnimationFrame(host.logsScrollFrame);
  }
  void host.updateComplete.then(() => {
    if (!current()) return;
    host.logsScrollFrame = requestAnimationFrame(() => {
      if (!current()) return;
      host.logsScrollFrame = null;
      const container = host.querySelector(".log-stream") as HTMLElement | null;
      if (container && (force || nearBottom(container, 80))) {
        container.scrollTop = container.scrollHeight;
      }
    });
  });
}

export function handleLogsScroll(host: ScrollHost, event: Event) {
  const container = event.currentTarget as HTMLElement | null;
  if (container) {
    host.logsAtBottom = nearBottom(container, 80);
  }
}

export function exportLogs(lines: string[], label: string) {
  if (lines.length === 0) {
    return;
  }
  const blob = new Blob([`${lines.join("\n")}\n`], { type: "text/plain" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  anchor.href = url;
  anchor.download = `nexus-logs-${label}-${stamp}.log`;
  anchor.click();
  URL.revokeObjectURL(url);
}

export function observeTopbar(host: ScrollHost) {
  if (typeof ResizeObserver === "undefined") {
    return;
  }
  const topbar = host.querySelector(".topbar");
  if (!topbar) {
    return;
  }
  const update = () => {
    const { height } = topbar.getBoundingClientRect();
    host.style.setProperty("--topbar-height", `${height}px`);
  };
  update();
  host.topbarObserver = new ResizeObserver(() => update());
  host.topbarObserver.observe(topbar);
}
