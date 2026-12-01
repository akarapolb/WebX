// What the About pages' blocks show for WordPress entries (lib/blockSource.ts over lib/cms.ts), against a stub WordPress.
// The About pages' timeline, mission and bureaus are post types with a body and no excerpt, and WordPress's answer for them
// has no "excerpt" at all (seen in CI's e2e-full-stack): what their editors wrote, the body, is what shows. Where a type has
// an excerpt, the excerpt still wins. Own file: lib/cms.ts reads its addresses when first imported, and each test file runs
// in its own process.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

test("an entry with a body and no excerpt shows its body; an excerpt, where there is one, wins", async () => {
  const server = createServer((req, res) => {
    const path = new URL(req.url || "/", "http://x").pathname;
    const json = (body: unknown) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); };
    if (path === "/wp-json/wp/v2/wtenant") return json([{ id: 7, slug: "royalsociety" }]);
    // a type with title and editor only: WordPress's answer has no "excerpt" key
    if (path === "/wp-json/wp/v2/mission-item") {
      return json([{ id: 1, title: { rendered: "Research" }, content: { rendered: "<p>Studies in every field.</p>\n" }, acf: { order: 1, icon: "i-book" } }]);
    }
    if (path === "/wp-json/wp/v2/timeline-event") {
      return json([{ id: 4, title: { rendered: "Founded" }, content: { rendered: "<p>The first day.</p>\n<p>And the next.</p>\n" }, acf: { order: 1, year: "1926", status_label: "Start" } }]);
    }
    if (path === "/wp-json/wp/v2/org-unit") {
      return json([
        { id: 2, title: { rendered: "Bureau A" }, excerpt: { rendered: "<p>Its summary.</p>\n" }, content: { rendered: "<p>A longer text.</p>" }, acf: { order: 1 } },
        { id: 3, title: { rendered: "Bureau B" }, content: { rendered: "" }, acf: { order: 2 } },
      ]);
    }
    res.statusCode = 404;
    res.end("[]");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env.WORDPRESS_URL = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/wp-json";
  try {
    const { resolveSources } = await import("@/lib/blockSource");
    const [mission, history, structure] = await resolveSources([
      { id: "mission", source: { kind: "wp", postType: "mission", map: "mission" }, items: [] },
      { id: "history", source: { kind: "wp", postType: "timeline", map: "timeline" }, items: [] },
      { id: "structure", source: { kind: "wp", postType: "org-unit", map: "orgunit" }, items: [] },
    ], "royalsociety");
    assert.deepEqual(mission.items, [{ icon: "i-book", title: "Research", body: "Studies in every field." }]);
    assert.deepEqual(history.items, [{ year: "1926", statusLabel: "Start", title: "Founded", body: "The first day.\nAnd the next." }]);
    assert.deepEqual(structure.items.map((i: any) => i.body), ["Its summary.", ""], "the excerpt wins; nothing written stays empty");
  } finally {
    server.close();
  }
});
