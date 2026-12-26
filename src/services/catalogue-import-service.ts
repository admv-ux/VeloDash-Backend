import { AppDataSource } from "../db/data-source";
import { Product } from "../models/product";
import { MerchantProfile, FulfillmentType, MerchantVerificationStatus } from "../models/merchant-profile";
import { createServiceLogger } from "../utils/logger";
import { restrictedReason } from "../config/restricted-items";
import { ProductCategory as ProductCategoryEntity } from "../models/product-category";
import { ConciergeTier, screenForTier } from "../config/concierge-chains";
import { ConciergeService, conciergeService, itemImageKey, chainItemKey } from "./concierge-service";
import { ImageProber } from "./image-probe";

const log = createServiceLogger("CatalogueImport");

/**
 * Bringing a scraped store catalogue in.
 *
 * The source is an Apify run exported as JSON: a grocer, a restaurant,
 * whatever the actor was pointed at. This service does three things to it,
 * and deliberately nothing else: mark the store as one we buy from, apply the
 * price buffer, and upsert the items.
 *
 * It is NOT a scraper. Scraping happens outside, on a schedule we control by
 * hand, and the output is handed here. That split means a change at a store's
 * end breaks an import run rather than the platform.
 */

/** What one scraped item has to look like by the time it reaches us. */
export interface ScrapedProduct {
    /** The store's own identifier. What makes a re-import an update. */
    externalId: string;
    name: string;
    /** The store's shelf price, before our buffer. */
    price: number;
    description?: string | null;
    imageUrl?: string | null;
    category?: string | null;
    inStock?: boolean;
    /** A real count, when the export carried one. Usually it does not. */
    stock?: number | null;
}

export interface ImportStoreInput {
    /** An existing merchant user id. The store must already exist. */
    merchantId: string;
    storeZipCode: string;
    storeAddress?: string | null;
    /**
     * Percent added to every shelf price, covering the drift between what the
     * scrape saw and what the store charges when we actually buy it. The
     * brief asks for 6-8.
     */
    priceBufferPercent?: number;
    /**
     * Percent taken OFF every price before the buffer, for a menu scraped
     * from a delivery aggregator rather than the store itself.
     *
     * UberEats and DoorDash menus are marked up over the counter price: the
     * restaurant raises them to cover the aggregator's cut. Import those
     * figures untouched and we list a burrito above what the branch charges,
     * on top of our own buffer. 0 for anything scraped from the store.
     */
    aggregatorDiscountPercent?: number;
    currency?: string;
    /** Already in our shape. Use this OR rows, not both. */
    products?: ScrapedProduct[];
    /**
     * Straight out of an Apify export, in whatever shape the actor emits.
     * Normalised here, so there is one implementation of the field guessing
     * and it is the one with tests around it.
     */
    rows?: unknown[];
    /**
     * Read the file, report exactly what would happen, write nothing. What
     * the admin screen calls before importing, so a mis-read price is caught
     * before it reaches the catalogue rather than after.
     */
    dryRun?: boolean;
    /**
     * Drop alcohol, tobacco, lottery and anything needing a pharmacist or an
     * ID check. On unless the caller says otherwise: a full CVS or Walmart
     * export carries all of them, and the cost of letting one through is a
     * driver refused at the counter holding a paid order.
     */
    excludeRestricted?: boolean;
}

export interface ImportResult {
    storeId: string;
    created: number;
    updated: number;
    skipped: Array<{ externalId: string; reason: string }>;
    /** How many of the skips were restricted goods rather than bad rows. */
    restrictedSkipped: number;
    /** Image fields that did not point at an image file, so were not stored. */
    imagesIgnored: number;
    /** The first few of those URLs, so the operator can see what the feed sent. */
    imagesIgnoredSample: string[];
    /** Items given the desk's own picture because the menu carried none. */
    imagesFromLibrary: number;
    /** Pictures this import added to the library for every other branch. */
    imagesLearned: number;
    /** Shelves registered as browsable categories by this run. */
    categoriesAdded: number;
    /** Which screen those shelves now appear on. */
    categoryType: string;
    priceBufferPercent: number;
    /** What came off an aggregator's menu price before the buffer went on. */
    aggregatorDiscountPercent: number;
    dryRun?: boolean;
    /**
     * The first few items as we read them, with the price at each step. The
     * operator checks these before committing.
     */
    sample?: Array<{
        name: string;
        /** What the file said, before anything was done to it. */
        sourcePrice: number;
        /** The counter price, after an aggregator markup came off. */
        shelfPrice: number;
        listedPrice: number;
    }>;
}

/** The brief's midpoint. Overridable per run. */
export const DEFAULT_PRICE_BUFFER_PERCENT = 7;

/**
 * What an aggregator menu is typically marked up by over the counter price.
 *
 * One figure rather than a table per chain: the markup is the aggregator's
 * commission, which is set by the aggregator and lands within a point or two
 * of this everywhere. The operator can override it per import, which is where
 * a chain that is plainly different gets handled.
 */
export const DEFAULT_AGGREGATOR_DISCOUNT_PERCENT = 15;

/**
 * The counter price, worked back out of an aggregator's menu price.
 *
 * Taking 15% off a price that was marked up by 15% does not return the
 * original, it lands a little under: 10.00 marked up is 11.50, and 11.50 less
 * 15% is 9.78. Under is the safe side here, because the buffer is applied
 * afterwards and puts it back above the counter.
 */
export function strippedPrice(menuPrice: number, discountPercent: number): number {
    if (!(discountPercent > 0)) return menuPrice;
    const stripped = menuPrice * (1 - discountPercent / 100);
    // Floating point again: 7.99 * 0.85 is 6.7915000000000005, and a price
    // carried at that precision rounds oddly later.
    return Number(Math.max(0.01, stripped).toFixed(2));
}

/**
 * A scrape run that is too large is usually a sign the actor was pointed at a
 * whole site rather than a store, and importing it would bury the catalogue.
 * The brief asks for 100-200 per store to start with.
 */
export const MAX_PRODUCTS_PER_IMPORT = 500;

/**
 * What a concierge item's stock count is set to when the scrape says it is
 * on the shelf.
 *
 * We do not know how many a store has, and we never will: the shelf is the
 * stock and we find out when we try to buy it. The count used to be zero to
 * say "not tracked", but every screen that shows a product reads zero as
 * "none left", so the items imported and then looked sold out. A number well
 * above any real basket says "available" to all of them without pretending
 * to a figure we do not have. Nothing shows the count for these stores.
 */
export const CONCIERGE_STOCK_UNITS = 50;

/**
 * The stock count to save for a scraped item.
 *
 * In order of what we actually know:
 *   a real count from the export, when there is one, is the truth;
 *   an explicit "not available" means none, which hides it;
 *   otherwise it is on the shelf, and the default stands in for a number
 *   nobody can know without walking the aisle.
 *
 * The last case is the common one, and it is why this exists: defaulting to
 * zero imported thousands of items that were all immediately unorderable.
 */
export function stockForImport(raw: { stock?: number | null; inStock?: boolean }): number {
    if (typeof raw.stock === "number" && raw.stock > 0) return Math.floor(raw.stock);
    if (raw.inStock === false) return 0;
    // An explicit zero count with nothing saying it is unavailable is still
    // out of stock: the export knew the number and the number was none.
    if (raw.stock === 0) return 0;
    return CONCIERGE_STOCK_UNITS;
}

/** An image file, rather than a page that happens to have pictures on it. */
const IMAGE_PATH = /\.(jpe?g|png|webp|gif|avif)$/i;
const IMAGE_QUERY = /(^|&)(format|fmt|fm|ext)=(jpe?g|png|webp|avif|gif)(&|$)/i;
/**
 * Adobe Scene7, which Target, Lowe's, Office Depot and a long tail of other
 * chains all serve photos from. The path carries no extension and the query
 * is often only a width, so neither rule above sees it, and every Target
 * import loses every picture.
 */
const IMAGE_ROUTE = /\/is\/image\//i;

/**
 * The image URL, if it actually points at an image.
 *
 * A scrape often carries the retailer's home page in an image field. Storing
 * it gives a grey box on every card with nothing to say why, so it is
 * dropped here and counted, which at least makes the reason visible on a dry
 * run.
 */
export function pickImageUrl(row: Record<string, unknown>, keys: readonly string[]): string | null {
    for (const key of keys) {
        const value = row[key];
        if (value === undefined || value === null || value === "") continue;
        // An actor may hand back one URL or a gallery; both are tried in
        // order, so a page link sitting in front of a real photo does not
        // cost us the photo.
        const candidates = Array.isArray(value) ? value : [value];
        for (const candidate of candidates) {
            const url = directImageUrl(candidate);
            if (url) return url;
        }
    }
    return null;
}

export function directImageUrl(raw: unknown): string | null {
    if (typeof raw !== "string") return null;
    const value = raw.trim();
    if (!/^https?:\/\//i.test(value)) return null;
    try {
        const url = new URL(value);
        if (IMAGE_PATH.test(url.pathname)) return value;
        if (IMAGE_ROUTE.test(url.pathname)) return value;
        if (IMAGE_QUERY.test(url.search.replace(/^\?/, ""))) return value;
        return null;
    } catch {
        return null;
    }
}

/**
 * Shelf price plus the buffer, rounded up to the next .99.
 *
 * Two jobs in one figure. The buffer covers the drift between the shelf a
 * scrape saw and the till we actually pay at. The .99 is what protects the
 * virtual card limit: the brief asks for a price that is always comfortably
 * above what the store will charge, and a round-to-the-cent figure can sit a
 * few cents under it after a midweek price change.
 *
 * It is a markup as well as a buffer, and on cheap goods a large one: a 69c
 * item lists at 99c. That is the chosen pricing, not an accident.
 */
export function bufferedPrice(shelfPrice: number, bufferPercent: number): number {
    // A zero buffer means the operator wants the shelf price, not a rounding
    // style. Without this, turning the buffer off would still move a $12.34
    // item to $12.99, which is the opposite of what switching it off reads as.
    if (!(bufferPercent > 0)) return Number(shelfPrice.toFixed(2));

    const withBuffer = shelfPrice * (1 + bufferPercent / 100);

    // Settle the floating-point noise BEFORE rounding up. 50 * 1.10 is
    // 55.00000000000001 in binary, and ceiling THAT lands on 56, so the item
    // lists at 55.99 instead of 54.99. Rounding to whole dollars makes this
    // mistake cost a dollar rather than a cent.
    const settled = Number(withBuffer.toFixed(6));
    const price = Math.ceil(settled) - 0.01;

    // The .99 is a rounding style, not a licence to charge less than we pay.
    // A buffered price landing exactly on a whole dollar would otherwise come
    // back a cent BELOW the shelf.
    return Number(Math.max(price, shelfPrice).toFixed(2));
}

/**
 * The tag a scraped item is filed under.
 *
 * Kept as free text to match the rest of the catalogue, where `category` is
 * mixed-case free text and must never be matched case-sensitively.
 */
function normaliseCategory(raw: string | null | undefined): string | null {
    const trimmed = (raw ?? "").trim();
    return trimmed.length ? trimmed.slice(0, 100) : null;
}

/**
 * Which screen a shelf belongs on, from the store's tier.
 *
 * The app asks for products by TYPE ("grocery", "food", "pharmacy") and the
 * answer comes from `product_categories.type`. Nothing was ever writing
 * those rows for an imported shelf, so the grocery screen resolved to no
 * categories at all and showed an empty page while the same items were
 * perfectly reachable by typing "Dairy & Eggs" into the category route.
 */
export function categoryTypeForTier(tier: ConciergeTier | null | undefined): string {
    return screenForTier(tier) ?? "marketplace";
}

/** A URL-safe slug for a shelf name a scrape handed us. */
export function categorySlug(name: string): string {
    return name
        .toLowerCase()
        .replace(/&/g, " and ")
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 100);
}

/**
 * The keys the common grocery and restaurant actors use, in order of trust.
 *
 * Every actor names its fields differently and none of them are going to
 * change for us, so the mapping lives here rather than in a per-actor
 * adapter. A field this does not recognise means the item is rejected with a
 * reason, never imported with a guessed price.
 */
const FIELD_ALIASES = {
    externalId: ["externalId", "id", "productId", "sku", "itemId", "product_id", "url"],
    name: ["name", "title", "productName", "itemName", "product_name"],
    price: ["price", "currentPrice", "salePrice", "amount", "priceValue", "final_price"],
    description: ["description", "desc", "details", "subtitle"],
    // Tried in this order, and the first that holds an actual image file
    // wins. Order matters: an actor often carries both a usable CDN link and
    // a link to the product page, and whichever is checked first decides
    // whether the card has a picture on it.
    imageUrl: [
        "image", "imageUrl", "thumbnail", "images",
        "imageSrc", "image_url", "thumbnailUrl", "mainImage", "photo",
    ],
    category: ["category", "categoryName", "department", "aisle", "category_name"],
    inStock: ["inStock", "available", "isAvailable", "in_stock"],
    stock: ["stock", "quantity", "inventory", "stockQuantity", "availableQuantity", "qty"],
} as const;

function pickField(row: Record<string, unknown>, keys: readonly string[]): unknown {
    for (const k of keys) {
        const v = row[k];
        if (v !== undefined && v !== null && v !== "") return v;
    }
    return undefined;
}

/**
 * "$12.99", "12,99", "1,299.00" and 12.99 all have to become a number.
 *
 * Returns null rather than guessing: a price we cannot read is a rejected
 * item, because the alternative is listing something at the wrong money.
 */
/** A whole, non-negative count, or null when the export did not carry one. */
export function parseCount(raw: unknown): number | null {
    if (raw === undefined || raw === null || raw === "") return null;
    const n = Number(typeof raw === "string" ? raw.replace(/[^0-9.-]/g, "") : raw);
    if (!Number.isFinite(n) || n < 0) return null;
    return Math.floor(n);
}

export function parsePrice(raw: unknown): number | null {
    if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
    if (raw && typeof raw === "object") {
        const o = raw as Record<string, unknown>;
        const inner = o.value ?? o.amount ?? o.current;
        return inner === undefined ? null : parsePrice(inner);
    }
    if (typeof raw !== "string") return null;
    // Drop the currency symbol and any thousands separator, keep the decimal
    // point. The comma lookahead is what tells "1,299" (one thousand) apart
    // from "12,99" (twelve and change, European decimal comma).
    const cleaned = raw
        .replace(/[^\d.,-]/g, "")
        .replace(/,(?=\d{3}(\D|$))/g, "")
        .replace(",", ".");
    const n = Number.parseFloat(cleaned);
    return Number.isFinite(n) ? n : null;
}

export interface NormaliseResult {
    products: ScrapedProduct[];
    rejected: Array<{ row: number; reason: string }>;
}

/**
 * Reshape an Apify export into what importStore wants.
 *
 * Accepts the export either as a bare array or wrapped in the
 * items/results/data envelope different actors use.
 */
export function normaliseApifyRows(input: unknown): NormaliseResult {
    let rows: unknown = input;
    if (rows && !Array.isArray(rows) && typeof rows === "object") {
        const o = rows as Record<string, unknown>;
        rows = o.items ?? o.results ?? o.data;
    }
    if (!Array.isArray(rows)) {
        throw new Error("The export must be a JSON array, or an object with items, results or data");
    }

    const products: ScrapedProduct[] = [];
    const rejected: NormaliseResult["rejected"] = [];

    rows.forEach((entry, i) => {
        const at = i + 1;
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
            rejected.push({ row: at, reason: "not an object" });
            return;
        }
        const row = entry as Record<string, unknown>;

        const name = pickField(row, FIELD_ALIASES.name);
        if (typeof name !== "string" || !name.trim()) {
            rejected.push({ row: at, reason: "no name field found" });
            return;
        }
        const price = parsePrice(pickField(row, FIELD_ALIASES.price));
        if (price === null) {
            rejected.push({ row: at, reason: "no readable price" });
            return;
        }
        if (price <= 0) {
            rejected.push({ row: at, reason: `price is ${price}` });
            return;
        }
        const externalId = pickField(row, FIELD_ALIASES.externalId);
        if (externalId === undefined) {
            rejected.push({ row: at, reason: "no id field found" });
            return;
        }

        const imageUrl = pickImageUrl(row, FIELD_ALIASES.imageUrl);
        const stock = parseCount(pickField(row, FIELD_ALIASES.stock));
        const description = pickField(row, FIELD_ALIASES.description);
        const category = pickField(row, FIELD_ALIASES.category);
        const inStock = pickField(row, FIELD_ALIASES.inStock);

        products.push({
            externalId: String(externalId),
            name: name.trim(),
            price,
            description: typeof description === "string" ? description : null,
            imageUrl,
            stock,
            category: typeof category === "string" ? category : null,
            // Absent means on the shelf. Only an explicit false takes it off.
            inStock: inStock === undefined ? true : inStock !== false && inStock !== "false",
        });
    });

    return { products, rejected };
}

export class CatalogueImportService {
    private productRepo = AppDataSource.getRepository(Product);
    private merchantProfileRepo = AppDataSource.getRepository(MerchantProfile);
    private categoryRepo = AppDataSource.getRepository(ProductCategoryEntity);

    /**
     * Make sure every shelf this import used is a category the app can ask
     * for, typed so it lands on the right screen.
     *
     * Best effort on purpose. A category row is how a shelf becomes
     * browsable, not how an item becomes buyable, so a clash on the unique
     * name or slug must not throw away an import that otherwise worked.
     */
    async ensureCategories(names: string[], type: string): Promise<number> {
        let added = 0;
        for (const name of [...new Set(names.map((n) => n.trim()).filter(Boolean))]) {
            const slug = categorySlug(name);
            if (!slug) continue;
            try {
                const existing = await this.categoryRepo.findOne({
                    where: [{ slug }, { name }],
                });
                if (existing) {
                    // An existing row filed under the wrong screen is worse
                    // than a missing one: the shelf shows up where nobody is
                    // looking for it. Only ever moved onto a concierge type,
                    // never off one a human chose.
                    if (existing.type === "marketplace" && type !== "marketplace") {
                        existing.type = type;
                        await this.categoryRepo.save(existing);
                    }
                    continue;
                }
                await this.categoryRepo.save(
                    this.categoryRepo.create({ name: name.slice(0, 100), slug, type, isActive: true }),
                );
                added++;
            } catch (e) {
                log.warn("Could not register an imported category", {
                    name,
                    error: (e as Error).message,
                });
            }
        }
        return added;
    }

    /**
     * Register every shelf already imported, for the screens to find.
     *
     * An import registers its own shelves now, but the catalogues brought in
     * before that landed left no category rows behind, so the grocery, food
     * and pharmacy screens resolved to nothing and came back empty with the
     * products sitting right there in the database.
     *
     * Idempotent and repeatable, so it is a button the desk can press rather
     * than a migration that runs once and is never seen again. It reads what
     * is actually on the shelves rather than a list somebody maintains.
     */
    async registerImportedShelves(): Promise<{
        byType: Record<string, number>;
        added: number;
        shelves: number;
    }> {
        const stores = await this.merchantProfileRepo.find({
            where: { fulfillmentType: FulfillmentType.CONCIERGE_PICKUP },
        });

        // Shelf names, grouped by the screen their store belongs on. A store
        // with no tier is skipped: guessing would drop a random import onto
        // the grocery screen.
        const byType = new Map<string, Set<string>>();
        for (const store of stores) {
            if (!store.conciergeTier) continue;
            const type = categoryTypeForTier(store.conciergeTier);
            const rows = await this.productRepo.find({
                where: { merchantId: store.userId },
                select: ["category"],
            });
            for (const row of rows) {
                const name = normaliseCategory(row.category);
                if (!name) continue;
                if (!byType.has(type)) byType.set(type, new Set());
                byType.get(type)!.add(name);
            }
        }

        const counts: Record<string, number> = {};
        let added = 0;
        let shelves = 0;
        for (const [type, names] of byType) {
            shelves += names.size;
            const n = await this.ensureCategories([...names], type);
            counts[type] = n;
            added += n;
        }

        log.info("Registered imported shelves", { added, shelves, byType: counts });
        return { byType: counts, added, shelves };
    }

    /**
     * Fill the library from the pictures already on the shelves.
     *
     * The library starts empty, so the Fill-in pass has nothing to give out
     * and the whole thing only pays off once somebody has typed hundreds of
     * URLs by hand. But a scrape does carry photos for *some* rows, and one
     * branch's photo of a tin of beans is every branch's photo of it. This
     * reads what is already there and files it under the item's name, which
     * turns one store's good import into every store's pictures.
     *
     * Never overwrites. Running it twice adds nothing the second time.
     *
     * everyChain files under "*" instead of under the chain the picture came
     * from. Right for produce and packaged goods, wrong for an own-brand
     * item, so it is the caller's choice rather than a guess made here.
     */
    async harvestItemImages(opts: { everyChain?: boolean } = {}): Promise<{
        learned: number;
        scanned: number;
        entries: number;
    }> {
        const stores = await this.merchantProfileRepo.find({
            where: { fulfillmentType: FulfillmentType.CONCIERGE_PICKUP },
        });
        const additions: Record<string, string> = {};
        let scanned = 0;
        for (const store of stores) {
            // Only a storefront that stands for a chain. A concierge store
            // with no chain behind it is somebody's test merchant, and its
            // shelf is full of things like "Barber" and "Test" whose photos
            // would then be handed to every real shop selling that word.
            if (!store.conciergeChainSlug) continue;
            const products = await this.productRepo.find({
                where: { merchantId: store.userId },
            });
            for (const product of products) {
                const url = product.images?.[0];
                if (typeof url !== "string" || !/^https?:\/\//i.test(url.trim())) continue;
                const name = itemImageKey(product.name);
                if (!name) continue;
                scanned++;
                const key = chainItemKey(
                    opts.everyChain ? null : store.conciergeChainSlug,
                    product.name,
                );
                // First picture for a name wins, so a sweep gives the same
                // answer whichever order the stores come back in.
                if (!additions[key]) additions[key] = url.trim();
            }
        }
        const out = await conciergeService.addItemImages(additions);
        log.info("Learned item pictures from the shelves", {
            scanned,
            learned: out.added,
            entries: out.entries,
            everyChain: !!opts.everyChain,
        });
        return { learned: out.added, scanned, entries: out.entries };
    }

    /**
     * Give every pictureless concierge item the desk's picture for its name.
     *
     * The library only applies at import time, and by then thousands of
     * items may already be sitting on a shelf with nothing but a grey box:
     * the 24 Walmart items imported before this existed had no picture
     * between them. This is the catching-up pass, and because it matches on
     * the item's name rather than on anything stored, it is the same rule the
     * importer uses and gives the same answer.
     *
     * Only fills blanks. An item that already has a photo keeps it, so this
     * cannot overwrite a good picture with a generic one, and it is safe to
     * press as often as anyone likes.
     */
    async applyItemImages(): Promise<{ filled: number; looked: number; entries: number }> {
        const map = await conciergeService.itemImageMap();
        const entries = Object.keys(map).length;
        if (entries === 0) return { filled: 0, looked: 0, entries: 0 };

        const stores = await this.merchantProfileRepo.find({
            where: { fulfillmentType: FulfillmentType.CONCIERGE_PICKUP },
        });
        let filled = 0;
        let looked = 0;
        for (const store of stores) {
            const products = await this.productRepo.find({
                where: { merchantId: store.userId },
            });
            for (const product of products) {
                if (product.images && product.images.length > 0) continue;
                looked++;
                const url = ConciergeService.pickItemImage(
                    map,
                    store.conciergeChainSlug,
                    product.name,
                );
                if (!url) continue;
                product.images = [url];
                await this.productRepo.save(product);
                filled++;
            }
        }
        log.info("Filled in missing item pictures", { filled, looked, entries });
        return { filled, looked, entries };
    }

    /**
     * Import one store's catalogue.
     *
     * Idempotent per item: an item already carrying the store's external id
     * is updated in place, so re-running a scrape refreshes prices rather
     * than duplicating the shelf.
     */
    async importStore(input: ImportStoreInput): Promise<ImportResult> {
        const buffer = input.priceBufferPercent ?? DEFAULT_PRICE_BUFFER_PERCENT;
        if (buffer < 0 || buffer > 100) {
            throw new Error("priceBufferPercent must be between 0 and 100");
        }
        const aggregatorDiscount = input.aggregatorDiscountPercent ?? 0;
        if (aggregatorDiscount < 0 || aggregatorDiscount >= 100) {
            throw new Error("aggregatorDiscountPercent must be between 0 and 99");
        }
        if (!input.storeZipCode?.trim()) {
            throw new Error("storeZipCode is required: dispatch matches drivers against it");
        }

        // Raw rows get normalised here; anything already in our shape passes
        // straight through. Rows that could not be read are carried into the
        // result as skips so the operator sees them either way.
        const preRejected: Array<{ externalId: string; reason: string }> = [];
        let products: ScrapedProduct[];
        if (input.rows !== undefined) {
            const normalised = normaliseApifyRows(input.rows);
            products = normalised.products;
            for (const r of normalised.rejected) {
                preRejected.push({ externalId: `row ${r.row}`, reason: r.reason });
            }
        } else {
            products = input.products ?? [];
        }

        if (products.length === 0) {
            throw new Error("No products to import");
        }

        // Restricted goods go before anything else looks at them, and the
        // reason travels with each one so the operator can see on a dry run
        // exactly what the file would have listed. An all-restricted file is
        // not an error: reporting what was dropped is the useful answer.
        let restrictedSkipped = 0;
        if (input.excludeRestricted !== false) {
            const kept: ScrapedProduct[] = [];
            for (const p of products) {
                const reason = restrictedReason(p.name, p.category);
                if (reason) {
                    restrictedSkipped++;
                    preRejected.push({
                        externalId: p.externalId,
                        reason: `restricted: ${reason}`,
                    });
                } else {
                    kept.push(p);
                }
            }
            products = kept;
        }
        if (products.length > MAX_PRODUCTS_PER_IMPORT) {
            throw new Error(
                `Too many products in one run (${products.length}). ` +
                `The cap is ${MAX_PRODUCTS_PER_IMPORT}; split the scrape or narrow the actor.`,
            );
        }

        const profile = await this.merchantProfileRepo.findOne({
            where: { userId: input.merchantId },
        });
        if (!profile) throw new Error("Store not found. Create the merchant first.");

        // Tag the store on the way in, so a catalogue can never land on a
        // store that dispatch does not know how to route.
        if (!input.dryRun) {
            profile.fulfillmentType = FulfillmentType.CONCIERGE_PICKUP;
            profile.storeZipCode = input.storeZipCode.trim();
            if (input.storeAddress) profile.storePickupAddress = input.storeAddress.trim();
            if (profile.status !== MerchantVerificationStatus.APPROVED) {
                // These stores have no application to approve: we are the ones
                // buying from them. Without this the catalogue imports and then
                // never appears.
                profile.status = MerchantVerificationStatus.APPROVED;
            }
            await this.merchantProfileRepo.save(profile);
        }

        const currency = input.currency || "USD";
        const result: ImportResult = {
            storeId: input.merchantId,
            created: 0,
            updated: 0,
            skipped: preRejected,
            restrictedSkipped,
            imagesIgnored: 0,
            imagesIgnoredSample: [],
            imagesFromLibrary: 0,
            imagesLearned: 0,
            categoriesAdded: 0,
            categoryType: categoryTypeForTier(profile.conciergeTier),
            priceBufferPercent: buffer,
            aggregatorDiscountPercent: aggregatorDiscount,
            ...(input.dryRun ? { dryRun: true, sample: [] } : {}),
        };

        // One read for the whole run: the picture library is a settings row,
        // not something to fetch per item.
        const itemImages = await conciergeService.itemImageMap();
        // Pictures this import is bringing that the library does not have
        // yet. Collected here and written in one go at the end: saving the
        // settings row once per item would be hundreds of writes to the same
        // JSON column, each one racing the last.
        const learned: Record<string, string> = {};

        // One prober for the whole import, so a retailer whose photos have no
        // extension costs one question rather than one per row.
        const prober = new ImageProber();

        // Existing items for this store, by external id, read once rather
        // than per product.
        const existing = await this.productRepo.find({
            where: { merchantId: input.merchantId },
        });
        const byExternalId = new Map<string, Product>();
        for (const p of existing) {
            const tag = (p.tags || []).find((t) => t.startsWith("ext:"));
            if (tag) byExternalId.set(tag.slice(4), p);
        }

        for (const raw of products) {
            const externalId = String(raw.externalId ?? "").trim();
            if (!externalId) {
                result.skipped.push({ externalId: "(none)", reason: "missing externalId" });
                continue;
            }
            if (!raw.name?.trim()) {
                result.skipped.push({ externalId, reason: "missing name" });
                continue;
            }
            const listed = Number(raw.price);
            if (!Number.isFinite(listed) || listed <= 0) {
                result.skipped.push({ externalId, reason: `unusable price: ${raw.price}` });
                continue;
            }

            // An aggregator menu is marked up before we ever see it, so the
            // markup comes off first and the buffer goes on the counter price
            // underneath it. Both at once would list a burrito at a third
            // over what the branch charges.
            const shelf = strippedPrice(listed, aggregatorDiscount);
            const price = bufferedPrice(shelf, buffer);
            // A field that held a page rather than a picture is dropped and
            // counted, so a catalogue of grey boxes has a stated reason.
            let image = directImageUrl(raw.imageUrl);
            if (raw.imageUrl && !image) {
                // The shape rules could not settle it, so ask the server
                // rather than throw the URL away. This is what rescues the
                // extensionless CDNs: Target, Kroger and anyone else whose
                // photos simply do not look like photos.
                const candidate = typeof raw.imageUrl === "string" ? raw.imageUrl.trim() : "";
                if (candidate && await prober.isImage(candidate)) {
                    image = candidate;
                } else {
                    result.imagesIgnored++;
                    // A count is not something an operator can act on. The
                    // first few URLs are, because one look says whether the
                    // feed carries product pages in its image field.
                    if (result.imagesIgnoredSample.length < 10 && candidate) {
                        result.imagesIgnoredSample.push(candidate);
                    }
                }
            }
            // A menu almost never carries a usable photo, and a Big Mac is
            // the same Big Mac at every branch, so fall back to the picture
            // the desk filed against the item's name.
            if (!image) {
                const fromLibrary = ConciergeService.pickItemImage(
                    itemImages,
                    profile.conciergeChainSlug,
                    raw.name,
                );
                if (fromLibrary) {
                    image = fromLibrary;
                    result.imagesFromLibrary++;
                }
            } else if (!input.dryRun) {
                // And the other direction. A photo this import brought is a
                // photo every other branch of this chain can use, which is
                // the whole point of keying pictures by the item's name. Set
                // aside and written once at the end rather than saving the
                // settings row per item.
                learned[chainItemKey(profile.conciergeChainSlug, raw.name)] = image;
            }
            const found = byExternalId.get(externalId);

            if (input.dryRun) {
                if (found) result.updated++; else result.created++;
                if (result.sample!.length < 5) {
                    result.sample!.push({
                        name: raw.name.trim(),
                        sourcePrice: listed,
                        shelfPrice: shelf,
                        listedPrice: price,
                    });
                }
                continue;
            }

            if (found) {
                found.name = raw.name.trim().slice(0, 255);
                found.description = raw.description?.trim() || found.description;
                found.price = price;
                found.currency = currency;
                found.category = normaliseCategory(raw.category) ?? found.category;
                // A scrape that no longer lists an item means the store has
                // stopped carrying it. Deactivated rather than deleted, so a
                // past order still resolves its product.
                found.isActive = raw.inStock !== false;
                found.stockQuantity = stockForImport(raw);
                if (image) found.images = [image];
                await this.productRepo.save(found);
                result.updated++;
            } else {
                await this.productRepo.save(
                    this.productRepo.create({
                        merchantId: input.merchantId,
                        name: raw.name.trim().slice(0, 255),
                        description: raw.description?.trim() || null,
                        category: normaliseCategory(raw.category),
                        price,
                        currency,
                        stockQuantity: stockForImport(raw),
                        isActive: raw.inStock !== false,
                        images: image ? [image] : [],
                        // The external id rides in tags because that is where
                        // it can live without a schema change, and it is what
                        // makes a re-import an update.
                        tags: [`ext:${externalId}`],
                    }),
                );
                result.created++;
            }
        }

        if (input.dryRun) return result;

        // A shelf nobody has registered is a shelf the grocery, food and
        // pharmacy screens cannot ask for: those screens list by TYPE, and
        // the type lives on the category row. Without this the whole import
        // was invisible on the screen it belongs to.
        result.categoriesAdded = await this.ensureCategories(
            products.map((p) => normaliseCategory(p.category) ?? "").filter(Boolean),
            result.categoryType,
        );

        // What this import taught the library. Best effort: a settings write
        // that fails must not undo a shelf that is already saved.
        let imagesLearned = 0;
        try {
            imagesLearned = (await conciergeService.addItemImages(learned)).added;
        } catch (e) {
            log.warn("Could not file this import's pictures", { error: (e as Error).message });
        }
        result.imagesLearned = imagesLearned;

        log.info("Catalogue imported", {
            storeId: input.merchantId,
            imagesLearned,
            imagesIgnored: result.imagesIgnored,
            imageProbes: prober.probes,
            created: result.created,
            updated: result.updated,
            skipped: result.skipped.length,
            buffer,
            aggregatorDiscount,
            categoriesAdded: result.categoriesAdded,
            categoryType: result.categoryType,
        });
        return result;
    }
}

export const catalogueImportService = new CatalogueImportService();
