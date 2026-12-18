import { AppDataSource } from "../../db/data-source";
import { ShopProduct } from "../../models/shop-product";
import { ShopCategory } from "../../models/shop-category";
import { categoryFor } from "../../config/shop-category-rules";
import { cleanProductName } from "../../config/shop-product-name";
import { createServiceLogger } from "../../utils/logger";

const log = createServiceLogger("CatalogueTidy");

/**
 * Apply the name and category rules to the catalogue we already hold.
 *
 * The sync jobs apply the same two rules as products come in, which fixes the
 * catalogue eventually: a full store pass takes about 35 minutes and only
 * runs on its schedule. That is too slow to be useful when a rule is added,
 * and it leaves the admin with no way to see what a rule would do. So this
 * runs the identical rules over the stored rows, with a dry run that changes
 * nothing and reports what it would change.
 *
 * It is deliberately the same two functions the sync calls, not a copy of
 * them: a tidy that disagreed with the sync would be undone by the next pass.
 */

export interface TidyChange {
    productId: string;
    name: string;
    newName?: string;
    wasCategory?: string | null;
    newCategory?: string;
}

export interface TidyResult {
    scanned: number;
    renamed: number;
    recategorised: number;
    stillUncategorised: number;
    dryRun: boolean;
    /** The first few changes, so the admin can see the shape of the pass. */
    samples: TidyChange[];
}

/** Enough to judge a pass by, without sending 1,500 rows to a dashboard. */
const MAX_SAMPLES = 25;

export class CatalogueTidyService {
    private get productRepo() { return AppDataSource.getRepository(ShopProduct); }
    private get categoryRepo() { return AppDataSource.getRepository(ShopCategory); }

    async run(options: { dryRun?: boolean } = {}): Promise<TidyResult> {
        const dryRun = options.dryRun !== false;
        const products = await this.productRepo.find({ where: { isActive: true } });

        let renamed = 0;
        let recategorised = 0;
        let stillUncategorised = 0;
        const samples: TidyChange[] = [];
        // Categories a rule routed into, so each is marked carried once rather
        // than once per product.
        const touchedCategories = new Map<number, string>();

        for (const row of products) {
            const change: TidyChange = { productId: row.id, name: row.name };
            let dirty = false;

            const tidyName = cleanProductName(row.name);
            if (tidyName && tidyName !== row.name) {
                change.newName = tidyName;
                row.name = tidyName;
                renamed++;
                dirty = true;
            }

            const byName = categoryFor(row.name, { id: row.categoryId, name: row.categoryName });
            if (byName) {
                change.wasCategory = row.categoryName;
                change.newCategory = byName.name;
                row.categoryId = byName.id;
                row.categoryName = byName.name;
                touchedCategories.set(byName.id, byName.name);
                recategorised++;
                dirty = true;
            }

            if (!row.categoryId) stillUncategorised++;

            if (dirty) {
                if (samples.length < MAX_SAMPLES) samples.push(change);
                if (!dryRun) await this.productRepo.save(row);
            }
        }

        if (!dryRun) {
            for (const [id, name] of touchedCategories) {
                await this.markCarried(id, name);
            }
        }

        log.info("Catalogue tidy finished", {
            scanned: products.length, renamed, recategorised, stillUncategorised, dryRun,
        });

        return { scanned: products.length, renamed, recategorised, stillUncategorised, dryRun, samples };
    }

    /**
     * The storefront only lists categories flagged `isCarried`, so a product
     * routed into a category nothing has marked would land somewhere the
     * filter never offers.
     */
    private async markCarried(zendropCategoryId: number, name: string): Promise<void> {
        let category = await this.categoryRepo.findOne({ where: { zendropCategoryId } });
        if (!category) {
            category = this.categoryRepo.create({
                zendropCategoryId,
                name,
                parentId: null,
                productCount: 0,
            });
        }
        if (!category.isCarried) {
            category.isCarried = true;
            await this.categoryRepo.save(category);
        }
    }
}

export const catalogueTidyService = new CatalogueTidyService();
