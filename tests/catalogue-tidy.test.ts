import { AppDataSource } from "../src/db/data-source";
import { CatalogueTidyService } from "../src/services/shop/catalogue-tidy-service";

/**
 * The tidy pass rewrites stored product rows, so the thing worth pinning is
 * that it writes nothing unless it is asked to, and that it only ever makes
 * the change the shared rules sanction.
 */

const product = (over: any = {}): any => ({
    id: "p1",
    name: "A product",
    categoryId: null,
    categoryName: null,
    isActive: true,
    ...over,
});

const wire = (rows: any[], categories: any[] = []) => {
    const productRepo = {
        find: jest.fn().mockResolvedValue(rows),
        save: jest.fn(async (x: any) => x),
    };
    const categoryRepo = {
        findOne: jest.fn(async ({ where }: any) =>
            categories.find(c => c.zendropCategoryId === where.zendropCategoryId) || null),
        save: jest.fn(async (x: any) => x),
        create: jest.fn((x: any) => ({ ...x, isCarried: false })),
    };
    jest.spyOn(AppDataSource, "getRepository").mockImplementation((entity: any) => {
        const name = typeof entity === "function" ? entity.name : String(entity);
        return (name === "ShopCategory" ? categoryRepo : productRepo) as any;
    });
    return { service: new CatalogueTidyService(), productRepo, categoryRepo };
};

afterEach(() => jest.restoreAllMocks());

describe("CatalogueTidyService", () => {
    it("defaults to a dry run and writes nothing", async () => {
        const { service, productRepo, categoryRepo } = wire([
            product({ name: "Bounce HouseInflatable Castle" }),
            product({ id: "p2", name: "Halo Hair Extensions Real Human Hair" }),
        ]);
        const result = await service.run();
        expect(result.dryRun).toBe(true);
        expect(result.renamed).toBe(1);
        expect(result.recategorised).toBe(1);
        expect(productRepo.save).not.toHaveBeenCalled();
        expect(categoryRepo.save).not.toHaveBeenCalled();
    });

    it("treats dryRun: false as the only way to write", async () => {
        const { service, productRepo } = wire([product({ name: "Halo Hair Extensions" })]);
        const result = await service.run({ dryRun: false });
        expect(result.dryRun).toBe(false);
        expect(productRepo.save).toHaveBeenCalledTimes(1);
        expect(productRepo.save.mock.calls[0][0].categoryName).toBe("Hairdressing & Cosmetology");
    });

    it("reports the same counts a dry run promised when it then applies them", async () => {
        const rows = () => [
            product({ name: "22Inch Braiding Hair" }),
            product({ id: "p2", name: "For iPhone 14 Case", categoryId: 25, categoryName: "Clothing Accessories" }),
            product({ id: "p3", name: "Exfoliating Whitening Skin" }),
        ];
        const dry = await wire(rows()).service.run({ dryRun: true });
        jest.restoreAllMocks();
        const wet = await wire(rows()).service.run({ dryRun: false });
        expect(wet.renamed).toBe(dry.renamed);
        expect(wet.recategorised).toBe(dry.recategorised);
        expect(wet.stillUncategorised).toBe(dry.stillUncategorised);
    });

    it("counts a product no rule recognises as still uncategorised", async () => {
        const { service } = wire([
            product({ name: "PTZ Projector 4K HD" }),
            product({ id: "p2", name: "Exfoliating Whitening Skin" }),
        ]);
        const result = await service.run();
        expect(result.stillUncategorised).toBe(2);
        expect(result.recategorised).toBe(0);
        expect(result.renamed).toBe(0);
    });

    it("leaves a product alone when its stored category is already right", async () => {
        const { service, productRepo } = wire([
            product({ name: "Halo Hair Extensions", categoryId: 88, categoryName: "Hairdressing & Cosmetology" }),
        ]);
        const result = await service.run({ dryRun: false });
        expect(result.recategorised).toBe(0);
        expect(productRepo.save).not.toHaveBeenCalled();
    });

    it("marks a category carried once, not once per product", async () => {
        const { service, categoryRepo } = wire([
            product({ id: "a", name: "Halo Hair Extensions" }),
            product({ id: "b", name: "Clip in Hair Extensions" }),
            product({ id: "c", name: "Sew in Hair Extensions" }),
        ]);
        await service.run({ dryRun: false });
        expect(categoryRepo.save).toHaveBeenCalledTimes(1);
        expect(categoryRepo.save.mock.calls[0][0].zendropCategoryId).toBe(88);
    });

    it("does not re-save a category that is already carried", async () => {
        const { service, categoryRepo } = wire(
            [product({ name: "Halo Hair Extensions" })],
            [{ zendropCategoryId: 88, name: "Hairdressing & Cosmetology", isCarried: true }],
        );
        await service.run({ dryRun: false });
        expect(categoryRepo.save).not.toHaveBeenCalled();
    });

    it("only reads active products", async () => {
        const { service, productRepo } = wire([]);
        await service.run();
        expect(productRepo.find).toHaveBeenCalledWith({ where: { isActive: true } });
    });

    it("caps the sample list so a full pass cannot flood the dashboard", async () => {
        const rows = Array.from({ length: 60 }, (_, i) =>
            product({ id: `p${i}`, name: `${i} Halo Hair Extensions` }));
        const { service } = wire(rows);
        const result = await service.run();
        expect(result.recategorised).toBe(60);
        expect(result.samples.length).toBe(25);
    });

    it("records what a change was, not just that there was one", async () => {
        const { service } = wire([
            product({ name: "For iPhone 14 Case", categoryId: 25, categoryName: "Clothing Accessories" }),
        ]);
        const [sample] = (await service.run()).samples;
        expect(sample.wasCategory).toBe("Clothing Accessories");
        expect(sample.newCategory).toBe("Electronics Accessories");
    });

    it("renames and recategorises the same product in one pass", async () => {
        const { service, productRepo } = wire([
            product({ name: "Bounce HouseInflatable Castle 3-12Outdoor Kids Shoes" }),
        ]);
        await service.run({ dryRun: false });
        expect(productRepo.save).toHaveBeenCalledTimes(1);
        const saved = productRepo.save.mock.calls[0][0];
        expect(saved.name).toBe("Bounce House Inflatable Castle 3-12 Outdoor Kids Shoes");
        expect(saved.categoryName).toBe("Shoes");
    });

    it("handles an empty catalogue", async () => {
        const { service } = wire([]);
        expect(await service.run()).toMatchObject({
            scanned: 0, renamed: 0, recategorised: 0, stillUncategorised: 0, samples: [],
        });
    });
});
