import { AppDataSource } from "../db/data-source";
import { ProductVariant } from "../models/product-variant";
import { ProductReview } from "../models/product-review";
import { Product, ProductCategory } from "../models/product";
import { ProductCategory as ProductCategoryEntity } from "../models/product-category";
import { ProductCustomization } from "../models/product-customization";
import { CustomizationOption } from "../models/customization-option";
import { MerchantStats } from "../models/merchant-stats";
import { MerchantProfile } from "../models/merchant-profile";
import { NotificationType } from "../models/notification";
import { NotificationService } from "./notification-service";
import { createServiceLogger } from "../utils/logger";
import { currencyForCountry } from "../utils/currency";
import { rewriteToPublicAssetUrl } from "./upload-service";
import { productViewsTotal } from "../utils/metrics";
import { In, Not } from "typeorm";
import { Order, OrderStatus } from "../models/order";
import { merchantAccessService } from "./merchant-access-service";
import { FulfillmentType } from "../models/merchant-profile";
import { nearbyZipRule, screenForTier, tierForScreen } from "../config/concierge-chains";
import { conciergeService } from "./concierge-service";

const log = createServiceLogger("ProductService");

/** Normalize a product's image URLs to the public https asset host so they load
 *  on Android (which blocks cleartext / wrong-host URLs that iOS may tolerate). */
function toPublicImages<T extends { images?: string[] | null }>(product: T): T {
    if (product && Array.isArray(product.images)) {
        product.images = product.images
            .map((u) => rewriteToPublicAssetUrl(u))
            .filter((u): u is string => !!u);
    }
    return product;
}

// The stored product.currency is an unreliable "GHS" default (never set on create),
// so stamp the response with the merchant's real market currency. This is the same
// currency the order is charged in, so the app displays prices country/context aware.
function withMerchantCurrency<T extends { currency?: string; merchant?: { country?: string | null } | null }>(product: T): T {
    if (product) {
        product.currency = currencyForCountry(product.merchant?.country || "GH");
    }
    return product;
}

/**
 * The only categories a merchant may put a new listing under.
 *
 * Food, groceries and pharmacy, and nothing else. General merchandise and
 * professional services were both withdrawn: a merchant can no longer list
 * electronics, clothing or a service, nor apply for a category of their own.
 * Listings created before this stay exactly as they are; this gate is on
 * creation only.
 *
 * The seller app shows the same three buckets. If you change one list, change
 * the other, or the picker offers something the server then refuses.
 */
export const MERCHANT_LISTABLE_CATEGORIES: readonly string[] = [
    "food", "catering", "bakery", "beverages",
    "grocery", "fresh produce", "dairy", "frozen",
    "pharmacy", "supplements", "medical supplies", "beauty & skincare",
];

const listable = (category: string): boolean =>
    MERCHANT_LISTABLE_CATEGORIES.includes(category.trim().toLowerCase());

// ── Input Types ─────────────────────────────────────────────────────

export interface CreateProductInput {
    name: string;
    description?: string;
    category: string;
    /** Upload context: 'service' (from the Add Service form) or 'marketplace' (Add Product).
     *  Used to reject listings created under a category of the wrong type. */
    categoryType?: "service" | "marketplace";
    price: number;
    compareAtPrice?: number;
    stockQuantity?: number;
    stock_level?: number;
    min_stock_alert?: number;
    images?: string[];
    tags?: string[];
    preparationTimeMin?: number;
    expirationDate?: string;
    dosageInfo?: string;
    prescriptionRequired?: boolean;
    serviceDurationMin?: number;
    /** Service call types: in-call (at provider) / out-call (in-home). */
    inCall?: boolean;
    outCall?: boolean;
    rentalDuration?: string;
    deposit?: number;
    /** Shipping dimensions (physical goods) - drive the delivery vehicle tier. */
    lengthIn?: number | null;
    widthIn?: number | null;
    heightIn?: number | null;
    weightLb?: number | null;
    isFragile?: boolean;
    isPerishable?: boolean;
    requiresOpenAir?: boolean;
    customizations?: CreateCustomizationInput[];
    options?: CreateFoodOptionGroupInput[];
}

export interface CreateFoodOptionGroupInput {
    name: string;
    items: CreateOptionInput[];
    /**
     * How many items the buyer may pick from this group. 0 = unlimited (typical for
     * food extras such as Egg + Goat meat + Wele), 1 = pick exactly one (service
     * packages, sizes). Omitted defaults to 1 so older app builds keep their
     * previous behaviour.
     */
    maxSelections?: number;
}

export interface UpdateProductInput {
    name?: string;
    description?: string;
    price?: number;
    compareAtPrice?: number | null;
    stockQuantity?: number;
    stock_level?: number;
    min_stock_alert?: number;
    images?: string[];
    tags?: string[];
    isActive?: boolean;
    preparationTimeMin?: number | null;
    expirationDate?: string | null;
    dosageInfo?: string | null;
    prescriptionRequired?: boolean;
    serviceDurationMin?: number | null;
    inCall?: boolean;
    outCall?: boolean;
    rentalDuration?: string | null;
    deposit?: number | null;
    /** Shipping dimensions (physical goods) - drive the delivery vehicle tier. */
    lengthIn?: number | null;
    widthIn?: number | null;
    heightIn?: number | null;
    weightLb?: number | null;
    isFragile?: boolean;
    isPerishable?: boolean;
    requiresOpenAir?: boolean;
    /** Replaces the product's option groups when provided and non-empty. */
    options?: CreateFoodOptionGroupInput[];
    customizations?: CreateCustomizationInput[];
}

export interface CreateCustomizationInput {
    title: string;
    isRequired?: boolean;
    minSelections?: number;
    maxSelections?: number;
    sortOrder?: number;
    options: CreateOptionInput[];
}

export interface CreateOptionInput {
    name: string;
    price?: number;
    isDefault?: boolean;
    sortOrder?: number;
}

// ── Service ─────────────────────────────────────────────────────────

export class ProductService {
    private productRepo = AppDataSource.getRepository(Product);
    private variantRepo = AppDataSource.getRepository(ProductVariant);
    private reviewRepo = AppDataSource.getRepository(ProductReview);
    private orderRepo = AppDataSource.getRepository(Order);
    private productCategoryRepo = AppDataSource.getRepository(ProductCategoryEntity);
    private customizationRepo = AppDataSource.getRepository(ProductCustomization);
    private optionRepo = AppDataSource.getRepository(CustomizationOption);
    private statsRepo = AppDataSource.getRepository(MerchantStats);
    private notificationService: NotificationService;

    constructor() {
        this.notificationService = new NotificationService();
    }

    /**
     * Return product categories from DB as source of truth.
     * @param includePending  When true (merchant screens), also returns isActive=false rows
     *                        so merchants can see their submitted-but-pending categories.
     * Falls back to enum values only when DB has zero active rows at all.
     */
    async getAvailableCategories(includePending = false): Promise<Array<{
        id: string;
        slug: string;
        name: string;
        icon: string | null;
        type: string;
        isActive: boolean;
    }>> {
        // Fetch active rows (always); also fetch inactive when merchant requests
        const activeRows = await this.productCategoryRepo.find({
            where: { isActive: true },
            order: { name: "ASC" },
        });

        const pendingRows = includePending
            ? await this.productCategoryRepo.find({ where: { isActive: false }, order: { name: "ASC" } })
            : [];

        const toDto = (c: ProductCategoryEntity) => ({
            id: c.id,
            slug: c.slug,
            name: c.name,
            icon: c.icon || null,
            type: c.type || (c.slug === ProductCategory.SERVICES ? "service" : "marketplace"),
            isActive: c.isActive,
        });

        if (activeRows.length > 0) {
            return [
                ...activeRows.map(toDto),
                ...pendingRows.map(toDto),
                ...(await this.unregisteredShelves(activeRows)),
            ];
        }

        // Fallback to in-code enum when DB has no active categories at all
        const enumFallback = Object.values(ProductCategory).map((slug) => ({
            id: slug,
            slug,
            name: slug.charAt(0).toUpperCase() + slug.slice(1),
            icon: null,
            type: slug === ProductCategory.SERVICES ? "service" : "marketplace",
            isActive: true,
        }));

        return [...enumFallback, ...pendingRows.map(toDto)];
    }


    /**
     * Shelves a concierge storefront stocks that no category row names yet.
     *
     * The screens draw their chips from this list, so a shelf missing a row
     * meant a screen with no way to reach items that were plainly there.
     * Registering the shelves (on import, or by the button) is still what
     * gives them an icon and a tidy name; this only makes sure nothing is
     * unreachable in the meantime.
     *
     * Carries no id, because there is no row to edit or delete. The admin's
     * own category list comes from /admin/product-categories and is not
     * touched by this.
     */
    private async unregisteredShelves(known: ProductCategoryEntity[]): Promise<Array<{
        id: string;
        slug: string;
        name: string;
        icon: string | null;
        type: string;
        isActive: boolean;
    }>> {
        const taken = new Set(
            known.flatMap((c) => [c.slug, c.name]).filter(Boolean).map((v) => v.toLowerCase()),
        );
        const out: Array<{ id: string; slug: string; name: string; icon: string | null; type: string; isActive: boolean }> = [];
        for (const { category, screen } of await this.conciergeShelfRows(null)) {
            if (taken.has(category.toLowerCase())) continue;
            taken.add(category.toLowerCase());
            // The name doubles as the slug: product.category is this text,
            // and the filter matches either, case insensitively.
            out.push({ id: category, slug: category, name: category, icon: null, type: screen, isActive: true });
        }
        return out;
    }

    // ── Create ──────────────────────────────────────────────────────

    /**
     * Create a product with optional customizations & options (one transaction).
     */
    async createProduct(
        merchantId: string,
        input: CreateProductInput,
        opts: { allowAnyCategory?: boolean } = {},
    ): Promise<Product> {
        // Outside the markets where merchants sell, the shelf is stocked by us
        // alone. Checked before anything is written, and here rather than in a
        // controller so the admin path (which passes allowAnyCategory) is the
        // only way round it.
        if (!opts.allowAnyCategory) {
            await merchantAccessService.assertCanSell(merchantId);
        }

        const product = await AppDataSource.transaction(async (manager) => {
            const productRepo = manager.getRepository(Product);
            const custRepo = manager.getRepository(ProductCustomization);
            const optRepo = manager.getRepository(CustomizationOption);
            const statsRepo = manager.getRepository(MerchantStats);

            // Only food, groceries and pharmacy can be listed. Checked here
            // rather than in the controller so every merchant route is
            // covered. The admin dashboard passes allowAnyCategory, because
            // deciding what the platform carries is the admin's job; this
            // gate exists to stop a merchant listing it themselves.
            if (!opts.allowAnyCategory && !listable(input.category)) {
                throw new Error(
                    `Velo only accepts food, grocery and pharmacy listings. "${input.category}" is not one of them.`
                );
            }

            // Ensure category exists in product_categories table.
            const catRepo = manager.getRepository(ProductCategoryEntity);
            const slug = input.category.toLowerCase().replace(/\s+/g, '-');
            const existingCat = await catRepo.findOne({ where: { slug } });

            // Normalize the expected type from the upload context (Add Service vs Add Product).
            const expectedType: "service" | "marketplace" | undefined =
                input.categoryType === "service" ? "service"
                : input.categoryType === "marketplace" ? "marketplace"
                : undefined;

            if (existingCat) {
                // Reject cross-type listings: a physical product cannot be saved under a
                // service category (or vice versa). This is what was letting blenders/toasters
                // show up under "Services".
                if (expectedType && existingCat.type && existingCat.type !== expectedType) {
                    throw new Error(
                        `Category "${input.category}" is a ${existingCat.type} category and cannot be used for a ${expectedType} listing. Please choose a ${expectedType} category.`
                    );
                }
                // Switched off in the admin means closed to new listings, not
                // just hidden from the picker.
                if (existingCat.isActive === false) {
                    throw new Error(`Category "${input.category}" is not open for new listings right now.`);
                }
            } else {
                // Create the category with the type from the upload context when known,
                // otherwise fall back to the slug-based heuristic.
                const categoryType = expectedType ?? (slug === ProductCategory.SERVICES ? 'service' : 'marketplace');
                const newCat = catRepo.create({
                    name: input.category,
                    slug,
                    type: categoryType,
                    isActive: true
                });
                await catRepo.save(newCat);
                log.info("Auto-created new category", { category: input.category, type: categoryType });
            }

            // Service listings must say where they take place, and in-call needs a
            // business address customers can travel to. Only the ADDRESS is required:
            // coordinates are needed for out-call travel math only, and requiring them
            // here blocked every merchant whose profile predates the map picker.
            if (expectedType === "service") {
                const inCall = input.inCall !== false;
                const outCall = input.outCall === true;
                if (!inCall && !outCall) {
                    throw new Error("Select at least one service type: in-call (at your location) or out-call (in-home).");
                }
                if (inCall) {
                    const profile = await manager.getRepository(MerchantProfile).findOne({ where: { userId: merchantId } });
                    if (!profile?.address) {
                        throw new Error("Add your business address in Company Settings before offering in-call services (customers need a location to come to).");
                    }
                }
            }

            // Create product
            const newProduct = productRepo.create({
                merchantId,
                name: input.name,
                description: input.description || null,
                category: input.category,
                price: input.price,
                compareAtPrice: input.compareAtPrice || null,
                stockQuantity: input.stock_level ?? input.stockQuantity ?? 0,
                minStockAlert: input.min_stock_alert ?? 0,
                tags: input.tags || [],
                images: input.images || [],
                preparationTimeMin: input.preparationTimeMin || null,
                expirationDate: input.expirationDate ? new Date(input.expirationDate) : null,
                dosageInfo: input.dosageInfo || null,
                prescriptionRequired: input.prescriptionRequired ?? false,
                serviceDurationMin: input.serviceDurationMin || null,
                inCall: input.inCall !== false,
                outCall: input.outCall === true,
                rentalDuration: input.rentalDuration as any || null,
                deposit: input.deposit || null,
                lengthIn: input.lengthIn ?? null,
                widthIn: input.widthIn ?? null,
                heightIn: input.heightIn ?? null,
                weightLb: input.weightLb ?? null,
                isFragile: input.isFragile ?? false,
                isPerishable: input.isPerishable ?? false,
                requiresOpenAir: input.requiresOpenAir ?? false,
            });
            const savedProduct = await productRepo.save(newProduct);

            // Map 'options' alias to 'customizations' if provided (standard for food category)
            const customizations = input.customizations || (input.options?.length ? input.options.map(g => ({
                title: g.name?.trim() || "Extras",
                options: g.items,
                isRequired: false,
                minSelections: 0,
                // Was hardcoded to 1, which forced EVERY group the seller app created
                // to be single-select: buyers could not pick Egg AND Goat meat.
                maxSelections: g.maxSelections ?? 1,
                sortOrder: 0
            })) : []);

            // Create customizations + options
            if (customizations.length) {
                for (const custInput of customizations) {
                    const customization = custRepo.create({
                        productId: savedProduct.id,
                        title: custInput.title,
                        isRequired: custInput.isRequired ?? false,
                        minSelections: custInput.minSelections ?? 0,
                        maxSelections: custInput.maxSelections ?? 1,
                        sortOrder: custInput.sortOrder ?? 0,
                    });
                    const savedCust = await custRepo.save(customization);

                    if (custInput.options?.length) {
                        const options = custInput.options.map((opt) =>
                            optRepo.create({
                                customizationId: savedCust.id,
                                name: opt.name,
                                price: opt.price ?? 0,
                                isDefault: opt.isDefault ?? false,
                                sortOrder: opt.sortOrder ?? 0,
                            })
                        );
                        await optRepo.save(options);
                    }
                }
            }

            // Increment merchant stats product count
            const stats = await statsRepo.findOne({ where: { merchantId } });
            if (stats) {
                stats.totalProducts = Math.max(0, stats.totalProducts + 1);
                await statsRepo.save(stats);
            } else {
                const newStats = statsRepo.create({
                    merchantId,
                    totalProducts: 1,
                });
                await statsRepo.save(newStats);
            }

            log.info("Product created", { productId: savedProduct.id, merchantId });
            return savedProduct;
        });

        return (await this.getProductById(product.id))!;
    }

    // ── Read ────────────────────────────────────────────────────────

    /**
     * Get a single product with customizations + options + merchant info.
     */
    async getProductById(productId: string): Promise<Product | null> {
        const product = await this.productRepo.findOne({
            where: { id: productId },
            relations: {
                customizations: { options: true },
                merchant: { merchantProfile: true },
            },
            order: {
                customizations: { sortOrder: "ASC", options: { sortOrder: "ASC" } },
            },
        });

        if (product) {
            productViewsTotal.inc({ category: product.category || "unknown" });
            // Attach active variants (color/size SKUs) so the PDP can render selectors.
            (product as any).variants = await this.variantRepo.find({
                where: { productId, isActive: true },
                order: { createdAt: "ASC" },
            });
            (product as any).reviewSummary = await this.getReviewSummary(productId);
            return withMerchantCurrency(toPublicImages(product));
        }

        return product;
    }

    /**
     * Replace a product's option groups from an update payload.
     *
     * Only runs when the caller actually sends groups: an empty array is ignored so a
     * screen that posts `options: []` for a non-food listing can never wipe a food
     * product's groups. To remove every group, use the dedicated delete endpoint.
     */
    private async replaceCustomizations(productId: string, input: UpdateProductInput): Promise<void> {
        const groups: CreateCustomizationInput[] | null = input.customizations?.length
            ? input.customizations
            : (input.options?.length
                ? input.options.map((g) => ({
                    title: g.name?.trim() || "Extras",
                    options: g.items,
                    isRequired: false,
                    minSelections: 0,
                    maxSelections: g.maxSelections ?? 1,
                    sortOrder: 0,
                }))
                : null);
        if (!groups) return;

        // Options cascade with their customization, so removing the groups is enough.
        await this.customizationRepo.delete({ productId });

        for (const g of groups) {
            const saved = await this.customizationRepo.save(this.customizationRepo.create({
                productId,
                title: g.title,
                isRequired: g.isRequired ?? false,
                minSelections: g.minSelections ?? 0,
                maxSelections: g.maxSelections ?? 1,
                sortOrder: g.sortOrder ?? 0,
            }));
            if (g.options?.length) {
                await this.optionRepo.save(g.options.map((o) => this.optionRepo.create({
                    customizationId: saved.id,
                    name: o.name,
                    price: o.price ?? 0,
                    isDefault: o.isDefault ?? false,
                    sortOrder: o.sortOrder ?? 0,
                })));
            }
        }
        log.info("Product option groups replaced", { productId, groupCount: groups.length });
    }

    // ── Variants (color/size SKUs) ──────────────────────────────────

    async getVariants(productId: string) {
        return this.variantRepo.find({ where: { productId }, order: { createdAt: "ASC" } });
    }

    async createVariant(merchantId: string, productId: string, input: { color?: string; size?: string; stockQuantity?: number; priceDelta?: number; imageUrl?: string }) {
        const product = await this.productRepo.findOne({ where: { id: productId, merchantId } });
        if (!product) throw new Error("Product not found");
        const variant = this.variantRepo.create({
            productId,
            color: input.color || null,
            size: input.size || null,
            stockQuantity: input.stockQuantity ?? 0,
            priceDelta: input.priceDelta ?? 0,
            imageUrl: input.imageUrl || null,
        });
        return this.variantRepo.save(variant);
    }

    async updateVariant(merchantId: string, variantId: string, input: Partial<{ color: string; size: string; stockQuantity: number; priceDelta: number; imageUrl: string; isActive: boolean }>) {
        const variant = await this.variantRepo.findOne({ where: { id: variantId }, relations: { product: true } });
        if (!variant || variant.product.merchantId !== merchantId) throw new Error("Variant not found");
        Object.assign(variant, input);
        return this.variantRepo.save(variant);
    }

    async deleteVariant(merchantId: string, variantId: string) {
        const variant = await this.variantRepo.findOne({ where: { id: variantId }, relations: { product: true } });
        if (!variant || variant.product.merchantId !== merchantId) throw new Error("Variant not found");
        await this.variantRepo.remove(variant);
    }

    // ── Reviews ─────────────────────────────────────────────────────

    /** Aggregate rating + count for a product (for the PDP summary). */
    async getReviewSummary(productId: string): Promise<{ average: number; count: number }> {
        const row = await this.reviewRepo.createQueryBuilder("r")
            .select("AVG(r.rating)", "avg").addSelect("COUNT(*)", "count")
            .where("r.productId = :productId", { productId })
            .getRawOne();
        return { average: Math.round((Number(row?.avg) || 0) * 10) / 10, count: Number(row?.count) || 0 };
    }

    async getReviews(productId: string, filters: { rating?: number; variant?: string } = {}) {
        const qb = this.reviewRepo.createQueryBuilder("r")
            .leftJoinAndSelect("r.user", "user")
            .where("r.productId = :productId", { productId })
            .orderBy("r.createdAt", "DESC");
        if (filters.rating) qb.andWhere("r.rating = :rating", { rating: filters.rating });
        if (filters.variant) qb.andWhere("r.variantLabel ILIKE :variant", { variant: `%${filters.variant}%` });
        const reviews = await qb.getMany();
        const summary = await this.getReviewSummary(productId);
        return { reviews, summary };
    }

    /** Create a review. Only valid for a delivered/completed order that contained the product. */
    async createReview(userId: string, productId: string, input: { orderId: string; rating: number; comment?: string }) {
        if (!input.rating || input.rating < 1 || input.rating > 5) throw new Error("Rating must be 1-5");
        const order = await this.orderRepo.findOne({ where: { id: input.orderId, customerId: userId } });
        if (!order) throw new Error("Order not found");
        if (![OrderStatus.DELIVERED, OrderStatus.COMPLETED].includes(order.status)) {
            throw new Error("You can only review items from a completed order");
        }
        const line = (order.items || []).find((i: any) => i.productId === productId);
        if (!line) throw new Error("This order does not contain that product");

        const existing = await this.reviewRepo.findOne({ where: { productId, userId, orderId: input.orderId } });
        if (existing) throw new Error("You already reviewed this item for this order");

        const review = this.reviewRepo.create({
            productId, userId, orderId: input.orderId,
            rating: input.rating, comment: input.comment || null,
            variantLabel: (line as any).variantLabel || null,
        });
        return this.reviewRepo.save(review);
    }

    /**
     * The shelves a concierge storefront of this screen's tier actually
     * stocks, read off the products themselves.
     *
     * An import registers a category row for every shelf it uses, but a
     * catalogue brought in before that landed left none behind, and a row
     * can always be deleted by hand. Either way the screen resolved to
     * nothing and came back empty with the items sitting right there in the
     * database. Asking the products what they are filed under cannot go
     * stale, so the screen heals itself and the registered rows are only
     * about naming, ordering and icons.
     *
     * Free text, exactly as the shop files it ("Dairy & Eggs"), because that
     * is what the products carry and the filter is case insensitive.
     */
    private async conciergeShelves(screen: string): Promise<string[]> {
        const tier = tierForScreen(screen);
        if (!tier) return [];
        const rows = await this.conciergeShelfRows(tier);
        return rows.map((r) => r.category);
    }

    /**
     * One pass over the concierge shelves, optionally narrowed to a tier.
     *
     * Written out rather than built, because the builder produced invalid SQL
     * for a DISTINCT over two columns and this query is checked against the
     * database as it reads here.
     */
    private async conciergeShelfRows(
        tier: string | null,
    ): Promise<Array<{ category: string; screen: string }>> {
        const params: string[] = [FulfillmentType.CONCIERGE_PICKUP];
        if (tier) params.push(tier);
        const rows: Array<{ category: string; tier: string }> = await this.productRepo.query(
            `SELECT DISTINCT TRIM(p.category) AS category, mp."conciergeTier"::text AS tier
               FROM products p
               JOIN merchant_profiles mp ON mp."userId" = p."merchantId"
              WHERE p."deletedAt" IS NULL
                AND mp."fulfillmentType"::text = $1
                AND mp."conciergeTier" IS NOT NULL
                AND COALESCE(TRIM(p.category), '') <> ''
                ${tier ? 'AND mp."conciergeTier"::text = $2' : ""}`,
            params,
        );
        return rows
            .map((r) => ({
                category: (r.category || "").trim(),
                screen: screenForTier(r.tier as never) || "",
            }))
            .filter((r) => r.category && r.screen);
    }

    /**
     * Resolve a category param: if it matches a category type (food, grocery, pharmacy, etc.)
     * return all sub-category slugs under that type. Otherwise return the slug as-is.
     */
    private async resolveCategorySlugs(category: string): Promise<{ slugs: string[]; isType: boolean }> {
        // Known category types - check if the param is a type rather than a slug
        const CATEGORY_TYPES = ["food", "grocery", "pharmacy", "marketplace", "service", "product"];
        const lower = category.toLowerCase();

        if (CATEGORY_TYPES.includes(lower)) {
            // "product" means every PHYSICAL listing type (everything except services);
            // the Marketplace screen uses it so service listings never appear there.
            const rows = await this.productCategoryRepo.find({
                where: lower === "product"
                    ? { type: Not("service"), isActive: true }
                    : { type: lower, isActive: true },
                select: ["slug", "name"],
            });
            // Both the slug and the display name, because product.category is
            // free text. An imported shelf arrives as "Dairy & Eggs" while
            // its category row is slugged "dairy-eggs", and matching only the
            // slug made every imported grocery item invisible on the grocery
            // screen while still being reachable by typing the name.
            const shelves = await this.conciergeShelves(lower);
            // Deduped without regard to case, because a row's slug, that same
            // row's display name and the shelf text on the products are three
            // spellings of one thing and the match below lowercases anyway.
            const seen = new Set<string>();
            const slugs: string[] = [];
            for (const value of [...rows.flatMap((r) => [r.slug, r.name]), ...shelves]) {
                if (!value) continue;
                const key = value.toLowerCase();
                if (seen.has(key)) continue;
                seen.add(key);
                slugs.push(value);
            }
            log.info(
                `[resolveCategorySlugs] type="${lower}" resolved to ${rows.length} categories and ${shelves.length} shelves`,
            );
            if (slugs.length > 0) {
                return { slugs, isType: true };
            }
            // If no sub-categories found for this type, fall through to exact match
            log.warn(`[resolveCategorySlugs] type="${lower}" has 0 sub-categories, falling back to exact match`);
        }

        // One category, asked for by slug or by name. Same reason: whichever
        // the caller used, the products may be filed under the other.
        const one = await this.productCategoryRepo.findOne({
            where: [{ slug: lower }, { name: category }],
            select: ["slug", "name"],
        });
        if (one) return { slugs: [one.slug, one.name].filter(Boolean), isType: false };

        return { slugs: [category], isType: false };
    }

    /**
     * List products with filtering, pagination, and optional merchant scope.
     */
    async getProducts(params: {
        merchantId?: string;
        category?: string;
        search?: string;
        isActive?: boolean;
        page?: number;
        limit?: number;
        country?: string;
        /** Buyer location - when provided with radiusKm, only return products from
         *  merchants within that distance (Haversine). Used to enforce the local
         *  delivery radius (e.g. 20km) so buyers don't see far-away listings. */
        lat?: number;
        lng?: number;
        radiusKm?: number;
        /**
         * The shopper's postal code. Concierge storefronts have no
         * coordinates, so distance cannot speak for them: this is the only
         * thing that keeps a Walmart in Burbank off a shelf in Florida.
         */
        zip?: string;
    }): Promise<{ products: Product[]; total: number; page: number; limit: number }> {
        const page = params.page || 1;
        const limit = Math.min(params.limit || 20, 50);
        const offset = (page - 1) * limit;

        const qb = this.productRepo
            .createQueryBuilder("product")
            .leftJoinAndSelect("product.customizations", "customization")
            .leftJoinAndSelect("customization.options", "option")
            .leftJoinAndSelect("product.merchant", "merchant")
            .leftJoinAndSelect("merchant.merchantProfile", "merchantProfile")
            .where("product.deletedAt IS NULL");

        // Active filter (default: only active for public, all for merchant)
        if (params.isActive !== undefined) {
            qb.andWhere("product.isActive = :isActive", { isActive: params.isActive });
        } else {
            qb.andWhere("product.isActive = true");
        }

        if (params.merchantId) {
            qb.andWhere("product.merchantId = :merchantId", { merchantId: params.merchantId });
        }

        if (params.country) {
            // Merchants who never set a country must not be invisible in every
            // market; show them everywhere until they set one.
            qb.andWhere("(merchant.country = :country OR merchant.country IS NULL)", { country: params.country });
        }

        // Local-radius filter: only products whose merchant is within radiusKm of the
        // buyer. Haversine in SQL; LEAST(1, …) guards acos() against float rounding > 1.
        // Merchants WITHOUT coordinates are included (fail-open): hiding every listing
        // of a provider who has not set a location made new sellers invisible.
        if (
            params.lat != null && !Number.isNaN(params.lat) &&
            params.lng != null && !Number.isNaN(params.lng) &&
            params.radiusKm != null && params.radiusKm > 0
        ) {
            qb.andWhere(
                `("merchantProfile"."latitude" IS NULL OR "merchantProfile"."longitude" IS NULL OR
                    (6371 * acos(LEAST(1,
                        cos(radians(:userLat)) * cos(radians("merchantProfile"."latitude")) *
                        cos(radians("merchantProfile"."longitude") - radians(:userLng)) +
                        sin(radians(:userLat)) * sin(radians("merchantProfile"."latitude"))
                    ))) <= :radiusKm)`,
                { userLat: params.lat, userLng: params.lng, radiusKm: params.radiusKm }
            );
        }

        // Concierge storefronts are shops we buy from in person, and they
        // carry a zip rather than coordinates, so the radius clause above
        // waves them all through: a Walmart in Burbank was showing on a shelf
        // in Florida. Distance cannot answer for them, so the zip does, by
        // the same rule dispatch uses to decide which driver may see the job.
        //
        // Unlike the radius filter this fails CLOSED. A store we cannot prove
        // is near the shopper is one we cannot get to them today, and the
        // whole promise of Same Day is that we can.
        //
        // Asking for ONE merchant is different: the shopper is standing on
        // that shop's page, having got there from a list that already
        // applied this rule. Hiding its shelf there would leave the store
        // page blank.
        // The patches the desk set, so a shopper in Apopka can be shown a
        // shop in Orlando that the postal prefix would have split off.
        const nearby = nearbyZipRule(params.zip, await conciergeService.serviceAreas());
        if (params.merchantId) {
            // nothing to add: they asked for this shop by name
        } else if (nearby) {
            qb.andWhere(
                `(COALESCE("merchantProfile"."fulfillmentType"::text, 'merchant_direct') <> :conciergeType
                    OR ("merchantProfile"."storeZipCode" IN (:...nearZips)
                        OR LEFT("merchantProfile"."storeZipCode", 3) = :zipPrefix))`,
                {
                    conciergeType: FulfillmentType.CONCIERGE_PICKUP,
                    nearZips: nearby.zips,
                    zipPrefix: nearby.prefix,
                },
            );
        } else {
            qb.andWhere(
                `COALESCE("merchantProfile"."fulfillmentType"::text, 'merchant_direct') <> :conciergeType`,
                { conciergeType: FulfillmentType.CONCIERGE_PICKUP },
            );
        }

        if (params.category) {
            const { slugs, isType } = await this.resolveCategorySlugs(params.category);
            // Case insensitive, because product.category is free text a
            // merchant typed while the category slugs are lower case. 190 of
            // the 238 live listings were stored as "Marketplace", "Food" or
            // "Pharmacy" and matched no slug at all, so they were invisible
            // in every category filtered screen in the app, which is most of
            // them. Matching on case rather than on meaning hid four out of
            // every five products in the shop.
            const wanted = slugs.map((slug) => slug.toLowerCase());
            if (wanted.length === 1) {
                qb.andWhere("LOWER(product.category) = :category", { category: wanted[0] });
            } else {
                qb.andWhere("LOWER(product.category) IN (:...categorySlugs)", { categorySlugs: wanted });
            }
            log.info(`[getProducts] category="${params.category}" isType=${isType} → filtering by slugs: [${slugs.join(", ")}]`);
        }

        if (params.search) {
            qb.andWhere(
                "(product.name ILIKE :search OR product.description ILIKE :search OR product.tags::text ILIKE :search)",
                { search: `%${params.search}%` }
            );
        }

        qb.orderBy("product.createdAt", "DESC")
            .addOrderBy("customization.sortOrder", "ASC")
            .addOrderBy("option.sortOrder", "ASC");

        const [products, total] = await qb.skip(offset).take(limit).getManyAndCount();

        log.info(`[getProducts] category="${params.category || 'ALL'}" search="${params.search || ''}" → ${total} total, returning ${products.length}`);

        return { products: products.map((p) => withMerchantCurrency(toPublicImages(p))), total, page, limit };
    }

    /**
     * Get all products for a specific merchant (merchant dashboard - includes inactive).
     */
    async getMerchantProducts(
        merchantId: string,
        page: number = 1,
        limit: number = 20
    ): Promise<{ products: Product[]; total: number; page: number; limit: number }> {
        return this.getProducts({ merchantId, isActive: undefined, page, limit });
    }

    /**
     * Get popular products for a specific merchant based on order frequency (merchant dashboard).
     */
    async getMerchantPopularProducts(
        merchantId: string,
        page: number = 1,
        limit: number = 10
    ): Promise<{ products: Product[]; total: number; page: number; limit: number }> {
        const subquery = AppDataSource.getRepository(Order)
            .createQueryBuilder("order")
            .select("oi.productId")
            .addSelect("COUNT(*)", "orderCount")
            .innerJoin("order.orderItems", "oi")
            .where("order.merchantId = :merchantId", { merchantId })
            .andWhere("order.status IN (:...statuses)", { statuses: [OrderStatus.COMPLETED, OrderStatus.DELIVERED] })
            .groupBy("oi.productId");

        const qb = this.productRepo
            .createQueryBuilder("product")
            .leftJoinAndSelect("product.customizations", "customization")
            .leftJoinAndSelect("customization.options", "option")
            .leftJoinAndSelect("product.merchant", "merchant")
            .leftJoinAndSelect("merchant.merchantProfile", "merchantProfile")
            .where("product.deletedAt IS NULL")
            .andWhere("product.id IN (" + subquery.getQuery() + ")")
            .setParameters(subquery.getParameters())
            .orderBy("orderCount", "DESC")
            .addOrderBy("product.createdAt", "DESC");

        const [products, total] = await qb.skip((page - 1) * limit).take(limit).getManyAndCount();
        return { products: products.map((p) => withMerchantCurrency(toPublicImages(p))), total, page, limit };
    }

    /**
     * Get popular products for a given category based on historical orders.
     */
    async getPopularProducts(category: string = "food", limit: number = 5, country?: string): Promise<Product[]> {
        const safeLimit = Math.min(Math.max(limit || 1, 1), 20);

        // Resolve category type to slugs (e.g. "food" → ["burgers", "pizza", ...])
        const { slugs } = await this.resolveCategorySlugs(category);
        log.info(`[getPopularProducts] category="${category}" resolved to slugs: [${slugs.join(", ")}]`);

        // Build the category filter: single slug = $1 exact match, multiple = ANY($1)
        const categoryFilter = slugs.length === 1
            ? "AND p.category = $1"
            : "AND p.category = ANY($1)";
        const categoryParam = slugs.length === 1 ? slugs[0] : slugs;

        const countryFilter = country ? "AND m.country = $5" : "";
        const params: any[] = [categoryParam, OrderStatus.CANCELLED, OrderStatus.REFUNDED, safeLimit];
        if (country) params.push(country.toUpperCase());

        // Columns use TypeORM's default camelCase naming, so every multi-word column
        // must be quoted (e.g. "merchantId", not merchant_id). Using snake_case here
        // failed with "column p.merchant_id does not exist" and returned zero popular
        // products.
        const rows = await AppDataSource.query(
            `
            SELECT
                p.id,
                p.name,
                p.description,
                p.category,
                p.price,
                p.images,
                p."merchantId" AS "merchantId",
                p."stockQuantity" AS "stockQuantity",
                p."minStockAlert" AS "minStockAlert",
                p."isActive" AS "isActive",
                p."preparationTimeMin" AS "preparationTimeMin",
                p."expirationDate" AS "expirationDate",
                p."dosageInfo" AS "dosageInfo",
                p."prescriptionRequired" AS "prescriptionRequired",
                p."serviceDurationMin" AS "serviceDurationMin",
                p."rentalDuration" AS "rentalDuration",
                p.deposit AS "deposit",
                p."createdAt" AS "createdAt",
                p."updatedAt" AS "updatedAt"
            FROM products p
            INNER JOIN users m ON m.id = p."merchantId"
            INNER JOIN LATERAL (
                SELECT SUM((item->>'quantity')::int) AS popularity
                FROM orders o,
                     jsonb_array_elements(o.items) AS item
                WHERE (item->>'productId')::uuid = p.id
                  AND o.status NOT IN ($2, $3)
            ) pop ON pop.popularity IS NOT NULL
            WHERE p."deletedAt" IS NULL
              AND p."isActive" = true
              ${categoryFilter}
              ${countryFilter}
            ORDER BY pop.popularity DESC
            LIMIT $4
            `,
            params
        );

        log.info(`[getPopularProducts] category="${category}" country="${country || 'ALL'}" → ${rows.length} popular products found`);

        return rows.map((row: any) => ({
            ...row,
            price: typeof row.price === 'string' ? Number(row.price) : row.price,
            images: (row.images || []).map((u: string) => rewriteToPublicAssetUrl(u)).filter(Boolean),
        }));
    }

    // ── Update ──────────────────────────────────────────────────────

    /**
     * Update product fields (not customizations - those have separate endpoints).
     */
    async updateProduct(
        productId: string,
        merchantId: string,
        input: UpdateProductInput
    ): Promise<Product> {
        const product = await this.productRepo.findOne({
            where: { id: productId, merchantId },
        });

        if (!product) {
            throw new Error("Product not found or you don't own this product");
        }

        // Merge only provided fields
        if (input.name !== undefined) product.name = input.name;
        if (input.description !== undefined) product.description = input.description || null;
        if (input.price !== undefined) product.price = input.price;
        if (input.compareAtPrice !== undefined) product.compareAtPrice = input.compareAtPrice;
        if (input.stock_level !== undefined) product.stockQuantity = input.stock_level;
        if (input.stockQuantity !== undefined) product.stockQuantity = input.stockQuantity;
        if (input.min_stock_alert !== undefined) product.minStockAlert = input.min_stock_alert;
        if (input.images !== undefined) product.images = input.images;
        if (input.tags !== undefined) product.tags = input.tags;
        if (input.isActive !== undefined) product.isActive = input.isActive;
        if (input.preparationTimeMin !== undefined) product.preparationTimeMin = input.preparationTimeMin;
        if (input.expirationDate !== undefined)
            product.expirationDate = input.expirationDate ? new Date(input.expirationDate) : null;
        if (input.dosageInfo !== undefined) product.dosageInfo = input.dosageInfo;
        if (input.prescriptionRequired !== undefined)
            product.prescriptionRequired = input.prescriptionRequired;
        if (input.serviceDurationMin !== undefined) product.serviceDurationMin = input.serviceDurationMin;
        if (input.inCall !== undefined) product.inCall = input.inCall;
        if (input.outCall !== undefined) product.outCall = input.outCall;
        if (input.lengthIn !== undefined) product.lengthIn = input.lengthIn;
        if (input.widthIn !== undefined) product.widthIn = input.widthIn;
        if (input.heightIn !== undefined) product.heightIn = input.heightIn;
        if (input.weightLb !== undefined) product.weightLb = input.weightLb;
        if (input.isFragile !== undefined) product.isFragile = input.isFragile;
        if (input.isPerishable !== undefined) product.isPerishable = input.isPerishable;
        if (input.requiresOpenAir !== undefined) product.requiresOpenAir = input.requiresOpenAir;
        if (product.inCall === false && product.outCall === false) {
            throw new Error("Select at least one service type: in-call (at your location) or out-call (in-home).");
        }
        if (input.rentalDuration !== undefined) product.rentalDuration = input.rentalDuration as any;
        if (input.deposit !== undefined) product.deposit = input.deposit;

        await this.productRepo.save(product);
        log.info("Product updated", { productId, merchantId });

        await this.replaceCustomizations(productId, input);

        return this.getProductById(productId) as Promise<Product>;
    }

    // ── Delete (soft) ───────────────────────────────────────────────

    /**
     * Soft-delete a product.
     */
    async deleteProduct(productId: string, merchantId: string): Promise<void> {
        const product = await this.productRepo.findOne({
            where: { id: productId, merchantId },
        });

        if (!product) {
            throw new Error("Product not found or you don't own this product");
        }

        await this.productRepo.softDelete(productId);
        await this.incrementProductCount(merchantId, -1);

        log.info("Product soft-deleted", { productId, merchantId });
    }

    // ── Images ──────────────────────────────────────────────────────

    /**
     * Add an image URL to a product's images array.
     */
    async addProductImage(productId: string, merchantId: string, imageUrl: string): Promise<Product> {
        const product = await this.productRepo.findOne({
            where: { id: productId, merchantId },
        });

        if (!product) {
            throw new Error("Product not found or you don't own this product");
        }

        product.images = [...product.images, imageUrl];
        await this.productRepo.save(product);

        log.info("Product image added", { productId, imageCount: product.images.length });
        return this.getProductById(productId) as Promise<Product>;
    }

    /**
     * Remove an image URL from a product's images array.
     */
    async removeProductImage(productId: string, merchantId: string, imageUrl: string): Promise<Product> {
        const product = await this.productRepo.findOne({
            where: { id: productId, merchantId },
        });

        if (!product) {
            throw new Error("Product not found or you don't own this product");
        }

        product.images = product.images.filter((img) => img !== imageUrl);
        await this.productRepo.save(product);

        log.info("Product image removed", { productId, imageCount: product.images.length });
        return this.getProductById(productId) as Promise<Product>;
    }

    // ── Customizations ──────────────────────────────────────────────

    /**
     * Add a customization group (with options) to a product.
     */
    async addCustomization(
        productId: string,
        merchantId: string,
        input: CreateCustomizationInput
    ): Promise<Product> {
        // Verify ownership
        const product = await this.productRepo.findOne({
            where: { id: productId, merchantId },
        });
        if (!product) throw new Error("Product not found or you don't own this product");

        const customization = this.customizationRepo.create({
            productId,
            title: input.title,
            isRequired: input.isRequired ?? false,
            minSelections: input.minSelections ?? 0,
            maxSelections: input.maxSelections ?? 1,
            sortOrder: input.sortOrder ?? 0,
        });
        const savedCust = await this.customizationRepo.save(customization);

        if (input.options?.length) {
            const options = input.options.map((opt) =>
                this.optionRepo.create({
                    customizationId: savedCust.id,
                    name: opt.name,
                    price: opt.price ?? 0,
                    isDefault: opt.isDefault ?? false,
                    sortOrder: opt.sortOrder ?? 0,
                })
            );
            await this.optionRepo.save(options);
        }

        log.info("Customization added", { productId, customizationId: savedCust.id });
        return this.getProductById(productId) as Promise<Product>;
    }

    /**
     * Update a customization group.
     */
    async updateCustomization(
        customizationId: string,
        merchantId: string,
        input: Partial<CreateCustomizationInput>
    ): Promise<ProductCustomization> {
        const customization = await this.customizationRepo.findOne({
            where: { id: customizationId },
            relations: { product: true },
        });

        if (!customization || customization.product.merchantId !== merchantId) {
            throw new Error("Customization not found or you don't own this product");
        }

        if (input.title !== undefined) customization.title = input.title;
        if (input.isRequired !== undefined) customization.isRequired = input.isRequired;
        if (input.minSelections !== undefined) customization.minSelections = input.minSelections;
        if (input.maxSelections !== undefined) customization.maxSelections = input.maxSelections;
        if (input.sortOrder !== undefined) customization.sortOrder = input.sortOrder;

        return this.customizationRepo.save(customization);
    }

    /**
     * Delete a customization group (cascades to options).
     */
    async deleteCustomization(customizationId: string, merchantId: string): Promise<void> {
        const customization = await this.customizationRepo.findOne({
            where: { id: customizationId },
            relations: { product: true },
        });

        if (!customization || customization.product.merchantId !== merchantId) {
            throw new Error("Customization not found or you don't own this product");
        }

        await this.customizationRepo.delete(customizationId);
        log.info("Customization deleted", { customizationId });
    }

    // ── Options ─────────────────────────────────────────────────────

    /**
     * Add an option to a customization group.
     */
    async addOption(
        customizationId: string,
        merchantId: string,
        input: CreateOptionInput
    ): Promise<CustomizationOption> {
        const customization = await this.customizationRepo.findOne({
            where: { id: customizationId },
            relations: { product: true },
        });

        if (!customization || customization.product.merchantId !== merchantId) {
            throw new Error("Customization not found or you don't own this product");
        }

        const option = this.optionRepo.create({
            customizationId,
            name: input.name,
            price: input.price ?? 0,
            isDefault: input.isDefault ?? false,
            sortOrder: input.sortOrder ?? 0,
        });

        return this.optionRepo.save(option);
    }

    /**
     * Update an option.
     */
    async updateOption(
        optionId: string,
        merchantId: string,
        input: Partial<CreateOptionInput>
    ): Promise<CustomizationOption> {
        const option = await this.optionRepo.findOne({
            where: { id: optionId },
            relations: { customization: { product: true } },
        });

        if (!option || option.customization.product.merchantId !== merchantId) {
            throw new Error("Option not found or you don't own this product");
        }

        if (input.name !== undefined) option.name = input.name;
        if (input.price !== undefined) option.price = input.price;
        if (input.isDefault !== undefined) option.isDefault = input.isDefault;
        if (input.sortOrder !== undefined) option.sortOrder = input.sortOrder;

        return this.optionRepo.save(option);
    }

    /**
     * Delete an option.
     */
    async deleteOption(optionId: string, merchantId: string): Promise<void> {
        const option = await this.optionRepo.findOne({
            where: { id: optionId },
            relations: { customization: { product: true } },
        });

        if (!option || option.customization.product.merchantId !== merchantId) {
            throw new Error("Option not found or you don't own this product");
        }

        await this.optionRepo.delete(optionId);
    }

    // ── Stock Management ────────────────────────────────────────────

    /**
     * Bulk-update stock quantities (e.g. after daily stock count).
     */
    async updateStock(
        merchantId: string,
        items: { productId: string; stockQuantity: number }[]
    ): Promise<void> {
        const productIds = items.map((i) => i.productId);
        const products = await this.productRepo.find({
            where: { id: In(productIds), merchantId },
        });

        if (products.length !== items.length) {
            throw new Error("One or more products not found or not owned by you");
        }

        for (const item of items) {
            await this.productRepo.update(
                { id: item.productId, merchantId },
                { stockQuantity: item.stockQuantity }
            );
        }

        log.info("Stock updated", { merchantId, itemCount: items.length });
    }

    /**
     * Decrement stock for ordered items (called during checkout).
     * When an item carries a variantId, the variant's stock is used instead of
     * the product's. Returns false if any item is out of stock.
     */
    async decrementStock(
        items: { productId: string; quantity: number; variantId?: string | null }[]
    ): Promise<{ success: boolean; outOfStock?: string[] }> {
        const outOfStock: string[] = [];

        for (const item of items) {
            if (item.variantId) {
                const variant = await this.variantRepo.findOne({ where: { id: item.variantId, isActive: true } });
                if (!variant || variant.stockQuantity < item.quantity) outOfStock.push(item.productId);
                continue;
            }
            const product = await this.productRepo.findOne({
                where: { id: item.productId, isActive: true },
            });

            if (!product || product.stockQuantity < item.quantity) {
                outOfStock.push(item.productId);
                continue;
            }
        }

        if (outOfStock.length > 0) {
            return { success: false, outOfStock };
        }

        // All items in stock - decrement
        for (const item of items) {
            if (item.variantId) {
                await this.variantRepo.decrement({ id: item.variantId }, "stockQuantity", item.quantity);
                continue;
            }
            const product = await this.productRepo.findOne({ where: { id: item.productId } });
            if (!product) continue;

            const newQuantity = product.stockQuantity - item.quantity;

            await this.productRepo.update(
                { id: item.productId },
                { stockQuantity: newQuantity }
            );

            // Check for low stock alert
            if (newQuantity <= product.minStockAlert && product.minStockAlert > 0) {
                await this.notificationService.notify(
                    product.merchantId,
                    NotificationType.LOW_STOCK_ALERT,
                    "Low Stock Alert! ⚠️",
                    `${product.name} has only ${newQuantity} left. Restock soon!`,
                    { productId: product.id, stockLevel: newQuantity }
                );
            }
        }

        return { success: true };
    }

    /**
     * Restore stock when an order is cancelled.
     */
    async restoreStock(items: { productId: string; quantity: number; variantId?: string | null }[]): Promise<void> {
        for (const item of items) {
            if (item.variantId) {
                await this.variantRepo.increment({ id: item.variantId }, "stockQuantity", item.quantity);
                continue;
            }
            await this.productRepo
                .createQueryBuilder()
                .update(Product)
                .set({ stockQuantity: () => `"stockQuantity" + ${item.quantity}` })
                .where("id = :id", { id: item.productId })
                .execute();
        }
    }

    // ── Helpers ──────────────────────────────────────────────────────

    private async incrementProductCount(merchantId: string, delta: number): Promise<void> {
        const stats = await this.statsRepo.findOne({ where: { merchantId } });
        if (stats) {
            stats.totalProducts = Math.max(0, stats.totalProducts + delta);
            await this.statsRepo.save(stats);
        } else {
            // Create stats row if missing
            const newStats = this.statsRepo.create({
                merchantId,
                totalProducts: Math.max(0, delta),
            });
            await this.statsRepo.save(newStats);
        }
    }
}
