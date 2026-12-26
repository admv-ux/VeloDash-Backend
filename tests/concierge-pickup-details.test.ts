import { conciergeService } from "../src/services/concierge-service";
import { OrderStatus, PickupHandoffType } from "../src/models/order";

/**
 * Correcting the pickup facts after the order was placed.
 *
 * markOrdered takes them once and then refuses to run again, which is right
 * for the status change and wrong for the facts: a confirmation number is
 * read off somebody else's screen and mistyped, and a driver standing at a
 * counter with the wrong number collects nothing. Before this the only
 * repair was a write straight into the database.
 */

const svc = conciergeService as any;

const wire = (order: any) => {
    const saved: any[] = [];
    svc.orderRepo = {
        findOne: jest.fn(async ({ where }: any) => (where.id === order.id ? order : null)),
        save: jest.fn(async (o: any) => { saved.push({ ...o }); return o; }),
    };
    svc.historyRepo = {
        create: jest.fn((row: any) => row),
        save: jest.fn(async (row: any) => row),
    };
    return { saved };
};

const placed = (over: Partial<any> = {}) => ({
    id: "o1",
    status: OrderStatus.ORDERED_AWAITING_PREP,
    conciergeConfirmationCode: "ABC123",
    conciergePickupName: "VeloDash - Sol",
    conciergePickupInstructions: null,
    conciergeHandoffType: PickupHandoffType.CURBSIDE,
    conciergeStoreTotalPaid: null,
    conciergeEstimatedReadyAt: null,
    storeZipCode: "32810",
    storeAddress: null,
    ...over,
});

afterEach(() => jest.restoreAllMocks());

describe("updatePickupDetails", () => {
    it("corrects a mistyped confirmation number without moving the order", async () => {
        const order = placed();
        wire(order);

        const out = await conciergeService.updatePickupDetails(
            "o1", { confirmationCode: "ABC124" }, "admin1",
        );

        expect(out.conciergeConfirmationCode).toBe("ABC124");
        expect(out.status).toBe(OrderStatus.ORDERED_AWAITING_PREP);
    });

    it("leaves every field the caller did not send alone", async () => {
        const order = placed();
        wire(order);

        await conciergeService.updatePickupDetails("o1", { confirmationCode: "XYZ" }, null);

        expect(order.conciergePickupName).toBe("VeloDash - Sol");
        expect(order.conciergeHandoffType).toBe(PickupHandoffType.CURBSIDE);
        expect(order.storeZipCode).toBe("32810");
    });

    it("writes what changed into the history, so a mistyped number leaves a trace", async () => {
        const order = placed();
        wire(order);

        await conciergeService.updatePickupDetails(
            "o1", { confirmationCode: "XYZ", pickupName: "VeloDash - Ama" }, "admin1",
        );

        const row = svc.historyRepo.create.mock.calls[0][0];
        expect(row.note).toContain("confirmation number");
        expect(row.note).toContain("pickup name");
        expect(row.fromStatus).toBe(OrderStatus.ORDERED_AWAITING_PREP);
        expect(row.toStatus).toBe(OrderStatus.ORDERED_AWAITING_PREP);
    });

    it("refuses to blank the confirmation number or the pickup name", async () => {
        wire(placed());
        await expect(conciergeService.updatePickupDetails("o1", { confirmationCode: "  " }, null))
            .rejects.toThrow(/confirmation number is required/);

        wire(placed());
        await expect(conciergeService.updatePickupDetails("o1", { pickupName: "" }, null))
            .rejects.toThrow(/pickup name is required/);
    });

    it("refuses a handover that is not one of the three", async () => {
        wire(placed());
        await expect(
            conciergeService.updatePickupDetails("o1", { handoffType: "teleport" as any }, null),
        ).rejects.toThrow(/must be one of/);
    });

    it("refuses a store total that is not a number", async () => {
        wire(placed());
        await expect(conciergeService.updatePickupDetails("o1", { storeTotalPaid: -4 }, null))
            .rejects.toThrow(/has to be a number/);
    });

    it("rounds the store total to the cent", async () => {
        const order = placed();
        wire(order);
        await conciergeService.updatePickupDetails("o1", { storeTotalPaid: 41.239 }, null);
        expect(order.conciergeStoreTotalPaid).toBe(41.24);
    });

    it("clears the ready time when an empty one is sent", async () => {
        const order = placed({ conciergeEstimatedReadyAt: new Date() });
        wire(order);
        await conciergeService.updatePickupDetails("o1", { estimatedReadyAt: "" }, null);
        expect(order.conciergeEstimatedReadyAt).toBeNull();
    });

    it("refuses a ready time that is not a date", async () => {
        wire(placed());
        await expect(
            conciergeService.updatePickupDetails("o1", { estimatedReadyAt: "half two" }, null),
        ).rejects.toThrow(/not a valid date/);
    });

    it("still allows a correction while a driver is on the way to the store", async () => {
        const order = placed({ status: OrderStatus.DRIVER_ASSIGNED });
        wire(order);
        const out = await conciergeService.updatePickupDetails("o1", { confirmationCode: "NEW" }, null);
        expect(out.conciergeConfirmationCode).toBe("NEW");
    });

    it("refuses once the bag has been collected: that is history, not a fact to fix", async () => {
        wire(placed({ status: OrderStatus.DELIVERED }));
        await expect(conciergeService.updatePickupDetails("o1", { confirmationCode: "NEW" }, null))
            .rejects.toThrow(/can only be changed before it is collected/);
    });

    it("says so when there is no such order", async () => {
        wire(placed());
        await expect(conciergeService.updatePickupDetails("nope", { confirmationCode: "X" }, null))
            .rejects.toThrow(/Order not found/);
    });
});
