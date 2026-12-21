import { html, type TemplateResult } from "lit";
import { icons } from "../icons.ts";

const resets = new WeakMap<HTMLButtonElement, number>();
const COPIED_FOR_MS = 1500;
const ERROR_FOR_MS = 2000;
const COPY_LABEL = "Copy as markdown";
const COPIED_LABEL = "Copied";
const ERROR_LABEL = "Copy failed";

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) {
    return false;
  }

  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function setButtonLabel(button: HTMLButtonElement, label: string) {
  button.title = label;
  button.setAttribute("aria-label", label);
}

export function renderCopyAsMarkdownButton(markdown: string): TemplateResult {
  return html`
    <button
      class="chat-copy-btn"
      type="button"
      title=${COPY_LABEL}
      aria-label=${COPY_LABEL}
      @click=${async (e: Event) => {
        const btn = e.currentTarget as HTMLButtonElement | null;

        if (!btn || btn.dataset.copying === "1") {
          return;
        }

        window.clearTimeout(resets.get(btn));
        resets.delete(btn);
        delete btn.dataset.copied;
        delete btn.dataset.error;
        setButtonLabel(btn, COPY_LABEL);
        btn.dataset.copying = "1";
        btn.setAttribute("aria-busy", "true");
        btn.disabled = true;

        const copied = await copyTextToClipboard(markdown);
        delete btn.dataset.copying;
        btn.removeAttribute("aria-busy");
        btn.disabled = false;
        if (!btn.isConnected) return;

        const flag = copied ? "copied" : "error";
        btn.dataset[flag] = "1";
        setButtonLabel(btn, copied ? COPIED_LABEL : ERROR_LABEL);

        const reset = window.setTimeout(() => {
          resets.delete(btn);
          delete btn.dataset[flag];
          setButtonLabel(btn, COPY_LABEL);
        }, copied ? COPIED_FOR_MS : ERROR_FOR_MS);
        resets.set(btn, reset);
      }}
    >
      <span class="chat-copy-btn__icon" aria-hidden="true">
        <span class="chat-copy-btn__icon-copy">${icons.copy}</span>
        <span class="chat-copy-btn__icon-check">${icons.check}</span>
      </span>
    </button>
  `;
}
