import { Response } from "express";
import { AuthRequest } from "../middleware/role-middleware";
import { conciergeService } from "../services/concierge-service";
import { createServiceLogger } from "../utils/logger";

const log = createServiceLogger("ConciergeController");

/**
 * The operations desk for concierge pickups.
 *
 * Three calls, matching what someone actually does: see what is waiting,
 * record what the store gave us when we bought it, and release the job to
 * drivers when the store says it is packed.
 */
export class ConciergeController {
    /** Everything waiting on us, oldest first. */
    getQueue = async (_req: AuthRequest, res: Response) => {
        try {
            const orders = await conciergeService.queue();
            return res.json({
                orders: orders.map((o) => ({
                    id: o.id,
                    orderNumber: o.orderNumber,
                    status: o.status,
                    createdAt: o.createdAt,
                    currency: o.currency,
                    totalAmount: Number(o.totalAmount),
                    items: o.items,
                    customerName: (o as any).customer
                        ? `${(o as any).customer.firstName ?? ""} ${(o as any).customer.lastName ?? ""}`.trim()
                        : null,
                    customerPhone: (o as any).customer?.phoneNumber ?? null,
                    storeName: (o as any).merchant?.merchantProfile?.businessName ?? null,
                    merchantId: o.merchantId,
                    deliveryAddress: o.deliveryAddress,
                    deliveryWindowStart: o.deliveryWindowStart,
                    deliveryWindowEnd: o.deliveryWindowEnd,
                    storeZipCode: o.storeZipCode,
                    storeAddress: o.storeAddress,
                    conciergeConfirmationCode: o.conciergeConfirmationCode,
                    conciergePickupName: o.conciergePickupName,
                    conciergePickupInstructions: o.conciergePickupInstructions,
                    conciergeOrderedAt: o.conciergeOrderedAt,
                })),
                total: orders.length,
            });
        } catch (error) {
            log.error("Error loading concierge queue", { error: (error as Error).message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    /** Step 3: we bought it from the store; here is what they gave us. */
    markOrdered = async (req: AuthRequest, res: Response) => {
        try {
            const order = await conciergeService.markOrdered(
                req.params.id,
                {
                    confirmationCode: req.body.confirmationCode,
                    pickupName: req.body.pickupName,
                    pickupInstructions: req.body.pickupInstructions,
                    storeZipCode: req.body.storeZipCode,
                    storeAddress: req.body.storeAddress,
                },
                req.user?.id ?? null,
            );
            return res.json({ message: "Pickup details saved", order });
        } catch (error) {
            const message = (error as Error).message;
            // These are all things the operator can fix by typing something
            // different, so they are 400s with the reason, not 500s.
            if (
                message.includes("not found") ||
                message.includes("required") ||
                message.startsWith("Order is")
            ) {
                return res.status(400).json({ message });
            }
            log.error("Error recording concierge order", { error: message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };

    /** Step 4: the store says it is packed. Opens the job to drivers. */
    markReady = async (req: AuthRequest, res: Response) => {
        try {
            const order = await conciergeService.markReadyForPickup(
                req.params.id,
                req.user?.id ?? null,
            );
            return res.json({
                message: "Released to drivers",
                order: {
                    id: order.id,
                    orderNumber: order.orderNumber,
                    status: order.status,
                    storeZipCode: order.storeZipCode,
                },
            });
        } catch (error) {
            const message = (error as Error).message;
            if (
                message.includes("not found") ||
                message.includes("before dispatching") ||
                message.startsWith("Order is")
            ) {
                return res.status(400).json({ message });
            }
            log.error("Error releasing concierge order", { error: message });
            return res.status(500).json({ message: "Internal server error" });
        }
    };
}
