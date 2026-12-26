import {
    isBlockedAddress,
    normaliseSourceUrl,
    parseCsv,
    CatalogueSourceError,
} from "../src/services/catalogue-source";

/**
 * Importing a catalogue from a link.
 *
 * It is the one way to stock 73 chains without an Apify token or somebody
 * pasting several hundred rows of JSON by hand. It is also an outbound
 * request to an address typed into an admin form, which is the shape of
 * every server-side request forgery there has ever been: this process can
 * reach the cluster's own services and the node's metadata endpoint, where
 * the credentials are. The address guard is the whole reason this file
 * exists.
 */

describe("isBlockedAddress", () => {
    it("refuses the addresses that are ours rather than theirs", () => {
        for (const ip of [
            "127.0.0.1",
            "0.0.0.0",
            "10.0.0.5",
            "172.16.4.4",
            "172.31.255.255",
            "192.168.1.1",
            "100.64.0.1",
            "224.0.0.1",
            // The one that matters most: a cloud node's metadata service,
            // which answers with credentials to anybody who asks.
            "169.254.169.254",
        ]) {
            expect(isBlockedAddress(ip)).toBe(true);
        }
    });

    it("allows an ordinary public address", () => {
        for (const ip of ["8.8.8.8", "1.1.1.1", "151.101.1.140", "172.15.0.1", "172.32.0.1"]) {
            expect(isBlockedAddress(ip)).toBe(false);
        }
    });

    it("refuses the IPv6 equivalents, including a mapped loopback", () => {
        for (const ip of ["::1", "::", "fe80::1", "fc00::1", "fd12::3", "::ffff:127.0.0.1"]) {
            expect(isBlockedAddress(ip)).toBe(true);
        }
        expect(isBlockedAddress("2606:4700:4700::1111")).toBe(false);
    });

    it("refuses anything that is not an address at all", () => {
        expect(isBlockedAddress("not-an-ip")).toBe(true);
        expect(isBlockedAddress("")).toBe(true);
    });
});

describe("normaliseSourceUrl", () => {
    it("refuses anything that is not http", () => {
        for (const bad of ["file:///etc/passwd", "ftp://x/y", "gopher://x", "javascript:alert(1)"]) {
            expect(() => normaliseSourceUrl(bad)).toThrow(CatalogueSourceError);
        }
    });

    it("refuses something that is not a URL", () => {
        expect(() => normaliseSourceUrl("bananas")).toThrow(/does not look like a web address/);
    });

    it("turns the Apify page somebody is looking at into the rows behind it", () => {
        const url = normaliseSourceUrl("https://console.apify.com/storage/datasets/abc123XYZ");
        expect(url.toString()).toBe(
            "https://api.apify.com/v2/datasets/abc123XYZ/items?clean=true&format=json",
        );
    });

    it("adds clean and format to a bare dataset API link", () => {
        const url = normaliseSourceUrl("https://api.apify.com/v2/datasets/abc/items");
        expect(url.searchParams.get("clean")).toBe("true");
        expect(url.searchParams.get("format")).toBe("json");
    });

    it("leaves a caller's own choices alone", () => {
        const url = normaliseSourceUrl("https://api.apify.com/v2/datasets/abc/items?clean=false&format=csv");
        expect(url.searchParams.get("clean")).toBe("false");
        expect(url.searchParams.get("format")).toBe("csv");
    });

    it("passes an ordinary file link through untouched", () => {
        expect(normaliseSourceUrl("https://example.com/menu.json").toString())
            .toBe("https://example.com/menu.json");
    });
});

describe("parseCsv", () => {
    it("reads a spreadsheet export into rows keyed by the header", () => {
        const rows = parseCsv("name,price\nBananas,1.29\nMilk,3.49\n");
        expect(rows).toEqual([
            { name: "Bananas", price: "1.29" },
            { name: "Milk", price: "3.49" },
        ]);
    });

    it("handles a quoted field with a comma in it", () => {
        const rows = parseCsv('name,price\n"Bounty Paper Towels, 6 Rolls",14.99\n');
        expect(rows[0].name).toBe("Bounty Paper Towels, 6 Rolls");
    });

    it("handles a doubled quote inside a quoted field", () => {
        const rows = parseCsv('name\n"Lay\'s 13"" Party Size"\n');
        expect(rows[0].name).toBe(`Lay's 13" Party Size`);
    });

    it("handles a newline inside a quoted field", () => {
        const rows = parseCsv('name,note\n"Milk","cold\nchain"\n');
        expect(rows).toHaveLength(1);
        expect(rows[0].note).toBe("cold\nchain");
    });

    it("survives Windows line endings and a byte order mark", () => {
        const rows = parseCsv("\uFEFFname,price\r\nBananas,1.29\r\n");
        expect(rows).toEqual([{ name: "Bananas", price: "1.29" }]);
    });

    it("drops a blank line rather than importing an empty item", () => {
        const rows = parseCsv("name,price\nBananas,1.29\n\n\nMilk,3.49\n");
        expect(rows).toHaveLength(2);
    });

    it("fills a short row rather than losing the columns after it", () => {
        const rows = parseCsv("name,price,image\nBananas,1.29\n");
        expect(rows[0]).toEqual({ name: "Bananas", price: "1.29", image: "" });
    });

    it("refuses a file with no header", () => {
        expect(() => parseCsv("")).toThrow(/no header row/);
    });
});
