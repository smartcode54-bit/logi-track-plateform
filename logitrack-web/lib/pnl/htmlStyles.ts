/**
 * The stylesheet of the exported P&L file (`features/pnl/utils/pnlHtml.ts`, spec R21). The file is a standalone
 * document opened outside the console, so it cannot use the console's theme tokens: its colours are literal, like
 * the PDF palettes of the billing documents (`lib/billingDocument.ts`). Light and print only.
 */
export const PNL_HTML_CSS = `
:root{--fg:#111827;--muted:#6b7280;--line:#e5e7eb;--bg:#fff;--card:#f9fafb;--neg:#b91c1c;--accent:#1e50a0}
*{box-sizing:border-box}body{margin:0;padding:24px;font:14px/1.5 "Sarabun","Noto Sans Thai","Segoe UI",system-ui,sans-serif;color:var(--fg);background:var(--bg)}
h1{margin:0 0 4px;font-size:22px}h2{margin:0 0 12px;font-size:16px}.muted{color:var(--muted)}.small{font-size:12px}
.card{border:1px solid var(--line);border-radius:8px;padding:16px;margin:16px 0;background:var(--bg)}
.panel{background:var(--card);border-color:var(--accent)}.banner{margin:6px 0;padding:8px 12px;border-radius:6px;background:#eff6ff;color:#1e3a8a}
.rates{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;margin:12px 0}
.rate{display:flex;flex-direction:column;gap:4px}.rate-label{font-weight:600}.rate-input{display:flex;align-items:center;gap:6px}
.rate input{width:120px;padding:6px 8px;border:1px solid #9ca3af;border-radius:6px;font:inherit}.note{font-size:12px;color:#92400e}
.btn{padding:6px 14px;border:1px solid var(--accent);background:var(--accent);color:#fff;border-radius:6px;font:inherit;cursor:pointer}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px;margin:16px 0}
.kpi{border:1px solid var(--line);border-radius:8px;padding:12px}.big{font-size:20px;font-weight:700}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:13px}th,td{border-bottom:1px solid var(--line);padding:6px 8px;text-align:left;white-space:nowrap}
th{background:var(--card);position:sticky;top:0}td.num{text-align:right;font-variant-numeric:tabular-nums}
tr.sub td{font-weight:600;background:var(--card)}tr.total td{font-weight:700;font-size:15px;background:#e0e7ff}tr.indent td:first-child{padding-left:28px}
tr.excluded td{background:#fffbeb}.neg{color:var(--neg)}
@media print{.panel input{border:none}.btn{display:none}body{padding:0}}
`;
