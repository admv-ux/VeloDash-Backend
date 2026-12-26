import { ImageProber, probeKey, looksLikeImage, assertPicture } from "../src/services/image-probe";

jest.mock("../src/services/catalogue-source", () => ({
    assertPublicHost: jest.fn().mockResolvedValue(undefined),
}));

const { assertPublicHost } = require("../src/services/catalogue-source");

function reply(type: string | null, status = 200): any {
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: { get: (k: string) => (k.toLowerCase() === "content-type" ? type : null) },
    };
}

describe("probeKey", () => {
    it("keys on the host and the first two path segments", () => {
        expect(probeKey(new URL("https://target.scene7.com/is/image/Target/GUEST_1?wid=600")))
            .toBe("target.scene7.com/is/image");
        expect(probeKey(new URL("https://target.scene7.com/is/image/Target/GUEST_2?wid=90")))
            .toBe("target.scene7.com/is/image");
    });

    it("separates a photo route from a page route on the same host", () => {
        expect(probeKey(new URL("https://www.kroger.com/product/images/large/front/1")))
            .not.toBe(probeKey(new URL("https://www.kroger.com/p/some-item/0001")));
    });

    it("handles a bare host", () => {
        expect(probeKey(new URL("https://cdn.example.com"))).toBe("cdn.example.com/");
    });
});

describe("ImageProber", () => {
    const realFetch = global.fetch;

    afterEach(() => {
        global.fetch = realFetch;
        jest.clearAllMocks();
        (assertPublicHost as jest.Mock).mockResolvedValue(undefined);
    });

    it("believes a server that says image", async () => {
        global.fetch = jest.fn().mockResolvedValue(reply("image/jpeg")) as any;
        const prober = new ImageProber();
        await expect(prober.isImage("https://www.kroger.com/product/images/large/front/1")).resolves.toBe(true);
        expect(prober.probes).toBe(1);
    });

    it("does not count an SVG as a picture for the importer either", async () => {
        global.fetch = jest.fn().mockResolvedValue(reply("image/svg+xml")) as any;
        const prober = new ImageProber();
        await expect(prober.isImage("https://cdn.example.com/brand/mark")).resolves.toBe(false);
        await expect(prober.inspect("https://cdn.example.com/brand/mark")).resolves.toBe("vector");
    });

    it("refuses a server that says html", async () => {
        global.fetch = jest.fn().mockResolvedValue(reply("text/html; charset=utf-8")) as any;
        await expect(new ImageProber().isImage("https://www.walmart.com/ip/123")).resolves.toBe(false);
    });

    it("asks once per host and path shape, not once per row", async () => {
        global.fetch = jest.fn().mockResolvedValue(reply("image/webp")) as any;
        const prober = new ImageProber();
        for (let i = 0; i < 25; i++) {
            await prober.isImage(`https://target.scene7.com/is/image/Target/GUEST_${i}?wid=600`);
        }
        expect(prober.probes).toBe(1);
        expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it("asks again for a different route on the same host", async () => {
        global.fetch = jest.fn().mockResolvedValue(reply("image/png")) as any;
        const prober = new ImageProber();
        await prober.isImage("https://www.kroger.com/product/images/a");
        await prober.isImage("https://www.kroger.com/p/thing");
        expect(prober.probes).toBe(2);
    });

    it("falls back to a one byte GET when HEAD is refused", async () => {
        const fetchMock = jest
            .fn()
            .mockResolvedValueOnce(reply(null, 405))
            .mockResolvedValueOnce(reply("image/avif", 206));
        global.fetch = fetchMock as any;
        await expect(new ImageProber().isImage("https://cdn.example.com/x/y")).resolves.toBe(true);
        expect(fetchMock.mock.calls[0][1].method).toBe("HEAD");
        expect(fetchMock.mock.calls[1][1].method).toBe("GET");
        expect(fetchMock.mock.calls[1][1].headers.Range).toBe("bytes=0-0");
    });

    it("stops after the probe budget so one bad feed cannot stall an import", async () => {
        global.fetch = jest.fn().mockResolvedValue(reply("image/jpeg")) as any;
        const prober = new ImageProber();
        for (let i = 0; i < 60; i++) {
            await prober.isImage(`https://host${i}.example.com/a/b`);
        }
        expect(prober.probes).toBe(40);
    });

    it("never calls a blocked address", async () => {
        (assertPublicHost as jest.Mock).mockRejectedValue(new Error("nope"));
        const fetchMock = jest.fn();
        global.fetch = fetchMock as any;
        await expect(new ImageProber().isImage("http://169.254.169.254/latest/meta-data")).resolves.toBe(false);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("says no to a URL that is not a URL, without spending a probe", async () => {
        const fetchMock = jest.fn();
        global.fetch = fetchMock as any;
        const prober = new ImageProber();
        await expect(prober.isImage("not a url")).resolves.toBe(false);
        await expect(prober.isImage("ftp://example.com/a.jpg")).resolves.toBe(false);
        expect(prober.probes).toBe(0);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("treats a network failure as not an image rather than throwing", async () => {
        global.fetch = jest.fn().mockRejectedValue(new Error("ECONNRESET")) as any;
        await expect(new ImageProber().isImage("https://cdn.example.com/a/b")).resolves.toBe(false);
    });

    it("sends a generic user agent and no personal detail", async () => {
        const fetchMock = jest.fn().mockResolvedValue(reply("image/jpeg"));
        global.fetch = fetchMock as any;
        await new ImageProber().isImage("https://cdn.example.com/a/b");
        expect(fetchMock.mock.calls[0][1].headers["User-Agent"]).toBe("VeloDash-Catalogue-Import/1.0");
    });
});

describe("looksLikeImage", () => {
    it("settles the shapes without asking anybody", () => {
        for (const url of [
            "https://cdn.example.com/a/product.jpg",
            "https://cdn.example.com/x.PNG",
            "https://cdn.example.com/i?format=webp",
            "https://cdn.example.com/i?wid=600&fmt=webp",
            "https://target.scene7.com/is/image/Target/GUEST_abc?wid=600",
            // What an upload to our own storage comes back as. It must pass by
            // shape, because probing it would point an outbound request at our
            // own host and the guard would refuse it.
            "https://api.velocouriersvc.com/velo-uploads/products/user-1/abc.jpeg",
        ]) {
            expect(looksLikeImage(url)).toBe(url);
        }
    });

    it("does not settle a page, so it gets asked instead", () => {
        expect(looksLikeImage("https://share.google/mXKsRoi1m3zrvwBfq")).toBeNull();
        expect(looksLikeImage("https://worldvectorlogo.com/logo/costco-wholesale")).toBeNull();
        expect(looksLikeImage("https://www.walmart.com/ip/123")).toBeNull();
    });
});

describe("assertPicture", () => {
    const realFetch = global.fetch;
    afterEach(() => {
        global.fetch = realFetch;
        jest.clearAllMocks();
        (assertPublicHost as jest.Mock).mockResolvedValue(undefined);
    });

    it("asks even when the shape already says picture", async () => {
        const fetchMock = jest.fn().mockResolvedValue(reply("image/jpeg"));
        global.fetch = fetchMock as any;
        await expect(assertPicture("https://cdn.example.com/a.jpg")).resolves.toBe(
            "https://cdn.example.com/a.jpg",
        );
        expect(fetchMock).toHaveBeenCalled();
    });

    // The real one: upload.wikimedia.org only renders the thumbnail widths it
    // lists, and answers every other width with a 400 text/html page. The URL
    // still ends .png, so shape alone would have saved it and put a broken
    // mark on every Walmart storefront.
    it("refuses a .png address whose server answers with a page", async () => {
        global.fetch = jest.fn().mockResolvedValue(reply("text/html; charset=utf-8", 400)) as any;
        await expect(
            assertPicture(
                "https://upload.wikimedia.org/wikipedia/commons/thumb/b/b1/W.svg/640px-W.svg.png",
            ),
        ).rejects.toThrow(/not a picture/i);
    });

    it("keeps a picture address when the host will not answer us at all", async () => {
        global.fetch = jest.fn().mockRejectedValue(new Error("ETIMEDOUT")) as any;
        await expect(assertPicture("https://cdn.example.com/a.jpg")).resolves.toBe(
            "https://cdn.example.com/a.jpg",
        );
    });

    it("keeps a picture address when the host refuses robots", async () => {
        global.fetch = jest.fn().mockResolvedValue(reply("text/html", 403)) as any;
        await expect(assertPicture("https://www.kroger.com/i/a.jpg")).resolves.toBe(
            "https://www.kroger.com/i/a.jpg",
        );
    });

    it("refuses an extensionless link that could not be reached", async () => {
        global.fetch = jest.fn().mockRejectedValue(new Error("ETIMEDOUT")) as any;
        await expect(assertPicture("https://example.com/p/1")).rejects.toThrow(
            /could not be opened/i,
        );
    });

    it("refuses an SVG, which the app cannot draw", async () => {
        global.fetch = jest.fn().mockResolvedValue(reply("image/svg+xml")) as any;
        await expect(
            assertPicture("https://www.frysfood.com/cdn/images/freshCart.svg"),
        ).rejects.toThrow(/SVG/);
    });

    it("tells the operator what to use instead of the SVG", async () => {
        global.fetch = jest.fn().mockResolvedValue(reply("image/svg+xml")) as any;
        await expect(assertPicture("https://example.com/logo.svg")).rejects.toThrow(
            /PNG, JPG or WebP/i,
        );
    });

    it("never trusts the shape of a private address", async () => {
        (assertPublicHost as jest.Mock).mockRejectedValue(new Error("blocked"));
        const fetchMock = jest.fn();
        global.fetch = fetchMock as any;
        await expect(assertPicture("http://169.254.169.254/latest/meta-data.png")).rejects.toThrow(
            /not a picture/i,
        );
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("takes an extensionless link once its server says image", async () => {
        global.fetch = jest.fn().mockResolvedValue(reply("image/png")) as any;
        await expect(assertPicture("https://www.kroger.com/product/images/a")).resolves.toBe(
            "https://www.kroger.com/product/images/a",
        );
    });

    it("refuses the three marks that shipped as broken images", async () => {
        global.fetch = jest.fn().mockResolvedValue(reply("text/html")) as any;
        for (const url of [
            "https://share.google/mXKsRoi1m3zrvwBfq",
            "https://share.google/JCAZcF9gUrItxS9SB",
            "https://worldvectorlogo.com/logo/costco-wholesale",
        ]) {
            await expect(assertPicture(url)).rejects.toThrow(/not a picture/i);
        }
    });

    it("says what to do about it rather than only refusing", async () => {
        global.fetch = jest.fn().mockResolvedValue(reply("text/html")) as any;
        await expect(assertPicture("https://example.com/p/1")).rejects.toThrow(
            /copy the image address/i,
        );
    });

    it("refuses anything that is not an http link", async () => {
        await expect(assertPicture("not a url")).rejects.toThrow(/http or https/i);
        await expect(assertPicture("")).rejects.toThrow(/http or https/i);
        await expect(assertPicture("ftp://example.com/a.jpg")).rejects.toThrow(/http or https/i);
    });
});
