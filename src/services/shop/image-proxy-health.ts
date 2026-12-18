import axios from "axios";
import { AppDataSource } from "../../db/data-source";
import { ShopProduct } from "../../models/shop-product";
import { IMAGE_UPSTREAMS, shopImageUrl } from "../../config/shop-image-proxy";
import { createServiceLogger } from "../../utils/logger";

const log = createServiceLogger("ImageProxyHealth");

/**
 * Is the shop still serving its own product photos?
 *
 * The rewrite happens in the API and the bytes are fetched by an nginx block
 * that lives only on the VPS, in no repo. If that block is lost, to a rebuilt
 * config or a careless edit, the API keeps handing out URLs on our host and
 * every product picture on the shop becomes a 404 at once, silently. Nobody
 * would notice until sales stopped. So the dashboard asks the question out
 * loud: fetch one real product image the way a shopper would and say what
 * came back.
 *
 * It also counts the products whose image sits on a host we do not proxy,
 * which is how a new supplier would otherwise reintroduce the leak unnoticed.
 */

export interface ImageProxyHealth {
    /** True only when a real product photo came back as an image. */
    ok: boolean;
    status: number | null;
    contentType: string | null;
    bytes: number | null;
    /** HIT, MISS, or whatever nginx reported; null when the header is absent. */
    cache: string | null;
    /** The URL that was tested, which is the one a shopper would be given. */
    url: string | null;
    /**
     * True if the tested URL points anywhere but the shop's own host. That
     * covers both a rewrite that did not happen and a supplier we have no
     * entry for, which is the case this check was first written to miss.
     */
    leaks: boolean;
    /** How many hosts the proxy knows about. */
    upstreams: number;
    /** Live products whose image is on a host the proxy does not cover. */
    unproxied: number;
    error: string | null;
}

export class ImageProxyHealthService {
    private get productRepo() { return AppDataSource.getRepository(ShopProduct); }

    async check(): Promise<ImageProxyHealth> {
        const base: ImageProxyHealth = {
            ok: false, status: null, contentType: null, bytes: null, cache: null,
            url: null, leaks: false, upstreams: Object.keys(IMAGE_UPSTREAMS).length,
            unproxied: 0, error: null,
        };

        base.unproxied = await this.countUnproxied();

        const sample = await this.productRepo
            .createQueryBuilder("p")
            .select(["p.id", "p.image"])
            .where("p.isActive = true AND p.isFulfillable = true")
            .andWhere("p.image IS NOT NULL AND p.image <> ''")
            .orderBy("p.updatedAt", "DESC")
            .getOne();

        if (!sample?.image) {
            return { ...base, error: "No product has an image to test" };
        }

        const url = shopImageUrl(sample.image);
        if (!url) return { ...base, error: "The sample product's image is not a URL" };

        const leaks = !this.onShopHost(url);

        try {
            // HEAD, so a health check does not pull a photo through on every
            // dashboard load. validateStatus passes everything: a 404 is an
            // answer worth showing, not an exception to swallow.
            const res = await axios.head(url, { timeout: 8000, validateStatus: () => true });
            const contentType = String(res.headers["content-type"] || "") || null;
            return {
                ...base,
                url,
                leaks,
                status: res.status,
                contentType,
                bytes: Number(res.headers["content-length"]) || null,
                cache: String(res.headers["x-image-cache"] || "") || null,
                ok: res.status === 200 && !leaks && Boolean(contentType?.startsWith("image/")),
            };
        } catch (e) {
            log.warn("The image proxy did not answer", { url, error: (e as Error).message });
            return { ...base, url, leaks, error: (e as Error).message };
        }
    }

    /**
     * Is this URL served by the shop itself?
     *
     * Anything else is a leak, whether or not we recognise the host: a URL we
     * did not rewrite is a URL that names somebody else.
     */
    private onShopHost(url: string): boolean {
        if (!/^https?:\/\//i.test(url)) return true;
        const base = (process.env.SHOP_BASE_URL || "https://shopvelodash.com").replace(/\/+$/, "");
        try {
            return new URL(url).host.toLowerCase() === new URL(base).host.toLowerCase();
        } catch {
            return false;
        }
    }

    /** Live products whose image host has no entry in the proxy map. */
    private async countUnproxied(): Promise<number> {
        const hosts = Object.values(IMAGE_UPSTREAMS);
        const qb = this.productRepo
            .createQueryBuilder("p")
            .where("p.isActive = true AND p.isFulfillable = true")
            .andWhere("p.image IS NOT NULL AND p.image <> ''")
            .andWhere("p.image LIKE 'http%'");
        hosts.forEach((host, i) => {
            qb.andWhere(`p.image NOT LIKE :h${i}`, { [`h${i}`]: `%://${host}/%` });
        });
        return qb.getCount();
    }
}

export const imageProxyHealthService = new ImageProxyHealthService();
