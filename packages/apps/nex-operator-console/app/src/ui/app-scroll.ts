/** Distance (px) from the bottom within which we consider the user "near bottom". */
const NEAR_BOTTOM_THRESHOLD = 450;

type ScrollHost = {
  isConnected?: boolean;
  tab?: string;
  systemSubTab?: string;
  conversationId?: string;
  updateComplete: Promise<unknown>;
  querySelector: (selectors: string) => Element | null;
  style: CSSStyleDeclaration;
  chatScrollFrame: number | null;
  chatScrollTimeout: number | null;
  chatHasAutoScrolled: boolean;
  chatUserNearBottom: boolean;
  chatNewMessagesBelow: boolean;
  logsScrollFrame: number | null;
  logsAtBottom: boolean;
  topbarObserver: ResizeObserver | null;
};

function nearBottom(target: Element, threshold: number) {
  return target.scrollHeight - target.scrollTop - target.clientHeight < threshold;
}

function shouldFollowChat(host: ScrollHost, target: Element, force: boolean) {
  return force || host.chatUserNearBottom || nearBottom(target, NEAR_BOTTOM_THRESHOLD);
}

const chatScrolls = new WeakMap<ScrollHost, symbol>();
const logScrolls = new WeakMap<ScrollHost, symbol>();

export function cancelScroll(host: ScrollHost) {
  chatScrolls.delete(host);
  logScrolls.delete(host);
  if (host.chatScrollFrame != null) cancelAnimationFrame(host.chatScrollFrame);
  if (host.logsScrollFrame != null) cancelAnimationFrame(host.logsScrollFrame);
  if (host.chatScrollTimeout != null) clearTimeout(host.chatScrollTimeout);
  host.chatScrollFrame = host.logsScrollFrame = host.chatScrollTimeout = null;
}

export function scheduleChatScroll(host: ScrollHost, force = false, smooth = false) {
  const revision = Symbol();
  const conversation = host.conversationId;
  chatScrolls.set(host, revision);
  const current = () => chatScrolls.get(host) === revision && host.isConnected !== false &&
    (!host.tab || host.tab === "console") && host.conversationId === conversation;
  if (host.chatScrollFrame != null) {
    cancelAnimationFrame(host.chatScrollFrame);
  }
  if (host.chatScrollTimeout != null) {
    clearTimeout(host.chatScrollTimeout);
    host.chatScrollTimeout = null;
  }
  const pickScrollTarget = () => {
    const container = host.querySelector(".chat-thread") as HTMLElement | null;
    if (container) {
      const overflowY = getComputedStyle(container).overflowY;
      const scrollable = overflowY === "auto" || overflowY === "scroll";
      if (scrollable || container.scrollHeight - container.clientHeight > 1) {
        return container;
      }
    }
    return (document.scrollingElement ?? document.documentElement) as HTMLElement | null;
  };
  // Wait for Lit render to complete, then scroll
  void host.updateComplete.then(() => {
    if (!current()) return;
    host.chatScrollFrame = requestAnimationFrame(() => {
      if (!current()) return;
      host.chatScrollFrame = null;
      const target = pickScrollTarget();
      if (!target) {
        return;
      }
      // force=true only overrides when we haven't auto-scrolled yet (initial load).
      // After initial load, respect the user's scroll position.
      const effectiveForce = force && !host.chatHasAutoScrolled;
      if (!shouldFollowChat(host, target, effectiveForce)) {
        // User is scrolled up — flag that new content arrived below.
        host.chatNewMessagesBelow = true;
        return;
      }
      if (effectiveForce) {
        host.chatHasAutoScrolled = true;
      }
      const smoothEnabled =
        smooth &&
        (typeof window === "undefined" ||
          typeof window.matchMedia !== "function" ||
          !window.matchMedia("(prefers-reduced-motion: reduce)").matches);
      const scrollTop = target.scrollHeight;
      if (typeof target.scrollTo === "function") {
        target.scrollTo({ top: scrollTop, behavior: smoothEnabled ? "smooth" : "auto" });
      } else {
        target.scrollTop = scrollTop;
      }
      host.chatUserNearBottom = true;
      host.chatNewMessagesBelow = false;
      const retryDelay = effectiveForce ? 150 : 120;
      host.chatScrollTimeout = window.setTimeout(() => {
        if (!current()) return;
        host.chatScrollTimeout = null;
        const latest = pickScrollTarget();
        if (latest && shouldFollowChat(host, latest, effectiveForce)) {
          latest.scrollTop = latest.scrollHeight;
          host.chatUserNearBottom = true;
        }
      }, retryDelay);
    });
  });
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

export function handleChatScroll(host: ScrollHost, event: Event) {
  const container = event.currentTarget as HTMLElement | null;
  if (!container) {
    return;
  }
  host.chatUserNearBottom = nearBottom(container, NEAR_BOTTOM_THRESHOLD);
  // Clear the "new messages below" indicator when user scrolls back to bottom.
  if (host.chatUserNearBottom) {
    host.chatNewMessagesBelow = false;
  }
}

export function handleLogsScroll(host: ScrollHost, event: Event) {
  const container = event.currentTarget as HTMLElement | null;
  if (container) {
    host.logsAtBottom = nearBottom(container, 80);
  }
}

export function resetChatScroll(host: ScrollHost) {
  host.chatHasAutoScrolled = false;
  host.chatUserNearBottom = true;
  host.chatNewMessagesBelow = false;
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
