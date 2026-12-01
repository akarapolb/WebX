// The DGA hub's home (templates/dgahub/Site.tsx) against a stub CMS. In a WebX without the hub's workspace (WebX's own
// CI, any deployment that is not DGA's) it is a "not set up here" page, so the public site's build, one build for every
// workspace, still passes its export check; a hub workspace whose home has no blocks is still not found, and a CMS that
// cannot answer still fails the build. Own file: lib/cms.ts reads its addresses when first imported, and each test file
// runs in its own process.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { checkExport } from "../scripts/check-export.mjs";

let cms: "no hub" | "hub" | "down" = "no hub";

test("the hub's home: no hub workspace, a hub workspace with no home page, a CMS that cannot answer", async () => {
  const server = createServer((req, res) => {
    const path = new URL(req.url || "/", "http://x").pathname;
    const json = (status: number, body: unknown) => { res.statusCode = status; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); };
    if (path === "/api/tenants/keys") {
      if (cms === "down") return json(500, { data: null, error: { status: 500, name: "InternalServerError", message: "boom", details: {} } });
      return json(200, { data: [{ key: "dga", publicTemplate: "gov-portal" }, ...(cms === "hub" ? [{ key: "dgahub", publicTemplate: "dgahub" }] : [])] });
    }
    if (path === "/api/tenants/resolve") {
      if (cms === "hub") return json(200, { data: { key: "dgahub", name: "Hub" } });
      return json(404, { data: null, error: { status: 404, name: "NotFoundError", message: "Not Found", details: {} } });
    }
    return json(200, { data: [] }); // no pages, menu, datasets, news or FAQ
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env.STRAPI_URL = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  delete process.env.WEBX_CONTROL_URL;
  delete process.env.WEBX_ENGINE_URLS;
  const out = mkdtempSync(join(tmpdir(), "hub-absent-"));
  try {
    const { default: Site, siteMetadata } = await import("@/templates/dgahub/Site");
    // Site returns its Shell, an async server component: resolve that to plain elements, then render as the export does.
    const render = async (el: any) => renderToStaticMarkup(await el.type(el.props));

    cms = "no hub";
    for (const locale of ["th", "en"] as const) {
      const html = await render(await Site({ locale }));
      assert.match(html, /<main id="main-content"/, `${locale}: a page with its main landmark`);
      assert.match(html, locale === "th" ? /ยังไม่มีเว็บไซต์นี้ใน WebX นี้/ : /This site is not set up in this WebX/);
      assert.deepEqual((await siteMetadata(locale)).robots, { index: false }, `${locale}: not indexed`);
      const file = locale === "th" ? join(out, "dgahub.html") : join(out, "en", "dgahub.html");
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, `<!DOCTYPE html><html><head><title>dgahub</title></head><body>${html}</body></html>`);
    }
    // the pages the hub's header and footer link to, which every build exports
    for (const page of ["dgahub/search.html", "en/dgahub/search.html", "privacy.html"]) {
      mkdirSync(join(out, page, ".."), { recursive: true });
      writeFileSync(join(out, page), "<!DOCTYPE html><html><head><title>t</title></head><body><main></main></body></html>");
    }
    assert.deepEqual(checkExport(out, { PUBLIC_SITE_URL: "http://localhost:3100" }), [], "the export check passes it, links included");

    cms = "hub";
    await assert.rejects(Site({ locale: "th" }), (e: any) => /404/.test(String(e?.digest ?? e?.message)),
      "a hub workspace whose home has no blocks is not found, which the export check fails");
    assert.equal((await siteMetadata("th")).robots, undefined, "a real hub's home is indexed");

    cms = "down";
    await assert.rejects(Site({ locale: "th" }), /listTenants/, "a CMS that cannot answer fails the build");
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});
