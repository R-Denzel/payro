import QRCode from "qrcode";

export type PrintQrInput = {
  /** Link the QR code opens. */
  url: string;
  /** Large heading, e.g. the restaurant or table name. */
  title: string;
  /** Short instruction under the code, e.g. "Scan to join and pick what you had". */
  caption?: string;
  /** Small line under the caption, e.g. "Expires in 14 days". */
  footnote?: string;
};

const escapeHtml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );

/** Builds the printable page: one large QR code with its heading and link, on a plain white page. */
export async function buildQrPrintPage(input: PrintQrInput): Promise<string> {
  // Large and with a proper quiet zone so it scans from a printed table card.
  const svg = await QRCode.toString(input.url, {
    type: "svg",
    errorCorrectionLevel: "M",
    margin: 2,
    color: { dark: "#000000", light: "#ffffff" },
  });
  const line = (cls: string, text?: string) =>
    text ? `<p class="${cls}">${escapeHtml(text)}</p>` : "";
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${escapeHtml(input.title)} – QR code</title>
<style>
  @page { size: A4; margin: 18mm; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: Inter, system-ui, -apple-system, "Segoe UI", sans-serif; color: #0f172a; }
  .page { min-height: 100vh; display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; padding: 24px; }
  .brand { font-size: 14px; font-weight: 700; letter-spacing: .12em; text-transform: uppercase; color: #153d2c; margin: 0 0 8px; }
  h1 { font-size: 30px; margin: 0 0 20px; }
  .qr { width: 110mm; max-width: 90vw; }
  .qr svg { width: 100%; height: auto; display: block; }
  .caption { font-size: 18px; font-weight: 600; margin: 20px 0 6px; }
  .foot { font-size: 13px; color: #475569; margin: 4px 0; }
  .url { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 11px; color: #475569; word-break: break-all; margin-top: 14px; max-width: 140mm; }
</style></head>
<body><div class="page">
  <p class="brand">Payro</p>
  <h1>${escapeHtml(input.title)}</h1>
  <div class="qr">${svg}</div>
  ${line("caption", input.caption)}
  ${line("foot", input.footnote)}
  <p class="url">${escapeHtml(input.url)}</p>
</div></body></html>`;
}

/**
 * Opens the browser's print dialog for a QR code. Uses a hidden iframe so popup blockers
 * don't get in the way, and so the person stays on the page they were on.
 */
export async function printQrCode(input: PrintQrInput): Promise<void> {
  const html = await buildQrPrintPage(input);
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.style.position = "fixed";
  frame.style.right = "0";
  frame.style.bottom = "0";
  frame.style.width = "0";
  frame.style.height = "0";
  frame.style.border = "0";
  document.body.appendChild(frame);
  const win = frame.contentWindow;
  const doc = win?.document;
  if (!win || !doc) {
    frame.remove();
    throw new Error("Printing is not available in this browser.");
  }
  doc.open();
  doc.write(html);
  doc.close();
  const cleanup = () => window.setTimeout(() => frame.remove(), 1000);
  win.addEventListener("afterprint", cleanup, { once: true });
  // Give the frame a moment to lay out before opening the dialog.
  await new Promise((r) => window.setTimeout(r, 150));
  win.focus();
  win.print();
  // Some browsers never fire afterprint; remove the frame eventually anyway.
  window.setTimeout(() => frame.isConnected && frame.remove(), 60_000);
}
