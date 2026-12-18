import logger from "../utils/logger";

const log = logger.child({ service: "ShopImageProxy" });

/**
 * Serve product images from the shop's own host.
 *
 * Every product image was linked straight from the supplier's CDN, which put
 * their company name in the URL of all 1,530 product photos, all 7,926 gallery
 * photos and all 16,548 variant photos. That name appeared in the page source,
 * in the Google Merchant feed, in the og:image a link preview reads, and in
 * the properties panel of any image a shopper right-clicked. The storefront
 * says nothing about who fulfils an order, and an image URL should not say it
 * either.
 *
 * So the URL is rewritten to a path on shopvelodash.com and nginx fetches the
 * bytes. The prefix letters are deliberately meaningless: they are a lookup
 * key, not an abbreviation of anything, so nothing can be read off the URL.
 *
 * The nginx side lives in /etc/nginx/sites-available/shopvelodash.com and
 * /etc/nginx/conf.d/velodash-image-cache.conf, on the VPS and in no repo. The
 * two must agree: a key here with no location block there is a broken image on
 * every product that uses it.
 */

/** Lookup key in the public URL, to the host the bytes really come from. */
export const IMAGE_UPSTREAMS: Readonly<Record<string, string>> = {
    a: "file.zendrop.com",
};

/** The path every proxied image sits under. */
export const IMAGE_PROXY_BASE = "/i";

/** Host to key, built once from the map above. */
const KEY_BY_HOST = new Map(Object.entries(IMAGE_UPSTREAMS).map(([key, host]) => [host, key]));

/** Hosts already warned about, so one bad supplier does not flood the log. */
const warned = new Set<string>();

/** Where the storefront lives. Proxied URLs have to be absolute on that host. */
function shopBase(): string {
    return (process.env.SHOP_BASE_URL || "https://shopvelodash.com").replace(/\/+$/, "");
}

/**
 * The URL a shopper, a crawler or Google should be given for an image.
 *
 * A URL on a host we proxy comes back pointing at the shop. Anything else is
 * returned exactly as it was: our own assets and relative paths must keep
 * working, and silently dropping an image we do not recognise would leave a
 * product with no picture at all, which is worse than the leak. An unknown
 * external host is logged once so a new supplier does not go unnoticed.
 */
export function shopImageUrl(raw: string | null | undefined): string | null {
    const value = String(raw ?? "").trim();
    if (!value) return null;
    if (!/^https?:\/\//i.test(value)) return value;

    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return value;
    }

    const key = KEY_BY_HOST.get(url.hostname.toLowerCase());
    if (!key) {
        const base = shopBase();
        // Our own host is not a leak, and neither is a relative path.
        if (!base.endsWith(url.host) && !warned.has(url.hostname)) {
            warned.add(url.hostname);
            log.warn("A product image is served from a host the shop does not proxy", {
                host: url.hostname,
            });
        }
        return value;
    }

    // url.pathname is already normalised, so a dot segment in the stored URL
    // cannot survive into the one we hand out. Nothing can be walked out of
    // the upstream host either, because the host is fixed by the key.
    return `${shopBase()}${IMAGE_PROXY_BASE}/${key}${url.pathname}${url.search}`;
}

/** The same, for a list, dropping anything that resolves to nothing. */
export function shopImageUrls(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    return raw
        .map((u) => (typeof u === "string" ? shopImageUrl(u) : null))
        .filter((u): u is string => Boolean(u));
}
