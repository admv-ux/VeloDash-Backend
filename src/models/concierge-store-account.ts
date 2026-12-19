import {
    Entity,
    PrimaryGeneratedColumn,
    Column,
    CreateDateColumn,
    UpdateDateColumn,
    Index,
} from "typeorm";

/**
 * One of the accounts we buy a chain's orders through.
 *
 * A chain that sees forty pickup orders a week on one login treats that login
 * as a reseller and closes it, which takes the whole chain offline for us at
 * once. So each chain has several, and the desk is told which to use next.
 *
 * **No password is stored here.** This records which account exists, how
 * heavily it has been used and whether it still works. The credentials live
 * wherever the team keeps them, and a column holding them would be a
 * plain-text password store with an admin UI on top of it.
 */
@Entity("concierge_store_accounts")
@Index(["chainSlug", "isActive"])
export class ConciergeStoreAccount {
    @PrimaryGeneratedColumn("uuid")
    id: string;

    /** Which chain this account is for, as `chainSlug()` spells it. */
    @Column({ type: "varchar", length: 60 })
    @Index()
    chainSlug: string;

    /** What the team calls it. The login name, never the password. */
    @Column({ type: "varchar", length: 160 })
    label: string;

    /** Free text: which phone it is on, who set it up, which card is attached. */
    @Column({ type: "text", nullable: true })
    note: string | null;

    /** Orders put through it, so rotation can pick the least used. */
    @Column({ type: "int", default: 0 })
    useCount: number;

    @Column({ type: "timestamp", nullable: true })
    lastUsedAt: Date | null;

    /**
     * Cleared by hand when a chain locks an account out. An inactive one is
     * never handed out, and is kept rather than deleted so the next person
     * can see it was tried and what happened.
     */
    @Column({ type: "boolean", default: true })
    isActive: boolean;

    @Column({ type: "text", nullable: true })
    disabledReason: string | null;

    @CreateDateColumn()
    createdAt: Date;

    @UpdateDateColumn()
    updatedAt: Date;
}
