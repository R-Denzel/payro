import { describe, expect, it } from "vitest";
import { buildQrPrintPage } from "./print-qr";

describe("buildQrPrintPage", () => {
  it("includes the QR code, heading, caption and link", async () => {
    const html = await buildQrPrintPage({
      url: "https://www.payro.co.ke/restaurant/join/abc",
      title: "Table 4",
      caption: "Scan to join",
      footnote: "Expires in 14 days",
    });
    expect(html).toContain("<svg");
    expect(html).toContain("<h1>Table 4</h1>");
    expect(html).toContain("Scan to join");
    expect(html).toContain("Expires in 14 days");
    expect(html).toContain("https://www.payro.co.ke/restaurant/join/abc");
  });

  it("escapes text so names can't inject markup", async () => {
    const html = await buildQrPrintPage({ url: "https://x.test/?a=1&b=2", title: "<b>Mama's</b>" });
    expect(html).toContain("&lt;b&gt;Mama&#39;s&lt;/b&gt;");
    expect(html).toContain("https://x.test/?a=1&amp;b=2");
    expect(html).not.toContain("<b>Mama");
  });
});
