import axios from "axios";
import { ShopCatalogService, CatalogItem } from "./shop-catalog-service";
import { productPath } from "./sitemap-service";
import { createServiceLogger } from "../../utils/logger";

const log = createServiceLogger("Prerender");

/**
 * The storefront's head tags, written on the server.
 *
 * The shop is a single-page app: one index.html is served for all 1,533 URLs
 * in the sitemap, and the per-page title, description and structured data are
 * written afterwards by src/lib/seo.js. Google renders JavaScript so it sees
 * them. Nothing else does. Bing, DuckDuckGo and every link preview crawler
 * (Facebook, X, LinkedIn, WhatsApp, Slack) read the HTML as served, so to
 * them every product page in the catalogue is the identical page titled
 * "VeloDash Shop", and a shared product link previews as the wordmark.
 *
 * So nginx sends the indexable routes through here, and this fills the head
 * in before the HTML leaves the server. The page is otherwise untouched: the
 * same bundle loads, React hydrates as usual, and seo.js writes the same tags
 * over the top of these. If this service is unavailable nginx serves the
 * static file instead, which is exactly today's behaviour.
 */

/** The shell is one small file that changes only on deploy. */
export const SHELL_CACHE_MS = 10 * 60_000;

/** The region of index.html this service owns, markers included. */
export const SEO_START = "<!--seo:start-->";
export const SEO_END = "<!--seo:end-->";

export const SITE_NAME = "VeloDash Shop";

const DEFAULT_DESCRIPTION =
    "Shop thousands of products on VeloDash. Duty included, shipping shown before you pay, and no account needed to browse.";

/** Matches the storefront's page size, so a title's count means the same thing. */
const BROWSE_PAGE_SIZE = 24;

export function htmlEscape(value: string): string {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

/** Trim copy to what a search result will actually show. Mirrors seo.js. */
export function clamp(text: string | null | undefined, max = 160): string {
    const clean = String(text || "")
        .replace(/<[^>]*>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    if (clean.length <= max) return clean;
    const cut = clean.slice(0, max - 1);
    const lastSpace = cut.lastIndexOf(" ");
    return `${(lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

export interface HeadSpec {
    title: string;
    description?: string | null;
    /** Canonical path, or null for a page that should not be indexed. */
    path?: string | null;
    image?: string | null;
    type?: "website" | "product";
    noindex?: boolean;
    jsonLd?: unknown[];
}

/**
 * The head tags for one page.
 *
 * Every key is written on every page, the same as the client does, so a
 * crawler can never be served one page's title beside another page's image.
 */
export function buildHead(spec: HeadSpec, siteUrl: string): string {
    const base = siteUrl.replace(/\/+$/, "");
    const abs = (p?: string | null) => {
        if (!p) return `${base}/`;
        if (/^https?:\/\//i.test(p)) return p;
        return `${base}${p.startsWith("/") ? "" : "/"}${p}`;
    };

    const title = spec.title ? `${spec.title} | ${SITE_NAME}` : SITE_NAME;
    const description = clamp(spec.description || DEFAULT_DESCRIPTION);
    const url = abs(spec.path || "/");
    const image = abs(spec.image || "/velo-wordmark.png");
    const e = htmlEscape;

    const lines = [
        SEO_START,
        `<title>${e(title)}</title>`,
        `<meta name="description" content="${e(description)}" />`,
        `<meta name="robots" content="${spec.noindex ? "noindex, nofollow" : "index, follow"}" />`,
        `<link rel="sitemap" type="application/xml" href="/sitemap.xml" />`,
        `<meta property="og:site_name" content="${e(SITE_NAME)}" />`,
        `<meta property="og:title" content="${e(title)}" />`,
        `<meta property="og:description" content="${e(description)}" />`,
        `<meta property="og:type" content="${spec.type || "website"}" />`,
        `<meta property="og:url" content="${e(url)}" />`,
        `<meta property="og:image" content="${e(image)}" />`,
        `<meta name="twitter:card" content="summary_large_image" />`,
        `<meta name="twitter:title" content="${e(title)}" />`,
        `<meta name="twitter:description" content="${e(description)}" />`,
        `<meta name="twitter:image" content="${e(image)}" />`,
    ];

    // The client adds its canonical with data-seo so it can find it again. The
    // same marker here means hydration updates this one in place instead of
    // adding a second, and two canonicals make a search engine ignore both.
    if (!spec.noindex) lines.push(`<link rel="canonical" data-seo="1" href="${e(url)}" />`);

    for (const block of spec.jsonLd || []) {
        if (!block) continue;
        // A JSON string may legally contain "</script>", which would close the
        // tag early. Escaping the slash is the standard fix and leaves the
        // value identical once parsed.
        const json = JSON.stringify(block).replace(/<\//g, "<\\/");
        lines.push(`<script type="application/ld+json" data-seo-jsonld="1">${json}</script>`);
    }

    lines.push(SEO_END);
    return lines.join("\n    ");
}

/* ------------------------------------------------------------------ */
/* Structured data, matching src/lib/seo.js block for block.           */
/* ------------------------------------------------------------------ */

export function breadcrumbJsonLd(trail: { name: string; path: string }[], siteUrl: string): unknown {
    const base = siteUrl.replace(/\/+$/, "");
    return {
        "@context": "https://schema.org",
        "@type": "BreadcrumbList",
        itemListElement: trail.map((step, i) => ({
            "@type": "ListItem",
            position: i + 1,
            name: step.name,
            item: `${base}${step.path}`,
        })),
    };
}

export function productJsonLd(
    product: CatalogItem & { description?: string | null },
    siteUrl: string,
): unknown {
    const base = siteUrl.replace(/\/+$/, "");
    const images = (product.images?.length ? product.images : [product.image]).filter(Boolean);
    const prices = (product.variants || []).map((v) => Number(v.price)).filter((n) => n > 0);
    const url = `${base}${productPath(product.id, product.name)}`;
    // True for the United States only, and stated only there: the price
    // already contains delivery. Claiming it for a destination quoted
    // separately would put a price in search that checkout will not honour.
    const usShipping = {
        "@type": "OfferShippingDetails",
        shippingRate: { "@type": "MonetaryAmount", value: "0.00", currency: "USD" },
        shippingDestination: { "@type": "DefinedRegion", addressCountry: "US" },
    };
    const availability = `https://schema.org/${product.inStock ? "InStock" : "OutOfStock"}`;
    const offers =
        prices.length > 1
            ? {
                  "@type": "AggregateOffer",
                  priceCurrency: "USD",
                  lowPrice: Math.min(...prices).toFixed(2),
                  highPrice: Math.max(...prices).toFixed(2),
                  offerCount: prices.length,
                  availability,
                  url,
                  shippingDetails: usShipping,
              }
            : {
                  "@type": "Offer",
                  priceCurrency: "USD",
                  price: Number(product.price).toFixed(2),
                  availability,
                  url,
                  seller: { "@type": "Organization", name: SITE_NAME },
                  shippingDetails: usShipping,
              };

    return {
        "@context": "https://schema.org",
        "@type": "Product",
        name: product.name,
        ...(product.description ? { description: clamp(product.description, 400) } : {}),
        ...(images.length ? { image: images.slice(0, 8) } : {}),
        ...(product.categoryName ? { category: product.categoryName } : {}),
        sku: product.id,
        offers,
    };
}

export function itemListJsonLd(products: CatalogItem[], siteUrl: string): unknown {
    const base = siteUrl.replace(/\/+$/, "");
    return {
        "@context": "https://schema.org",
        "@type": "ItemList",
        numberOfItems: products.length,
        itemListElement: products.map((p, i) => ({
            "@type": "ListItem",
            position: i + 1,
            url: `${base}${productPath(p.id, p.name)}`,
            name: p.name,
        })),
    };
}

export function organisationJsonLd(siteUrl: string): unknown {
    const base = siteUrl.replace(/\/+$/, "");
    return {
        "@context": "https://schema.org",
        "@type": "OnlineStore",
        name: SITE_NAME,
        url: `${base}/`,
        logo: `${base}/velo-mark.png`,
        potentialAction: {
            "@type": "SearchAction",
            target: {
                "@type": "EntryPoint",
                urlTemplate: `${base}/browse?search={search_term_string}`,
            },
            "query-input": "required name=search_term_string",
        },
    };
}

/* ------------------------------------------------------------------ */

/** Copy for the pages that do not depend on the catalogue. */
const STATIC_PAGES: Record<string, { title: string; description: string }> = {
    "/": {
        title: "Thousands of products, delivered to your door",
        description:
            "Browse thousands of products on VeloDash. Duty included, delivery cost shown before you pay, and no account needed to shop.",
    },
    "/shipping": {
        title: "Shipping, duty and delivery times",
        description:
            "What delivery costs, where we ship, who pays the duty and how long a parcel takes to reach you.",
    },
    "/same-day": {
        title: "Same Day delivery from shops near you",
        description:
            "Groceries, pharmacy and hot food from shops in your city, delivered in a two hour window you pick. See which areas VeloDash covers today.",
    },
    "/sell": {
        title: "Sell with VeloDash",
        description:
            "Apply to list your products on VeloDash. No listing fee, and you are paid out on every order we deliver.",
    },
};

export interface RenderResult {
    html: string;
    /** 404 for a product that is gone, so a crawler is not told it exists. */
    status: number;
}

export class PrerenderService {
    private shellCache: { html: string; at: number; from: string } | null = null;
    private catalogCache: ShopCatalogService | null = null;

    /**
     * Built on first use, not at import: ShopCatalogService takes its
     * repositories in a field initializer, which runs before the data source
     * has connected.
     */
    private get catalog(): ShopCatalogService {
        if (!this.catalogCache) this.catalogCache = new ShopCatalogService();
        return this.catalogCache;
    }

    /** Drop the cached index.html, so the next request fetches the new build. */
    clearCache(): void {
        this.shellCache = null;
    }

    /**
     * index.html as the static site serves it.
     *
     * Fetched over HTTP rather than read from disk because the storefront's
     * files live on the web server and this runs in the cluster. nginx serves
     * /index.html from the filesystem and only proxies the page routes, so
     * this cannot call itself.
     */
    async shell(siteUrl: string): Promise<string> {
        const from = `${siteUrl.replace(/\/+$/, "")}/index.html`;
        if (this.shellCache && this.shellCache.from === from && Date.now() - this.shellCache.at < SHELL_CACHE_MS) {
            return this.shellCache.html;
        }
        const res = await axios.get<string>(from, {
            timeout: 5000,
            responseType: "text",
            // A proxy that helpfully returned JSON would be a very confusing
            // page, so only HTML is accepted.
            headers: { Accept: "text/html" },
            transformResponse: [(d) => d],
        });
        const html = String(res.data || "");
        if (!html.includes(SEO_START) || !html.includes(SEO_END)) {
            throw new Error("index.html has no seo markers to fill");
        }
        this.shellCache = { html, at: Date.now(), from };
        log.info("Fetched the storefront shell", { from, bytes: html.length });
        return html;
    }

    /** The shell with its seo region replaced. */
    private fill(shell: string, head: string): string {
        const start = shell.indexOf(SEO_START);
        const end = shell.indexOf(SEO_END);
        return shell.slice(0, start) + head + shell.slice(end + SEO_END.length);
    }

    /**
     * Render one storefront path.
     *
     * Returns null when the path is not one this service handles, so the
     * caller can hand it back to the static site untouched.
     */
    async render(
        path: string,
        query: Record<string, string | undefined>,
        siteUrl: string,
    ): Promise<RenderResult | null> {
        const spec = await this.specFor(path, query, siteUrl);
        if (!spec) return null;
        const shell = await this.shell(siteUrl);
        return { html: this.fill(shell, buildHead(spec.head, siteUrl)), status: spec.status };
    }

    private async specFor(
        path: string,
        query: Record<string, string | undefined>,
        siteUrl: string,
    ): Promise<{ head: HeadSpec; status: number } | null> {
        const clean = path.split("?")[0].replace(/\/+$/, "") || "/";

        const product = /^\/product\/([^/]+)/.exec(clean);
        if (product) return this.productSpec(decodeURIComponent(product[1]), siteUrl);

        if (clean === "/browse") return this.browseSpec(query, siteUrl);

        const stat = STATIC_PAGES[clean];
        if (stat) {
            const trail =
                clean === "/"
                    ? [{ name: "Shop", path: "/" }]
                    : [
                          { name: "Shop", path: "/" },
                          { name: stat.title, path: clean },
                      ];
            return {
                status: 200,
                head: {
                    title: stat.title,
                    description: stat.description,
                    path: clean,
                    jsonLd:
                        clean === "/"
                            ? [organisationJsonLd(siteUrl), breadcrumbJsonLd(trail, siteUrl)]
                            : [breadcrumbJsonLd(trail, siteUrl)],
                },
            };
        }

        return null;
    }

    private async productSpec(id: string, siteUrl: string) {
        const product = await this.catalog.getById(id);
        if (!product) {
            // A crawler asking for a product that is gone is told it is gone,
            // and is told not to index the page it gets. The app still loads
            // and shows its own "we could not find it" page.
            return {
                status: 404,
                head: {
                    title: "Product not found",
                    description: "This product is no longer listed on VeloDash.",
                    noindex: true,
                },
            };
        }

        const trail = [
            { name: "Shop", path: "/" },
            { name: "All products", path: "/browse" },
            ...(product.categoryName && product.categoryId
                ? [{ name: product.categoryName, path: `/browse?categoryId=${product.categoryId}` }]
                : []),
            { name: product.name, path: productPath(product.id, product.name) },
        ];

        return {
            status: 200,
            head: {
                title: product.name,
                description:
                    product.description ||
                    `${product.name} on VeloDash. Duty included and delivery cost shown before you pay.`,
                path: productPath(product.id, product.name),
                image: product.image,
                type: "product" as const,
                jsonLd: [productJsonLd(product, siteUrl), breadcrumbJsonLd(trail, siteUrl)],
            },
        };
    }

    private async browseSpec(query: Record<string, string | undefined>, siteUrl: string) {
        const categoryId = Number(query.categoryId) || 0;
        const page = Math.max(1, Number(query.page) || 1);
        const search = query.search || "";
        // The storefront keeps these views out of the index: a search box can
        // generate them without end, and a price slice is the same products in
        // a different order. The canonical has to agree with it exactly.
        const thinView = Boolean(search || query.minPrice || query.maxPrice || query.sort);

        const listed = await this.catalog.list({
            ...(categoryId ? { categoryId } : {}),
            ...(search ? { search } : {}),
            page,
            limit: BROWSE_PAGE_SIZE,
        });
        const products = listed.products || [];
        const total = Number(listed.total) || 0;

        const categories = categoryId ? await this.catalog.categories() : [];
        const categoryName = categories.find((c: { id: number }) => c.id === categoryId)?.name || null;

        const cheapest = products.reduce(
            (low: number, p: CatalogItem) =>
                Number(p.price) > 0 && (low === 0 || Number(p.price) < low) ? Number(p.price) : low,
            0,
        );
        const fromPrice = cheapest > 0 ? `from $${cheapest.toFixed(2)}` : "";
        const count = total > 0 ? total.toLocaleString("en-US") : "";
        const heading = search ? `Results for "${search}"` : categoryName || "All products";

        const canonicalPath = thinView
            ? "/browse"
            : `/browse${categoryId ? `?categoryId=${categoryId}` : ""}${
                  page > 1 ? `${categoryId ? "&" : "?"}page=${page}` : ""
              }`;

        const title =
            page > 1
                ? `${heading} (page ${page})`
                : categoryName && total > 0
                  ? `${categoryName}, ${count} products ${fromPrice}`.trim()
                  : heading;

        const description = categoryName
            ? `${count} ${categoryName.toLowerCase()} products ${fromPrice}, duty included and delivery shown before you pay. Free delivery in the United States, and no account needed to browse.`
            : `${count ? `${count} products. ` : ""}Browse the full VeloDash catalogue by category and price, with duty included and free delivery in the United States.`;

        const trail = categoryName
            ? [
                  { name: "Shop", path: "/" },
                  { name: "All products", path: "/browse" },
                  { name: categoryName, path: `/browse?categoryId=${categoryId}` },
              ]
            : [
                  { name: "Shop", path: "/" },
                  { name: "All products", path: "/browse" },
              ];

        return {
            status: 200,
            head: {
                title,
                description,
                path: canonicalPath,
                image: products[0]?.image,
                noindex: thinView,
                jsonLd: [
                    breadcrumbJsonLd(trail, siteUrl),
                    ...(products.length ? [itemListJsonLd(products, siteUrl)] : []),
                ],
            },
        };
    }
}

export const prerenderService = new PrerenderService();
