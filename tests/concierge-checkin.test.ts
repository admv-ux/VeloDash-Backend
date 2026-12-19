import { AppDataSource } from "../src/db/data-source";
import {
    ConciergeService,
    CANCEL_REDISPATCH_BOOST,
    MAX_DISPATCH_BOOST,
} from "../src/services/concierge-service";
import { OrderStatus } from "../src/models/order";

/**
 * Curbside check-in and what happens when a driver walks away.
 *
 * Both exist because a concierge order is already paid for: the shopping is
 * on a shelf with our money in it, so a driver sitting unannounced in bay 7
 * and a driver who drops the job are the two ways that money goes to waste.
 */

const wire = (order: any) => {
    const orderRepo = {
        findOne: jest.fn().mockResolvedValue(order),
        save: jest.fn(async (x: any) => x),
        find: jest.fn().mockResolvedValue([]),
        create: jest.fn((x: any) => x),
    };
    const other = {
        findOne: jest.fn().mockResolvedValue(null),
        find: jest.fn().mockResolvedValue([]),
        save: jest.fn(async (x: any) => x),
        create: jest.fn((x: any) => x),
    };
    jest.spyOn(AppDataSource, "getRepository").mockImplementation(((entity: any) => {
        const name = typeof entity === "function" ? entity.name : String(entity);
        return name === "Order" ? orderRepo : other;
    }) as any);
    return { orderRepo, service: new ConciergeService() };
};

const live = (over: any = {}) => ({
    id: "order-1",
    orderNumber: "VD-1001",
    status: OrderStatus.DRIVER_ASSIGNED,
    driverId: "driver-1",
    storeZipCode: "90015",
    conciergeArrivedAt: null,
    conciergeStallNumber: null,
    conciergeCheckedInAt: null,
    conciergeDispatchBoost: 0,
    conciergeDispatchBoostedAt: null,
    conciergeUnclaimedAlertAt: null,
    conciergeStoreDelayReportedAt: null,
    conciergeStoreDelayNote: null,
    ...over,
});

beforeEach(() => jest.restoreAllMocks());

describe("markArrived", () => {
    it("records the time and the bay", async () => {
        const order = live();
        const { service } = wire(order);
        await service.markArrived("order-1", "driver-1", " 7 ");
        expect(order.conciergeArrivedAt).toBeInstanceOf(Date);
        expect(order.conciergeStallNumber).toBe("7");
    });

    it("keeps the first arrival time when the driver taps again", async () => {
        const first = new Date("2026-12-19T10:00:00Z");
        const order = live({ conciergeArrivedAt: first });
        const { service } = wire(order);
        await service.markArrived("order-1", "driver-1", null);
        expect(order.conciergeArrivedAt).toBe(first);
    });

    it("still takes a bay number sent after the first tap", async () => {
        // A driver who taps before reading the bay sign must not be stuck.
        const order = live({ conciergeArrivedAt: new Date() });
        const { service } = wire(order);
        await service.markArrived("order-1", "driver-1", "12");
        expect(order.conciergeStallNumber).toBe("12");
    });

    it("refuses somebody else's delivery", async () => {
        const { service } = wire(live());
        await expect(service.markArrived("order-1", "driver-2", "7")).rejects.toThrow(/not yours/);
    });

    it("refuses an order that is not a concierge pickup", async () => {
        const { service } = wire(live({ storeZipCode: null }));
        await expect(service.markArrived("order-1", "driver-1", "7")).rejects.toThrow(/not a concierge/);
    });

    it("caps a bay number at what the column holds", async () => {
        const order = live();
        const { service } = wire(order);
        await service.markArrived("order-1", "driver-1", "9".repeat(60));
        expect(order.conciergeStallNumber).toHaveLength(20);
    });

    it("treats a blank bay as no bay", async () => {
        const order = live();
        const { service } = wire(order);
        await service.markArrived("order-1", "driver-1", "   ");
        expect(order.conciergeStallNumber).toBeNull();
    });
});

describe("markCheckedIn", () => {
    it("refuses before the driver has said they are there", async () => {
        const { service } = wire(live());
        await expect(service.markCheckedIn("order-1", "admin-1")).rejects.toThrow(/has not said/);
    });

    it("stamps the time once the driver has arrived", async () => {
        const order = live({ conciergeArrivedAt: new Date(), conciergeStallNumber: "7" });
        const { service } = wire(order);
        await service.markCheckedIn("order-1", "admin-1");
        expect(order.conciergeCheckedInAt).toBeInstanceOf(Date);
    });

    it("does not move the time on a second press", async () => {
        const first = new Date("2026-12-19T10:05:00Z");
        const order = live({ conciergeArrivedAt: new Date(), conciergeCheckedInAt: first });
        const { service, orderRepo } = wire(order);
        await service.markCheckedIn("order-1", "admin-1");
        expect(order.conciergeCheckedInAt).toBe(first);
        expect(orderRepo.save).not.toHaveBeenCalled();
    });

    it("refuses an order that is not a concierge pickup", async () => {
        const { service } = wire(live({ storeZipCode: null, conciergeArrivedAt: new Date() }));
        await expect(service.markCheckedIn("order-1", "admin-1")).rejects.toThrow(/not a concierge/);
    });
});

describe("redispatchAfterCancel", () => {
    it("raises the pay and opens it to the whole area", async () => {
        const order = live({ status: OrderStatus.READY_FOR_DELIVERY, driverId: null });
        const { service } = wire(order);
        await service.redispatchAfterCancel("order-1");
        expect(order.conciergeDispatchBoost).toBe(CANCEL_REDISPATCH_BOOST);
        expect(order.conciergeDispatchBoostedAt).toBeInstanceOf(Date);
    });

    it("puts it back on the desk's urgent list even if it was flagged before", async () => {
        const order = live({
            status: OrderStatus.READY_FOR_DELIVERY,
            driverId: null,
            conciergeUnclaimedAlertAt: new Date("2026-12-19T09:00:00Z"),
        });
        const { service } = wire(order);
        await service.redispatchAfterCancel("order-1");
        expect(order.conciergeUnclaimedAlertAt!.getTime()).toBeGreaterThan(
            new Date("2026-12-19T09:00:00Z").getTime(),
        );
    });

    it("adds to a boost that is already there rather than replacing it", async () => {
        const order = live({ status: OrderStatus.READY_FOR_DELIVERY, conciergeDispatchBoost: 5 });
        const { service } = wire(order);
        await service.redispatchAfterCancel("order-1");
        expect(order.conciergeDispatchBoost).toBe(5 + CANCEL_REDISPATCH_BOOST);
    });

    it("never goes past the cap, however many drivers drop it", async () => {
        const order = live({
            status: OrderStatus.READY_FOR_DELIVERY,
            conciergeDispatchBoost: MAX_DISPATCH_BOOST,
        });
        const { service } = wire(order);
        await service.redispatchAfterCancel("order-1");
        expect(order.conciergeDispatchBoost).toBe(MAX_DISPATCH_BOOST);
    });

    it("clears a store delay the last driver reported", async () => {
        // The next driver arrives at a different time. Leaving it set would
        // keep the order on the delay list with nobody standing there.
        const order = live({
            status: OrderStatus.READY_FOR_DELIVERY,
            conciergeStoreDelayReportedAt: new Date(),
            conciergeStoreDelayNote: "Counter said 20 more minutes",
        });
        const { service } = wire(order);
        await service.redispatchAfterCancel("order-1");
        expect(order.conciergeStoreDelayReportedAt).toBeNull();
        expect(order.conciergeStoreDelayNote).toBeNull();
    });

    it("leaves an ordinary delivery alone", async () => {
        const order = live({ storeZipCode: null });
        const { service, orderRepo } = wire(order);
        await expect(service.redispatchAfterCancel("order-1")).resolves.toBeNull();
        expect(orderRepo.save).not.toHaveBeenCalled();
    });

    it("is quiet about an order that is gone", async () => {
        const { service } = wire(null);
        await expect(service.redispatchAfterCancel("order-1")).resolves.toBeNull();
    });
});
