// dgahub template — one page of the Thailand Digital Government Hub. Everything
// shown comes from WebX for tenant "dgahub": the page's blocks, the menu, the
// footer columns, news, FAQ and datasets. Routes: app/dgahub (Thai) and
// app/en/dgahub (English). Search, open-data files, news, sitemap, 404, share
// image, dark mode and the offline note are WebX site-kit features
// (lib/site/*, components/site/*); this template only adds the design.
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getTenant, getPage, getNavItems, getHomeData, getDatasets, listPageSlugs, listTenants, type Locale } from "@/lib/cms";
import { defineSite } from "@/lib/site/config";
import { siteMetadata as kitMetadata } from "@/lib/site/metadata";
import { localizeHref, otherLocaleHref } from "@/lib/i18n";
import Header from "./Header";
import Footer from "./Footer";
import Blocks from "./Blocks";
import PreviewBridge from "./PreviewBridge";
import { accentVars } from "./theme";
import { jsonForScript } from "@/lib/sanitize";

/** The hub as a WebX site-kit site. Social-share image source:
 *  tools/webx/og-dgahub.html in DGA-WebPublic. */
export const site = defineSite({ tenant: "dgahub", homeSlug: "home-blocks", ogImage: "/assets/dgahub/og.png", icon: "/assets/dgahub/icon.svg" });

export const TENANT = site.tenant;
export const HOME_SLUG = site.homeSlug;
export const { base, pathOf, searchPath } = site;

/** Paths the template owns itself; a CMS page can't use these slugs. */
const RESERVED = new Set([HOME_SLUG, "preview", "search", "news", "data", "404"]);

export async function slugs(locale: Locale) {
  const s = (await listPageSlugs(TENANT, locale)).filter((x) => !RESERVED.has(x)).map((slug) => ({ slug }));
  // Next's static export treats an empty list as "missing generateStaticParams",
  // so a build with no hub content (no hub tenant, or a locale with no pages)
  // would fail. One "_" placeholder keeps it building; it renders notFound(),
  // as in news/[slug] and the gov-portal routes (check-export knows it).
  return s.length ? s : [{ slug: "_" }];
}

/** Draft preview for WebX Studio (PreviewBridge.tsx): the hub's real header,
 *  footer and styles around blocks Studio posts in. Not indexed, not linked. */
export async function Preview({ locale }: { locale: Locale }) {
  const [data, datasets] = await Promise.all([getHomeData(TENANT, site.engine, locale), getDatasets(TENANT, locale)]);
  return (
    <Shell locale={locale} path={base(locale) + "/preview"}>
      <PreviewBridge locale={locale} tenant={TENANT} home={base(locale)} datasets={datasets} articles={data.articles || []} faqs={data.faqs || []} />
    </Shell>
  );
}

export async function siteMetadata(locale: Locale, slug?: string): Promise<Metadata> {
  const metadata = await kitMetadata(site, locale, slug);
  // the home of a WebX without the hub (see hubDeployed) is not a page to index
  return !slug && !(await hubDeployed()) ? { ...metadata, robots: { index: false } } : metadata;
}

/** Whether this WebX has the hub's workspace at all. The public site is one build for every workspace, and the hub's
 *  routes are fixed, so a WebX without the hub (WebX's own CI, any deployment that is not DGA's) still exports its
 *  home; that home says the site is not set up here rather than failing the build, which would stop every other
 *  workspace from publishing. A hub workspace whose home has no blocks is still not found, which fails the build's
 *  export check, and a CMS that cannot answer still throws (listTenants), so neither publishes a broken hub. */
export async function hubDeployed(): Promise<boolean> {
  return (await listTenants()).some((t) => t.key === TENANT);
}

const NOT_SET_UP = {
  th: { title: "ยังไม่มีเว็บไซต์นี้ใน WebX นี้", body: "WebX นี้ไม่มีพื้นที่ทำงานของเว็บไซต์นี้ จึงยังไม่มีหน้าให้แสดง" },
  en: { title: "This site is not set up in this WebX", body: "This WebX has no workspace for this site, so it has no pages to show." },
};

/** The hub's home in a WebX without the hub's workspace (see hubDeployed). */
export function NotSetUp({ locale }: { locale: Locale }) {
  const T = NOT_SET_UP[locale];
  return (
    <div className="page-head">
      <div className="wrap">
        <h1>{T.title}</h1>
        <p>{T.body}</p>
      </div>
    </div>
  );
}

/** Header, prototype note, footer and brand colours around any page of the hub
 *  (CMS pages, search). `path` is the page's own path, used for the menu's
 *  current item and the TH/EN switch. */
export async function Shell({ locale, path, otherHref, children }: { locale: Locale; path: string; otherHref?: string; children: React.ReactNode }) {
  const [tenant, home, nav, datasets] = await Promise.all([
    getTenant(TENANT), getPage(TENANT, HOME_SLUG, locale), getNavItems(TENANT, locale), getDatasets(TENANT, locale),
  ]);
  const L = (v?: { th?: string; en?: string }) => (v ? v[locale] || v.th || "" : "");
  const siteName = String(home?.title || tenant?.name || TENANT);
  const owner = L(tenant?.brand?.orgName) || tenant?.name || "";
  const links = nav.map((n) => {
    const href = localizeHref(n.url, locale);
    return { label: n.label, href, newTab: n.openNewTab, current: href === path };
  });
  const updated = datasets.map((d) => d.updatedOn).filter(Boolean).sort().at(-1);
  const en = locale === "en";
  const org = {
    "@context": "https://schema.org", "@type": "GovernmentOrganization", name: owner,
    telephone: tenant?.contact?.phone, address: L(tenant?.contact?.address),
  };

  return (
    <div className="dgahub" style={accentVars(tenant?.brand?.primaryColor) as React.CSSProperties | undefined}>
      <Header locale={locale} siteName={siteName} owner={owner} home={base(locale)} links={links}
        otherHref={otherHref || otherLocaleHref(path, locale)} searchHref={searchPath(locale)} />
      <div className="prototype-note" role="note">
        {en ? "Prototype for review: content and figures are not final." : "ต้นแบบเพื่อการพิจารณา เนื้อหาและตัวเลขยังไม่ใช่ฉบับจริง"}
      </div>
      <main id="main-content" tabIndex={-1}>{children}</main>
      <Footer tenant={tenant || { key: TENANT, name: TENANT }} locale={locale} updated={updated} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonForScript(org) }} />
    </div>
  );
}

export default async function Site({ locale, slug }: { locale: Locale; slug?: string }) {
  const isHome = !slug || slug === HOME_SLUG;
  const [page, data, datasets] = await Promise.all([
    getPage(TENANT, slug || HOME_SLUG, locale),
    getHomeData(TENANT, site.engine, locale),
    getDatasets(TENANT, locale),
  ]);
  if (!page?.blocks?.length) {
    if (isHome && !(await hubDeployed())) {
      return <Shell locale={locale} path={pathOf(locale)}><NotSetUp locale={locale} /></Shell>;
    }
    notFound();
  }
  return (
    <Shell locale={locale} path={pathOf(locale, slug)}>
      <Blocks blocks={page.blocks} isHome={isHome} locale={locale} tenant={TENANT} home={base(locale)}
        datasets={datasets} articles={data.articles} faqs={data.faqs} />
    </Shell>
  );
}
