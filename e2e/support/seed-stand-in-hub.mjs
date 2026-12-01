#!/usr/bin/env node
// A stand-in for the DGA hub, for a WebX that does not have DGA's own: the `dgahub` workspace with neutral test content
// in the shape the public site's dgahub template renders (public-site/templates/dgahub), so that template's pages can be
// built and checked (e2e/tests/dgahub-a11y.spec.ts) without DGA's content, which lives in DGA-WebPublic. Every block type
// the template draws, in Thai and English; an image with alt text; three made-up indices behind the charts, the dashboard
// and the open-data files; news, FAQ, a menu and a footer. Nothing here is DGA's: no names, logos or real figures.
//
//   STRAPI_SCHEDULER_PASSWORD=... [STRAPI_URL=http://localhost:1337] [WEBX_INTERNAL_SECRET=...] node e2e/support/seed-stand-in-hub.mjs
//
// Signs in to Strapi as the seeded scheduler (a super admin), makes a short-lived full-access API token, and creates the
// content through Strapi's REST API with ?tenant=dgahub. Safe to re-run: what is already there (the workspace, a page slug,
// a dataset key, an article slug, an FAQ's order, the image) is kept. It refuses a WebX whose `dgahub` workspace is not
// this stand-in, so it never writes into the real hub.
import { deflateSync } from "node:zlib";

const STRAPI = (process.env.STRAPI_URL || "http://localhost:1337").replace(/\/$/, "");
const EMAIL = process.env.STRAPI_SCHEDULER_EMAIL || "scheduler@webx.local";
const PASSWORD = process.env.STRAPI_SCHEDULER_PASSWORD || "";
const INTERNAL = process.env.WEBX_INTERNAL_SECRET || "";
const TENANT = "dgahub";
const NAME = "WebX hub template stand-in";
const TOKEN_NAME = "hub-stand-in-seed";
if (!PASSWORD) {
  console.error("missing STRAPI_SCHEDULER_PASSWORD");
  process.exit(1);
}

// --- http ---------------------------------------------------------------------------------------------------------------
async function call(method, path, { body, token, admin, form } = {}) {
  const headers = {};
  if (!form) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  if (admin && INTERNAL) headers["x-internal-secret"] = INTERNAL;
  const res = await fetch(STRAPI + path, { method, headers, body: form ?? (body ? JSON.stringify(body) : undefined) });
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text.slice(0, 300) }; }
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(json.error ?? json).slice(0, 400)}`);
  return json;
}
const q = (o) => Object.entries(o).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");

async function apiToken() {
  const jwt = (await call("POST", "/admin/login", { admin: true, body: { email: EMAIL, password: PASSWORD } })).data.token;
  const list = await call("GET", "/admin/api-tokens", { admin: true, token: jwt });
  for (const t of list.data ?? []) {
    if (t.name === TOKEN_NAME) await call("DELETE", `/admin/api-tokens/${t.id}`, { admin: true, token: jwt });
  }
  const r = await call("POST", "/admin/api-tokens", {
    admin: true, token: jwt,
    body: { name: TOKEN_NAME, description: "e2e/support/seed-stand-in-hub.mjs (replaced each run)", type: "full-access", lifespan: 7 * 24 * 3600 * 1000 },
  });
  return r.data.accessKey;
}

// --- a neutral image: diagonal stripes, as a PNG made here -------------------------------------------------------------
function png(w, h) {
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2; // 8-bit RGB
  const row = w * 3 + 1;
  const raw = Buffer.alloc(row * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b] = Math.floor((x + y) / 24) % 2 ? [15, 118, 110] : [204, 236, 233];
      raw.set([r, g, b], y * row + 1 + x * 3);
    }
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const IMAGE = { name: "hub-stand-in-stripes.png", alt: { th: "ภาพตัวอย่าง: ลายเส้นทแยงสองสี", en: "Sample image: two-colour diagonal stripes" } };

async function image(token) {
  const files = await call("GET", "/api/upload/files?" + q({ "filters[name][$eq]": IMAGE.name }), { token });
  const found = (Array.isArray(files) ? files : files.data ?? [])[0];
  if (found) return found.id;
  const form = new FormData();
  form.append("files", new Blob([png(480, 270)], { type: "image/png" }), IMAGE.name);
  form.append("fileInfo", JSON.stringify({ name: IMAGE.name, alternativeText: IMAGE.alt.en, caption: IMAGE.alt.en }));
  return (await call("POST", "/api/upload", { token, form }))[0].id;
}

// --- the workspace, its menu and footer ---------------------------------------------------------------------------------
const TENANT_DATA = {
  key: TENANT,
  name: NAME,
  active: true,
  domains: ["dgahub.localhost"],
  engine: "strapi",
  publicTemplate: "dgahub",
  // not the template's own orange, so the brand colour's contrast rule (templates/dgahub/theme.ts) is exercised too
  brand: { orgName: { th: "หน่วยงานตัวอย่าง", en: "Example Agency" }, primaryColor: "#0f766e" },
  contact: { phone: "0 0000 0000", email: "info@example.org", address: { th: "ที่อยู่ตัวอย่าง เขตตัวอย่าง", en: "1 Example Road, Example District" } },
  footerColumns: [
    { heading: { th: "เว็บไซต์นี้", en: "This site" }, links: [
      { label: { th: "ข้อมูลเปิด", en: "Open data" }, url: "/dgahub/open-data" },
      { label: { th: "ข่าว", en: "News" }, url: "/dgahub/news" },
      { label: { th: "เกี่ยวกับ", en: "About" }, url: "/dgahub/about" },
    ] },
    { heading: { th: "ลิงก์ภายนอก", en: "Elsewhere" }, links: [
      { label: { th: "เว็บไซต์ตัวอย่าง", en: "Example website" }, url: "https://example.org/" },
    ] },
  ],
};

async function ensureTenant(token) {
  const found = await call("GET", `/api/tenants?filters[key][$eq]=${TENANT}`, { token });
  const row = found.data?.[0];
  if (row && row.name !== NAME) throw new Error(`this WebX already has a "${TENANT}" workspace ("${row.name}"): the stand-in is only for a WebX without the real hub`);
  if (row) return "kept";
  await call("POST", "/api/tenants", { token, body: { data: TENANT_DATA } });
  return "created";
}

const MENU = [
  ["ภาพรวม", "Overview", "/dgahub/overview"],
  ["ดัชนี", "Indices", "/dgahub/indices"],
  ["แดชบอร์ด", "Dashboard", "/dgahub/dashboard"],
  ["นโยบาย", "Policy", "/dgahub/policy"],
  ["บริการ", "Services", "/dgahub/services"],
  ["คลังความรู้", "Knowledge", "/dgahub/knowledge"],
  ["ข้อมูลเปิด", "Open data", "/dgahub/open-data"],
  ["ข่าว", "News", "/dgahub/news"],
  ["เกี่ยวกับ", "About", "/dgahub/about"],
].map(([label, labelEn, url], i) => ({ label, labelEn, url, order: i + 1, openNewTab: false }));

/** Strapi gives every workspace a default menu at boot; the hub's links must all lead to its own pages. */
async function replaceMenu(token) {
  const scope = q({ tenant: TENANT });
  const items = await call("GET", `/api/menu-items?${scope}&status=draft&pagination[pageSize]=100`, { token });
  const flat = (items.data ?? []).filter((r) => !r.column);
  const same = flat.length === MENU.length && MENU.every((m) => flat.some((f) => f.url === m.url && f.label === m.label && f.labelEn === m.labelEn));
  if (same) return "kept";
  for (const r of flat) await call("DELETE", `/api/menu-items/${r.documentId}?${scope}`, { token });
  for (const m of MENU) await call("POST", `/api/menu-items?${scope}`, { token, body: { data: m } });
  return `replaced ${flat.length} with ${MENU.length}`;
}

// --- three made-up indices ----------------------------------------------------------------------------------------------
const COUNTRY = {
  key: "country", type: "string", label: { th: "ประเทศ", en: "Country" },
  valueLabels: { AAA: { th: "ประเทศ ก", en: "Country A", focus: true }, BBB: { th: "ประเทศ ข", en: "Country B" }, CCC: { th: "ประเทศ ค", en: "Country C" } },
};
const YEAR = { key: "year", type: "integer", label: { th: "ปี (ค.ศ.)", en: "Year" } };
const SCORE = { key: "score", type: "number", unit: "score", label: { th: "คะแนน (0–1)", en: "Score (0–1)" } };
const RANK = { key: "rank", type: "integer", label: { th: "อันดับ", en: "Rank" } };
const A = { AAA: [[0.612, 40], [0.648, 35], [0.701, 28], [0.734, 24]], BBB: [[0.701, 27], [0.715, 25], [0.728, 23], [0.741, 22]], CCC: [[0.553, 51], [0.59, 46], [0.622, 41], [0.66, 37]] };

const DATASETS = [
  {
    shared: {
      key: "index-a", sourceUrl: "https://example.org/index-a", license: "CC BY 4.0", verified: true, updatedOn: "2026-11-01",
      fields: [COUNTRY, YEAR, SCORE, RANK],
      rows: Object.entries(A).flatMap(([country, v]) => v.map(([score, rank], i) => ({ country, year: 2020 + 2 * i, score, rank }))),
    },
    th: { title: "ดัชนีตัวอย่าง ก: คะแนนและอันดับ", description: "ดัชนีสมมติสำหรับทดสอบ ตัวเลขทั้งหมดแต่งขึ้น", sourceName: "แหล่งข้อมูลตัวอย่าง", updateCycle: "ทุก 2 ปี" },
    en: { title: "Example index A: scores and ranks", description: "A made-up index for testing; every figure is invented.", sourceName: "Example source", updateCycle: "Every two years" },
  },
  {
    shared: {
      key: "index-a-parts", sourceUrl: "https://example.org/index-a", license: "CC BY 4.0", verified: true, updatedOn: "2026-11-01",
      fields: [
        { key: "part", type: "string", label: { th: "ดัชนีย่อย", en: "Sub-index" },
          valueLabels: { P1: { th: "ด้านที่ 1", en: "Part 1" }, P2: { th: "ด้านที่ 2", en: "Part 2" }, P3: { th: "ด้านที่ 3", en: "Part 3" } } },
        COUNTRY, YEAR, SCORE,
      ],
      rows: [[2024, [0.68, 0.66, 0.76]], [2026, [0.72, 0.7, 0.78]]].flatMap(([year, s]) => s.map((score, i) => ({ part: `P${i + 1}`, country: "AAA", year, score }))),
    },
    th: { title: "ดัชนีย่อยของดัชนีตัวอย่าง ก", description: "ดัชนีย่อยสามด้านของดัชนีสมมติ ก", sourceName: "แหล่งข้อมูลตัวอย่าง", updateCycle: "ทุก 2 ปี" },
    en: { title: "Example index A: sub-indices", description: "The three made-up parts of example index A.", sourceName: "Example source", updateCycle: "Every two years" },
  },
  {
    shared: {
      key: "index-b", sourceUrl: "https://example.org/index-b", license: "CC BY 4.0", verified: false, updatedOn: "2026-10-01",
      fields: [COUNTRY, YEAR, SCORE, { key: "group", type: "string", label: { th: "กลุ่ม (A–D)", en: "Group (A–D)" } }],
      rows: [[2021, 0.55, "B"], [2023, 0.63, "B"], [2025, 0.71, "A"]].map(([year, score, group]) => ({ country: "AAA", year, score, group })),
    },
    th: { title: "ดัชนีตัวอย่าง ข", description: "ดัชนีสมมติอีกชุดหนึ่ง ยังไม่ได้ตรวจทาน", sourceName: "แหล่งข้อมูลตัวอย่าง ข", updateCycle: "ทุก 2 ปี" },
    en: { title: "Example index B", description: "Another made-up index, not yet checked.", sourceName: "Example source B", updateCycle: "Every two years" },
  },
];

// --- pages: every block type the template draws -------------------------------------------------------------------------
/** The pages in one locale. `img` is the uploaded image's id. */
function pages(en, img) {
  const t = (th, e) => (en ? e : th);
  const to = (path) => (en ? "/en" : "") + "/dgahub" + path; // links inside rich text are not localised by the template
  const made = t("ตัวเลขสมมติเพื่อการทดสอบ", "Made-up figures, for testing.");
  const stats = [
    { icon: "i-spark", value: "#24", label: t("อันดับดัชนี ก ปี 2026", "Index A rank, 2026") },
    { icon: "i-data", value: "0.734", label: t("คะแนนดัชนี ก ปี 2026", "Index A score, 2026") },
    { icon: "i-grid", value: "3", label: t("ชุดข้อมูล", "Datasets") },
    { icon: "i-shield", value: "A", label: t("กลุ่มดัชนี ข ปี 2025", "Index B group, 2025") },
  ];
  const rankChart = { __component: "block.chart", eyebrow: t("ดัชนี ก", "Index A"), title: t("อันดับดัชนี ก ของประเทศ ก", "Index A rank, Country A"),
    intro: made, datasetKey: "index-a", chartType: "line", xField: "year", yField: "rank", filter: "country=AAA", invertY: true, showTable: true };
  const scoreChart = { __component: "block.chart", eyebrow: t("ดัชนี ก", "Index A"), title: t("คะแนนดัชนี ก: สามประเทศ", "Index A score: three countries"),
    intro: made, datasetKey: "index-a", chartType: "line", xField: "year", yField: "score", seriesField: "country", showTable: true };
  const partsChart = { __component: "block.chart", eyebrow: t("ดัชนี ก", "Index A"), title: t("ดัชนีย่อย ปี 2026", "Sub-indices, 2026"),
    datasetKey: "index-a-parts", chartType: "bar", xField: "part", yField: "score", filter: "year=2026", showTable: true };
  const bChart = { __component: "block.chart", eyebrow: t("ดัชนี ข", "Index B"), title: t("ดัชนี ข ของประเทศ ก", "Index B, Country A"),
    datasetKey: "index-b", chartType: "bar", xField: "year", yField: "score", filter: "country=AAA", showTable: true };
  const hero = (kicker, heading, subheading, more = {}) => ({ __component: "block.hero", kicker, heading, subheading, align: "left", ...more });
  const card = (icon, title, text, url) => ({ icon, title, text, ...(url ? { url } : {}) });

  return [
    { slug: "home-blocks", title: t("เว็บไซต์ทดสอบเทมเพลต", "Template test site"),
      seoDescription: t("เว็บไซต์ตัวอย่างสำหรับทดสอบเทมเพลตของ WebX ด้วยเนื้อหาสมมติ", "A sample site for testing a WebX template with made-up content."),
      blocks: [
        { __component: "block.hero", kicker: t("เว็บไซต์ทดสอบ", "TEST SITE"), heading: t("ข้อมูลตัวอย่าง", "Sample data"), headingAccent: t("ในที่เดียว", "in one place"),
          subheading: t("ทุกตัวเลขในเว็บไซต์นี้เป็นตัวเลขสมมติเพื่อการทดสอบ", "Every figure on this site is made up, for testing."),
          ctaLabel: t("ดูดัชนี", "See the indices"), ctaUrl: "/dgahub/indices" },
        { __component: "block.stat-row", items: stats },
        { __component: "block.feature-grid", heading: t("เริ่มจากตรงนี้", "Start here"), columns: "4", items: [
          card("i-grid", t("ภาพรวม", "Overview"), t("เว็บไซต์นี้มีอะไรบ้าง", "What this site has"), "/dgahub/overview"),
          card("i-spark", t("ดัชนี", "Indices"), t("ดัชนีตัวอย่างสามชุด", "Three sample indices"), "/dgahub/indices"),
          card("i-data", t("ข้อมูลเปิด", "Open data"), t("ดาวน์โหลดเป็น CSV หรือ JSON", "Download as CSV or JSON"), "/dgahub/open-data"),
          card("i-users", t("บริการ", "Services"), t("บริการตัวอย่าง", "Sample services"), "/dgahub/services"),
        ] },
        rankChart,
        { __component: "block.assistant", eyebrow: "AI", title: t("ถามผู้ช่วย", "Ask the assistant"),
          intro: t("ผู้ช่วยตอบจากเนื้อหาในเว็บไซต์นี้", "The assistant answers from this site's content."),
          placeholder: t("เช่น คะแนนดัชนี ก", "e.g. Index A score"),
          suggestions: en ? ["What is index A?", "Where is the open data?"] : ["ดัชนี ก คืออะไร", "ข้อมูลเปิดอยู่ที่ไหน"],
          disclaimer: t("คำตอบอาจไม่ถูกต้อง โปรดตรวจสอบกับแหล่งข้อมูล", "Answers may be wrong; check the source.") },
        { __component: "block.news-panel", newsTabLabel: t("ข่าว", "News"), articleTabLabel: t("บทความ", "Articles") },
        { __component: "block.cta-banner", heading: t("ข้อมูลเปิดสำหรับการทดสอบ", "Open data for testing"),
          text: t("ทุกกราฟมีชุดข้อมูลให้ดาวน์โหลด", "Every chart has a dataset to download."), buttonLabel: t("ไปที่ข้อมูลเปิด", "Go to open data"),
          buttonUrl: "/dgahub/open-data", theme: "primary" },
      ] },
    { slug: "overview", title: t("ภาพรวม", "Overview"), seoDescription: t("ภาพรวมของเว็บไซต์ทดสอบ", "An overview of the test site."),
      blocks: [
        hero(t("ภาพรวม", "Overview"), t("เว็บไซต์นี้มีอะไรบ้าง", "What this site has"), t("หน้าตัวอย่างที่ใช้ทุกส่วนของเทมเพลต", "Sample pages that use every part of the template.")),
        { __component: "block.richtext", body: en
          ? "<h2>Milestones</h2><ol><li><strong>2020</strong> The first sample figures.</li><li><strong>2024</strong> A second index is added.</li><li><strong>2026</strong> Open data files for every index.</li></ol>"
          : "<h2>พัฒนาการ</h2><ol><li><strong>2020</strong> ตัวเลขตัวอย่างชุดแรก</li><li><strong>2024</strong> เพิ่มดัชนีชุดที่สอง</li><li><strong>2026</strong> ไฟล์ข้อมูลเปิดของทุกดัชนี</li></ol>" },
        { __component: "block.feature-grid", heading: t("องค์ประกอบ", "Parts"), columns: "3", items: [
          card("i-book", t("เนื้อหา", "Content"), t("หน้า ข่าว และคำถามที่พบบ่อย", "Pages, news and FAQ")),
          card("i-data", t("ข้อมูล", "Data"), t("ชุดข้อมูลและกราฟ", "Datasets and charts")),
          card("i-check", t("การตรวจสอบ", "Checks"), t("การเข้าถึงได้และลิงก์", "Accessibility and links")),
        ] },
        scoreChart,
        { __component: "block.image", image: img, caption: IMAGE.alt[en ? "en" : "th"], full: false },
        { __component: "block.blockquote", quote: t("ตัวเลขทุกตัวในเว็บไซต์นี้เป็นตัวเลขสมมติ", "Every figure on this site is made up."), attribution: t("ทีมทดสอบ", "The test team") },
      ] },
    { slug: "indices", title: t("ดัชนี", "Indices"), seoDescription: t("ดัชนีตัวอย่างสามชุด", "Three sample indices."),
      blocks: [
        hero(t("ดัชนี", "Indices"), t("ดัชนีตัวอย่างสามชุด", "Three sample indices"), t("ทุกกราฟมีตารางข้อมูลประกอบ", "Every chart has a data table."),
          { ctaLabel: t("เปิดแดชบอร์ด", "Open the dashboard"), ctaUrl: "/dgahub/dashboard" }),
        { ...scoreChart, yField: "rank", invertY: true, title: t("อันดับดัชนี ก: สามประเทศ", "Index A rank: three countries"), showTable: false },
        { ...partsChart, showTable: false },
        { ...bChart, showTable: false },
        { __component: "block.tabs", heading: t("เกี่ยวกับแต่ละดัชนี", "About each index"), layout: "accordion", items: [
          { title: t("ดัชนี ก", "Index A"), body: t("<p>ดัชนีสมมติ วัดทุก 2 ปี</p>", "<p>A made-up index, measured every two years.</p>") },
          { title: t("ดัชนีย่อยของดัชนี ก", "Index A's parts"), body: t("<p>สามด้านที่นำมาเฉลี่ยเป็นดัชนี ก</p>", "<p>Three parts averaged into index A.</p>") },
          { title: t("ดัชนี ข", "Index B"), body: t("<p>ดัชนีสมมติอีกชุดหนึ่ง แบ่งกลุ่ม A ถึง D</p>", "<p>Another made-up index, in groups A to D.</p>") },
        ] },
      ] },
    { slug: "dashboard", title: t("แดชบอร์ด", "Dashboard"), seoDescription: t("ตัวเลขสำคัญในหน้าเดียว", "Key figures on one page."),
      blocks: [
        hero(t("แดชบอร์ด", "Dashboard"), t("ตัวเลขสำคัญ", "Key figures"), made),
        { __component: "block.stat-row", items: stats },
        rankChart, scoreChart, partsChart, bChart,
        { __component: "block.cta-banner", heading: t("นำข้อมูลไปใช้ต่อ", "Reuse the data"), text: t("ดาวน์โหลดชุดข้อมูลเบื้องหลังทุกกราฟ", "Download the datasets behind every chart."),
          buttonLabel: t("ข้อมูลเปิด", "Open data"), buttonUrl: "/dgahub/open-data", theme: "dark" },
      ] },
    { slug: "policy", title: t("นโยบาย", "Policy"), seoDescription: t("นโยบายตัวอย่าง", "Sample policies."),
      blocks: [
        hero(t("นโยบาย", "Policy"), t("นโยบายและแผนตัวอย่าง", "Sample policies and plans"), t("ข้อความทั้งหมดเป็นตัวอย่าง", "All of this text is a sample.")),
        { __component: "block.tabs", heading: t("นโยบายหลัก", "Main policies"), layout: "accordion", items: [
          { title: t("นโยบายตัวอย่าง 1", "Sample policy 1"), body: t("<p>สรุปนโยบายตัวอย่างฉบับที่หนึ่ง</p>", "<p>A summary of the first sample policy.</p>") },
          { title: t("นโยบายตัวอย่าง 2", "Sample policy 2"), body: t("<p>สรุปนโยบายตัวอย่างฉบับที่สอง</p>", "<p>A summary of the second sample policy.</p>") },
        ] },
        { __component: "block.spacer", style: "line", size: "md" },
        { __component: "block.feature-grid", heading: t("แผนงาน", "Plans"), columns: "2", items: [
          card("i-doc", t("แผนตัวอย่าง ก", "Sample plan A"), t("ระยะ 5 ปี", "Five years")),
          card("i-doc", t("แผนตัวอย่าง ข", "Sample plan B"), t("ระยะ 3 ปี", "Three years")),
        ] },
      ] },
    { slug: "services", title: t("บริการ", "Services"), seoDescription: t("บริการตัวอย่าง", "Sample services."),
      blocks: [
        hero(t("บริการ", "Services"), t("บริการตัวอย่าง", "Sample services"), t("ลิงก์ไปยังเว็บไซต์ตัวอย่างภายนอก", "Links to an example website.")),
        { __component: "block.feature-grid", heading: t("บริการ", "Services"), columns: "3", items: [
          card("i-id", t("บริการตัวอย่าง 1", "Sample service 1"), t("ยื่นคำขอออนไลน์", "Apply online"), "https://example.org/service-1"),
          card("i-link", t("บริการตัวอย่าง 2", "Sample service 2"), t("ตรวจสอบสถานะ", "Check a status"), "https://example.org/service-2"),
          card("i-build", t("บริการตัวอย่าง 3", "Sample service 3"), t("นัดหมาย", "Book a time"), "https://example.org/service-3"),
        ] },
      ] },
    { slug: "knowledge", title: t("คลังความรู้", "Knowledge"), seoDescription: t("รายงาน คำถามที่พบบ่อย และอภิธานศัพท์", "Reports, FAQ and glossary."),
      blocks: [
        hero(t("คลังความรู้", "Knowledge"), t("รายงาน คำถาม และคำศัพท์", "Reports, questions and terms"), t("เนื้อหาตัวอย่าง", "Sample content.")),
        { __component: "block.feature-grid", heading: t("รายงาน", "Reports"), columns: "4", items: [1, 2, 3, 4].map((n) =>
          card("i-book", t(`รายงานตัวอย่าง ${n}`, `Sample report ${n}`), t("รายงานสมมติ", "A made-up report"))) },
        { __component: "block.faq", eyebrow: "FAQ", title: t("คำถามที่พบบ่อย", "Frequently asked questions") },
        { __component: "block.tabs", heading: t("อภิธานศัพท์", "Glossary"), layout: "accordion", items: [
          { title: t("ดัชนี", "Index"), body: t("<p>ตัวเลขที่สรุปหลายตัวชี้วัดเป็นค่าเดียว</p>", "<p>One number that sums up several measures.</p>") },
          { title: t("ชุดข้อมูล", "Dataset"), body: t("<p>ตารางข้อมูลที่อยู่เบื้องหลังกราฟ</p>", "<p>The table of data behind a chart.</p>") },
        ] },
        { __component: "block.spacer", style: "space", size: "md" },
      ] },
    { slug: "open-data", title: t("ข้อมูลเปิด", "Open data"), seoDescription: t("ชุดข้อมูลตัวอย่าง ดาวน์โหลดได้", "Sample datasets to download."),
      blocks: [
        hero(t("ข้อมูลเปิด", "Open data"), t("ข้อมูลเปิด", "Open data"), t("ทุกชุดข้อมูลเป็น CSV และ JSON", "Every dataset as CSV and JSON.")),
        { __component: "block.dataset-download", title: t("ชุดข้อมูล", "Datasets"), intro: made, showDictionary: true },
        { __component: "block.richtext", body: en
          ? `<h2>For developers</h2><p>The <a href="${to("/data/catalog.json")}">catalogue</a> lists every dataset and its files.</p>`
          : `<h2>สำหรับนักพัฒนา</h2><p><a href="${to("/data/catalog.json")}">แคตตาล็อก</a> รวบรวมทุกชุดข้อมูลและไฟล์</p>` },
        { __component: "block.embed", label: t("แผนภาพตัวอย่าง", "Sample diagram"), html:
          `<figure><svg role="img" aria-label="${t("แผนภาพตัวอย่าง: สามกล่องเรียงกัน", "Sample diagram: three boxes in a row")}" viewBox="0 0 300 60" width="300" height="60">` +
          `<rect x="5" y="10" width="80" height="40" fill="#0f766e"/><rect x="110" y="10" width="80" height="40" fill="#115e59"/><rect x="215" y="10" width="80" height="40" fill="#134e4a"/></svg>` +
          `<figcaption>${t("ฝังจากโค้ด HTML", "Embedded from HTML")}</figcaption></figure>` },
      ] },
    { slug: "about", title: t("เกี่ยวกับ", "About"), seoDescription: t("เกี่ยวกับเว็บไซต์ทดสอบ", "About the test site."),
      blocks: [
        hero(t("เกี่ยวกับ", "About"), t("เกี่ยวกับเว็บไซต์นี้", "About this site"), t("เว็บไซต์ทดสอบของ WebX", "A WebX test site.")),
        { __component: "block.richtext", body: en
          ? `<p>This site stands in for a real one when WebX's templates are tested. Its <a href="${to("/news")}">news</a> and figures are made up.</p>`
          : `<p>เว็บไซต์นี้ใช้แทนเว็บไซต์จริงเมื่อทดสอบเทมเพลตของ WebX <a href="${to("/news")}">ข่าว</a>และตัวเลขทั้งหมดเป็นของสมมติ</p>` },
        { __component: "block.spacer", style: "line", size: "sm" },
        { __component: "block.form", contentTypeUid: "api::contact-message.contact-message", mode: "submit", heading: t("ติดต่อเรา", "Contact us"),
          consentText: t("ยินยอมให้เก็บข้อมูลเพื่อตอบกลับ", "I agree to my details being kept to reply to me."),
          submitLabel: t("ส่งข้อความ", "Send"), successMessage: t("ได้รับข้อความแล้ว", "Message received.") },
      ] },
  ];
}

const NEWS = [
  { slug: "2026-11-20-sample-dataset", date: "2026-11-20", tag: "data",
    th: ["ประกาศตัวอย่าง: เปิดชุดข้อมูลใหม่", "ชุดข้อมูลสมมติชุดใหม่พร้อมให้ดาวน์โหลด"], en: ["Sample notice: a new dataset", "A new made-up dataset is ready to download."] },
  { slug: "2026-10-15-sample-event", date: "2026-10-15", tag: "event",
    th: ["กิจกรรมตัวอย่าง: วันข้อมูลเปิด", "กิจกรรมสมมติสำหรับการทดสอบ"], en: ["Sample event: an open data day", "A made-up event, for testing."] },
  { slug: "2026-09-01-sample-update", date: "2026-09-01", tag: "update",
    th: ["อัปเดตตัวอย่าง: ปรับปรุงหน้าเว็บ", "การปรับปรุงสมมติของเว็บไซต์ทดสอบ"], en: ["Sample update: page changes", "Made-up changes to the test site."] },
];

const FAQS = [
  { th: ["ตัวเลขในเว็บไซต์นี้มาจากไหน", "เป็นตัวเลขสมมติทั้งหมด ใช้เพื่อการทดสอบ"], en: ["Where do the figures come from?", "They are all made up, for testing."] },
  { th: ["ดาวน์โหลดข้อมูลได้อย่างไร", "ไปที่หน้าข้อมูลเปิด แล้วเลือก CSV หรือ JSON"], en: ["How do I download the data?", "Go to the open data page and pick CSV or JSON."] },
  { th: ["ใช้ข้อมูลซ้ำได้หรือไม่", "ได้ ภายใต้สัญญาอนุญาตของแต่ละชุดข้อมูล"], en: ["Can I reuse the data?", "Yes, under each dataset's licence."] },
];

// --- writing it -----------------------------------------------------------------------------------------------------------
/** Creates the Thai item, then its English version, unless the workspace already has one matching `match`. */
async function upsert(type, match, th, en, token) {
  const filter = Object.entries(match).map(([k, v]) => `filters[${k}][$eq]=${encodeURIComponent(v)}`).join("&");
  const found = await call("GET", `/api/${type}?${q({ tenant: TENANT, locale: "th" })}&${filter}&status=draft`, { token });
  if (found.data?.length) return "kept";
  const id = (await call("POST", `/api/${type}?${q({ tenant: TENANT, locale: "th" })}`, { token, body: { data: th } })).data.documentId;
  await call("PUT", `/api/${type}/${id}?${q({ tenant: TENANT, locale: "en" })}`, { token, body: { data: en } });
  return "created";
}

async function main() {
  const token = await apiToken();
  console.log(`workspace ${TENANT}: ${await ensureTenant(token)}`);
  console.log(`menu: ${await replaceMenu(token)}`);
  const img = await image(token);
  const tally = {};
  const add = (k, r) => { tally[k] ??= { created: 0, kept: 0 }; tally[k][r]++; };
  for (const d of DATASETS) add("datasets", await upsert("datasets", { key: d.shared.key }, { ...d.shared, ...d.th }, { ...d.shared, ...d.en }, token));
  const th = pages(false, img), en = pages(true, img);
  for (let i = 0; i < th.length; i++) add("pages", await upsert("pages", { slug: th[i].slug }, th[i], en[i], token));
  for (const n of NEWS) {
    const item = ([title, excerpt]) => ({ slug: n.slug, kind: "news", publishDate: n.date, tags: [n.tag], categoryLabel: n.tag, title, excerpt, body: `<p>${excerpt}</p>` });
    add("articles", await upsert("articles", { slug: n.slug }, item(n.th), item(n.en), token));
  }
  for (const [i, f] of FAQS.entries()) {
    add("faqs", await upsert("faqs", { order: i + 1 }, { question: f.th[0], answer: f.th[1], order: i + 1 }, { question: f.en[0], answer: f.en[1], order: i + 1 }, token));
  }
  for (const [k, v] of Object.entries(tally)) console.log(`${k}: created ${v.created}, kept ${v.kept}`);
  console.log("done.");
}

main().catch((e) => {
  console.error(e.cause?.code === "ECONNREFUSED" ? `Strapi is not running at ${STRAPI}` : e.message);
  process.exit(1);
});
