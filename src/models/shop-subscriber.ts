import {
    Entity,
    PrimaryGeneratedColumn,
    Column,
    CreateDateColumn,
    Index,
} from "typeorm";

/**
 * Somebody who gave us their email on the storefront.
 *
 * Guest checkout means a shopper who does not finish leaves nothing behind, so
 * this is the only way the shop has of reaching anyone who has not already
 * bought. Nothing is stored that was not typed into the box: no tracking id,
 * no basket, no browsing history.
 */
@Entity("shop_subscribers")
export class ShopSubscriber {
    @PrimaryGeneratedColumn("uuid")
    id: string;

    @Column({ type: "varchar", length: 200, unique: true })
    @Index()
    email: string;

    /** Which box they typed it into, so a dead placement can be retired. */
    @Column({ type: "varchar", length: 40, default: "footer" })
    source: string;

    /** Whether the welcome email actually left. */
    @Column({ type: "boolean", default: false })
    welcomeSent: boolean;

    /**
     * Set the moment somebody asks to be left alone. The row is kept rather
     * than deleted precisely so a later signup form cannot quietly re-add
     * them.
     */
    @Column({ type: "timestamp", nullable: true })
    unsubscribedAt: Date | null;

    @CreateDateColumn()
    @Index()
    createdAt: Date;
}
