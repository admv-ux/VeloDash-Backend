import axios from "axios";
import { AppDataSource } from "../src/db/data-source";
import { ImageProxyHealthService } from "../src/services/shop/image-proxy-health";

jest.mock("axios");
const mockedAxios = axios as jest.Mocked<typeof axios>;

/**
 * The nginx block that fetches product photos lives only on the VPS. If it is
 * lost the API keeps handing out URLs on our host and every picture on the
 * shop 404s at once, with nothing to say so. This check is the thing that
 * says so, which makes a false "ok" the worst outcome here.
 */

const wire = (opts: { product?: any; count?: number } = {}) => {
    const qb: any = {
        select: jest.fn(() => qb),
        where: jest.fn(() => qb),
        andWhere: jest.fn(() => qb),
        orderBy: jest.fn(() => qb),
        getOne: jest.fn().mockResolvedValue(
            opts.product === undefined
                ? { id: "p1", image: "https://file.zendrop.com/products/a/b/c.webp" }
                : opts.product),
        getCount: jest.fn().mockResolvedValue(opts.count ?? 0),
    };
    jest.spyOn(AppDataSource, "getRepository").mockReturnValue({
        createQueryBuilder: jest.fn(() => qb),
    } as any);
    return new ImageProxyHealthService();
};

const head = (headers: Record<string, string>, status = 200) =>
    mockedAxios.head.mockResolvedValue({ status, headers } as any);

afterEach(() => {
    jest.restoreAllMocks();
    mockedAxios.head.mockReset();
});

describe("ImageProxyHealthService", () => {
    it("says ok when a real photo comes back as an image", async () => {
        const service = wire();
        head({ "content-type": "image/webp", "content-length": "83328", "x-image-cache": "HIT" });
        const out = await service.check();
        expect(out.ok).toBe(true);
        expect(out.status).toBe(200);
        expect(out.contentType).toBe("image/webp");
        expect(out.bytes).toBe(83328);
        expect(out.cache).toBe("HIT");
        expect(out.leaks).toBe(false);
    });

    it("tests the URL a shopper would actually be given", async () => {
        const service = wire();
        head({ "content-type": "image/webp" });
        const out = await service.check();
        expect(out.url).toBe("https://shopvelodash.com/i/a/products/a/b/c.webp");
        expect(mockedAxios.head.mock.calls[0][0]).toBe(out.url);
    });

    it("is not ok when the nginx block is gone and the photo 404s", async () => {
        const service = wire();
        head({ "content-type": "text/html" }, 404);
        const out = await service.check();
        expect(out.ok).toBe(false);
        expect(out.status).toBe(404);
    });

    it("is not ok when something answers 200 with a page instead of a picture", async () => {
        // A missing location falls through to the single page app, which
        // answers 200 with index.html. That must not read as healthy.
        const service = wire();
        head({ "content-type": "text/html; charset=utf-8" }, 200);
        const out = await service.check();
        expect(out.ok).toBe(false);
        expect(out.contentType).toBe("text/html; charset=utf-8");
    });

    it("is not ok when the URL points anywhere but our own host", async () => {
        const service = wire({ product: { id: "p1", image: "https://cdn.example.com/x.webp" } });
        head({ "content-type": "image/webp" });
        const out = await service.check();
        // A host with no entry in the map is passed through untouched, so the
        // URL handed out is somebody else's. The picture loads, which is why
        // only this flag would catch it.
        expect(out.url).toBe("https://cdn.example.com/x.webp");
        expect(out.leaks).toBe(true);
        expect(out.ok).toBe(false);
    });

    it("does not call our own host a leak", async () => {
        const service = wire();
        head({ "content-type": "image/webp" });
        const out = await service.check();
        expect(out.url?.startsWith("https://shopvelodash.com/")).toBe(true);
        expect(out.leaks).toBe(false);
    });

    it("counts the live products the proxy does not cover", async () => {
        const service = wire({ count: 12 });
        head({ "content-type": "image/webp" });
        expect((await service.check()).unproxied).toBe(12);
    });

    it("reports how many hosts it knows about", async () => {
        const service = wire();
        head({ "content-type": "image/webp" });
        expect((await service.check()).upstreams).toBeGreaterThan(0);
    });

    it("reports a network failure rather than throwing", async () => {
        const service = wire();
        mockedAxios.head.mockRejectedValue(new Error("connect ETIMEDOUT"));
        const out = await service.check();
        expect(out.ok).toBe(false);
        expect(out.error).toBe("connect ETIMEDOUT");
        expect(out.url).toContain("/i/a/");
    });

    it("says plainly when there is nothing to test", async () => {
        const service = wire({ product: null });
        const out = await service.check();
        expect(out.ok).toBe(false);
        expect(out.error).toBe("No product has an image to test");
        expect(mockedAxios.head).not.toHaveBeenCalled();
    });

    it("still counts the unproxied ones when there is nothing to test", async () => {
        const service = wire({ product: null, count: 5 });
        expect((await service.check()).unproxied).toBe(5);
    });

    it("does not pull the bytes through on every dashboard load", async () => {
        const service = wire();
        head({ "content-type": "image/webp" });
        await service.check();
        expect(mockedAxios.head).toHaveBeenCalledTimes(1);
        expect(mockedAxios.get).not.toHaveBeenCalled();
    });
});
