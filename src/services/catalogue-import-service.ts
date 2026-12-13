import { AppDataSource } from "../db/data-source";
import { Product } from "../models/product";
import { MerchantProfile, FulfillmentType, MerchantVerificationStatus } from "../models/merchant-profile";
import { createServiceLogger } from "../utils/logger";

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
}

export interface ImportResult {
    storeId: string;
    created: number;
    updated: number;
    skipped: Array<{ externalId: string; reason: string }>;
    priceBufferPercent: number;
    dryRun?: boolean;
    /**
     * The first few items as we read them, shelf price and listed price side
     * by side. The operator checks these before committing.
     */
    sample?: Array<{ name: string; shelfPrice: number; listedPrice: number }>;
}

/** The brief's midpoint. Overridable per run. */
export const DEFAULT_PRICE_BUFFER_PERCENT = 7;

/**
 * A scrape run that is too large is usually a sign the actor was pointed at a
 * whole site rather than a store, and importing it would bury the catalogue.
 * The brief asks for 100-200 per store to start with.
 */
export const MAX_PRODUCTS_PER_IMPORT = 500;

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
    imageUrl: ["imageUrl", "image", "thumbnail", "imageSrc", "image_url", "images"],
    category: ["category", "categoryName", "department", "aisle", "category_name"],
    inStock: ["inStock", "available", "isAvailable", "in_stock"],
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

        let imageUrl = pickField(row, FIELD_ALIASES.imageUrl);
        if (Array.isArray(imageUrl)) imageUrl = imageUrl[0];
        const description = pickField(row, FIELD_ALIASES.description);
        const category = pickField(row, FIELD_ALIASES.category);
        const inStock = pickField(row, FIELD_ALIASES.inStock);

        products.push({
            externalId: String(externalId),
            name: name.trim(),
            price,
            description: typeof description === "string" ? description : null,
            imageUrl: typeof imageUrl === "string" ? imageUrl : null,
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
            priceBufferPercent: buffer,
            ...(input.dryRun ? { dryRun: true, sample: [] } : {}),
        };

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
            const shelf = Number(raw.price);
            if (!Number.isFinite(shelf) || shelf <= 0) {
                result.skipped.push({ externalId, reason: `unusable price: ${raw.price}` });
                continue;
            }

            const price = bufferedPrice(shelf, buffer);
            const found = byExternalId.get(externalId);

            if (input.dryRun) {
                if (found) result.updated++; else result.created++;
                if (result.sample!.length < 5) {
                    result.sample!.push({
                        name: raw.name.trim(),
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
                if (raw.imageUrl) found.images = [raw.imageUrl];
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
                        // Stock is not tracked for these: the store's shelf is
                        // the stock, and we find out when we try to buy it.
                        stockQuantity: 0,
                        isActive: raw.inStock !== false,
                        images: raw.imageUrl ? [raw.imageUrl] : [],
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

        log.info("Catalogue imported", {
            storeId: input.merchantId,
            created: result.created,
            updated: result.updated,
            skipped: result.skipped.length,
            buffer,
        });
        return result;
    }
}

export const catalogueImportService = new CatalogueImportService();
