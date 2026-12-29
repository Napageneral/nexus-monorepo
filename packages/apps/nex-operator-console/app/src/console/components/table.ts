import { html, type TemplateResult } from "lit";
import { codeWithBreaks, glueHeader } from "../lib/table-solver.ts";

export function renderId(value?: string) {
  if (!value) return "—";
  const label = value.length >= 30 ? value.slice(0, 10) + "…" + value.slice(-6) : value;
  return html`<span class="console-cell-id" title=${value}>${label}</span>`;
}

export function renderCode(value: unknown) {
  const text = value == null || value === "" ? "—" : String(value);
  return codeWithBreaks(text, html`<wbr>`);
}

export function renderAddress(value?: string | null) {
  if (!value) return "—";
  const text = String(value);
  return codeWithBreaks(text, html`<wbr>`, "@/:._-+");
}

export function activateTableRow(event: KeyboardEvent) {
  if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
    event.preventDefault();
    (event.currentTarget as HTMLTableRowElement).click();
  }
}

export function numeric(label: string) {
  return { label, align: "right" } as const;
}

type Header = string | ReturnType<typeof numeric>;

export function renderConsoleTable(opts: {
  headers: Header[];
  rows: TemplateResult[];
  empty?: string;
  loading?: boolean;
  error?: string | null;
}) {
  const notice = opts.loading ? "Loading…" : !opts.rows.length ? opts.empty ?? "No rows." : null;
  return html`
    <div class="console-table-card">
      ${opts.error ? html`<div class="console-callout console-callout--danger" role="alert">${opts.error}</div>`
        : notice ? html`<div class="console-table-notice console-muted" role="status">${notice}</div>`
        : html`
          <div class="console-table-wrap" tabindex="0">
            <table class="console-table console-table--sticky-col0">
              <thead><tr>
                ${opts.headers.map(h => typeof h === "string"
                  ? html`<th scope="col">${glueHeader(h)}</th>`
                  : html`<th scope="col" class="console-cell-num" data-align=${h.align}>${glueHeader(h.label)}</th>`)}
              </tr></thead>
              <tbody>${opts.rows}</tbody>
            </table>
          </div>
        `}
    </div>
  `;
}
