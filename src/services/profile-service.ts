import { AppDataSource, } from "../db/data-source";
import { QueryRunner } from "typeorm";
import { BuyerProfile } from "../models/buyer-profile";
import { DriverProfile, DriverVerificationStatus } from "../models/driver-profile";
import { MerchantProfile, MerchantVerificationStatus } from "../models/merchant-profile";
import { Identification, IdentificationStatus } from "../models/identification";
import { supabase, supabaseAdmin } from "../utils/supabase-client";
import { Role, RoleType } from "../models/role";
import { User, UserStatus } from "../models/user";
import { UserRole, RoleStatus } from "../models/user-role";
import { BuyerSetupPayload, DriverSetupPayload, MerchantSetupPayload } from "../types/profile";
import { createServiceLogger } from "../utils/logger";
import { UserProfile } from "../models/user-profile";
import { rewriteToPublicAssetUrl } from "./upload-service";
import { NotificationService } from "./notification-service";
import { NotificationType } from "../models/notification";
import { merchantAccessService } from "./merchant-access-service";

const log = createServiceLogger("ProfileService");

export class ProfileService {
    private userRepository = AppDataSource.getRepository(User);
    private roleRepository = AppDataSource.getRepository(Role);
    private userProfileRepository = AppDataSource.getRepository(UserProfile);
    private notificationService = new NotificationService();

    private async syncToSupabase(userId: string, data: Record<string, unknown>) {
        try {
            const { error } = await supabaseAdmin
                .from('profiles')
                .upsert({
                    id: userId,
                    ...data,
                    updated_at: new Date()
                });
            if (error) throw error;
        } catch (error) {
            log.error("Supabase sync failed", { userId, error: (error as Error).message });
            throw error;
        }
    }

    async setupBuyerProfile(userId: string, data: BuyerSetupPayload) {
        const queryRunner = AppDataSource.createQueryRunner();
        await queryRunner.connect();
        await queryRunner.startTransaction();

        try {
            // 1. Update User level info (email, country)
            const user = await queryRunner.manager.findOne(User, { where: { id: userId } });
            if (user) {
                user.email = data.email || user.email;
                user.country = data.country_code || user.country;
                await queryRunner.manager.save(User, user);
            }

            // 2. Handle Identification if Ghana Card is provided
            let idRecord: Identification | null = null;
            if (data.ghana_card_number) {
                idRecord = await queryRunner.manager.findOne(Identification, { where: { idNumber: data.ghana_card_number } });
                if (!idRecord) {
                    idRecord = queryRunner.manager.create(Identification, {
                        type: 'Ghana Card',
                        idNumber: data.ghana_card_number,
                        issuingCountry: data.country_code || 'GH',
                        frontUrl: 'onboarding-manual', // Manual entry
                        status: IdentificationStatus.PENDING
                    });
                }
                idRecord = await queryRunner.manager.save(Identification, idRecord);
            }

            // 3. Create or Update Profile
            let profile = await queryRunner.manager.findOne(BuyerProfile, { where: { userId } });
            const profileData = {
                userId,
                fullName: data.full_name,
                region: data.location,
                identificationId: idRecord?.id || null
            };

            if (profile) {
                queryRunner.manager.merge(BuyerProfile, profile, profileData);
            } else {
                profile = queryRunner.manager.create(BuyerProfile, profileData);
            }
            const savedProfile = await queryRunner.manager.save(BuyerProfile, profile);

            await this.ensureRole(queryRunner, userId, RoleType.BUYER);

            await queryRunner.commitTransaction();

            // Notify user - best-effort; never fail a committed setup on notification.
            try {
                await this.notificationService.notify(
                    userId,
                    NotificationType.WELCOME,
                    "Welcome to VeloHub! 🎉",
                    "Your profile has been set up. Start ordering from local stores and restaurants!",
                    { role: RoleType.BUYER }
                );
            } catch (notifyErr) {
                log.warn("Buyer setup notification failed (non-fatal)", { userId, error: (notifyErr as Error).message });
            }

            log.info("Buyer profile setup completed", { userId });
            return savedProfile;
        } catch (error) {
            await queryRunner.rollbackTransaction();
            log.error("Buyer profile setup failed", { userId, error: (error as Error).message });
            throw error;
        } finally {
            await queryRunner.release();
        }
    }

    async setupDriverProfile(userId: string, data: DriverSetupPayload) {
        const queryRunner = AppDataSource.createQueryRunner();
        await queryRunner.connect();
        await queryRunner.startTransaction();

        // Truncate to each column's length so a long value (e.g. a full address in
        // `region` varchar(100), or a country name in `issuingCountry` varchar(3))
        // can never overflow and 500 the setup.
        const cut = (v: string | null | undefined, n: number): string =>
            v == null ? "" : String(v).trim().slice(0, n);

        try {
            // 1. Update User level info (email, country)
            const user = await queryRunner.manager.findOne(User, { where: { id: userId } });
            if (user) {
                user.email = data.email || user.email;
                user.country = cut(data.country_code, 2) || user.country;
                await queryRunner.manager.save(User, user);
            }

            // 2. Handle Identification (Ghana Card)
            let idRecord: Identification | null = null;
            if (data.ghana_card_number) {
                 idRecord = await queryRunner.manager.findOne(Identification, { where: { idNumber: cut(data.ghana_card_number, 100) } });
                 if (!idRecord) {
                    idRecord = queryRunner.manager.create(Identification, {
                        type: 'Ghana Card',
                        idNumber: cut(data.ghana_card_number, 100),
                        issuingCountry: cut(data.country_code, 3) || 'GH',
                        frontUrl: data.ghana_card_front_url || 'pending',
                        backUrl: data.ghana_card_back_url || null,
                        status: IdentificationStatus.PENDING
                    });
                }
                idRecord = await queryRunner.manager.save(Identification, idRecord);
            }

            // 3. Create or Update Driver Profile.
            let profile = await queryRunner.manager.findOne(DriverProfile, { where: { userId } });
            const profileData = {
                userId,
                fullName: cut(data.full_name, 255),
                licenseNumber: cut(data.license_number, 100),
                vehicleType: cut(data.vehicle_type, 50),
                plateNumber: cut(data.vehicle_number, 50),
                vehicleModel: cut(data.vehicle_model, 100) || null,
                vehicleColor: cut(data.vehicle_color, 50) || null,
                region: cut(data.location, 100),
                latitude: data.latitude ?? null,
                longitude: data.longitude ?? null,
                identificationId: idRecord?.id || null,
                status: DriverVerificationStatus.PENDING
            };

            if (profile) {
                queryRunner.manager.merge(DriverProfile, profile, profileData);
            } else {
                profile = queryRunner.manager.create(DriverProfile, profileData);
            }
            const savedProfile = await queryRunner.manager.save(DriverProfile, profile);

            await this.ensureRole(queryRunner, userId, RoleType.DRIVER);

            await queryRunner.commitTransaction();

            // Notify user - driver profile submitted for review. Best-effort: a
            // notification failure must never fail an already-committed setup.
            try {
                await this.notificationService.notify(
                    userId,
                    NotificationType.PROFILE_CREATED,
                    "Driver Application Submitted! 🚗",
                    "Your driver profile is under review. We'll notify you once it's approved.",
                    { role: RoleType.DRIVER }
                );
            } catch (notifyErr) {
                log.warn("Driver setup notification failed (non-fatal)", { userId, error: (notifyErr as Error).message });
            }

            log.info("Driver profile setup completed", { userId });
            return savedProfile;
        } catch (error) {
            await queryRunner.rollbackTransaction();
            log.error("Driver profile setup failed", { userId, error: (error as Error).message });
            throw error;
        } finally {
            await queryRunner.release();
        }
    }

    async setupMerchantProfile(userId: string, data: MerchantSetupPayload) {
        // The merchant side of the app is closed outside the markets where
        // merchants stock the shelf themselves. Refused here as well as hidden
        // in the app, because a hidden screen is not a closed door.
        const country = data.country_code || (
            await AppDataSource.getRepository(User).findOne({ where: { id: userId } })
        )?.country;
        if (!(await merchantAccessService.canSellFrom(country))) {
            throw new Error(
                "Selling is not open in your country yet. Apply to sell and we will come back to you.",
            );
        }

        const queryRunner = AppDataSource.createQueryRunner();
        await queryRunner.connect();
        await queryRunner.startTransaction();

        try {
            // 1. Update User level info (country)
            const user = await queryRunner.manager.findOne(User, { where: { id: userId } });
            if (user) {
                user.country = data.country_code || user.country;
                await queryRunner.manager.save(User, user);
            }

            // 2. Handle Identification (Ghana Card)
            let idRecord: Identification | null = null;
            if (data.ghana_card_number) {
                 idRecord = await queryRunner.manager.findOne(Identification, { where: { idNumber: data.ghana_card_number } });
                 if (!idRecord) {
                    idRecord = queryRunner.manager.create(Identification, {
                        type: 'Ghana Card',
                        idNumber: data.ghana_card_number,
                        issuingCountry: data.country_code || 'GH',
                        frontUrl: data.ghana_card_front_url || 'pending',
                        backUrl: data.ghana_card_back_url || null,
                        status: IdentificationStatus.PENDING
                    });
                }
                idRecord = await queryRunner.manager.save(Identification, idRecord);
            }

            // 3. Create or Update Merchant Profile
            let profile = await queryRunner.manager.findOne(MerchantProfile, { where: { userId } });
            const profileData = {
                userId,
                businessName: data.business_name,
                category: data.business_type,
                businessEmail: data.business_email,
                businessPhone: data.phone,
                address: data.business_address,
                region: data.location,
                latitude: data.latitude || null,
                longitude: data.longitude || null,
                identificationId: idRecord?.id || null,
                status: MerchantVerificationStatus.PENDING
            };

            if (profile) {
                queryRunner.manager.merge(MerchantProfile, profile, profileData);
            } else {
                profile = queryRunner.manager.create(MerchantProfile, profileData);
            }
            const savedProfile = await queryRunner.manager.save(MerchantProfile, profile);

            await this.ensureRole(queryRunner, userId, RoleType.MERCHANT);

            await queryRunner.commitTransaction();

            // Notify user - best-effort; never fail a committed setup on notification.
            try {
                await this.notificationService.notify(
                    userId,
                    NotificationType.PROFILE_CREATED,
                    "Merchant Application Submitted! 🏪",
                    "Your merchant profile is under review. We'll notify you once it's approved and you can start listing products.",
                    { role: RoleType.MERCHANT }
                );
            } catch (notifyErr) {
                log.warn("Merchant setup notification failed (non-fatal)", { userId, error: (notifyErr as Error).message });
            }

            log.info("Merchant profile setup completed", { userId });
            return savedProfile;
        } catch (error) {
            await queryRunner.rollbackTransaction();
            log.error("Merchant profile setup failed", { userId, error: (error as Error).message });
            throw error;
        } finally {
            await queryRunner.release();
        }
    }

    private async ensureRole(queryRunner: QueryRunner, userId: string, roleName: RoleType) {
        let role = await queryRunner.manager.findOne(Role, { where: { name: roleName } });
        if (!role) {
            role = queryRunner.manager.create(Role, {
                name: roleName,
                description: `${roleName} role`
            });
            await queryRunner.manager.save(role);
        }

        const existingUserRole = await queryRunner.manager.findOne(UserRole, {
            where: { userId, roleId: role.id }
        });
        if (!existingUserRole) {
            const userRole = queryRunner.manager.create(UserRole, {
                userId,
                roleId: role.id,
                status: (roleName === RoleType.BUYER) ? RoleStatus.APPROVED : RoleStatus.PENDING
            });
            await queryRunner.manager.save(userRole);
        }
    }

    async getUserProfile(userId: string) {
        log.info("Fetching user profile", { userId });
        const user = await this.userRepository.findOne({
            where: { id: userId },
            relations: ["userRoles", "userRoles.role"],
        });

        if (!user) {
            log.warn("User not found in getUserProfile", { userId });
            throw new Error("User not found");
        }

        log.info("User found, fetching user profile entity", { userId });

        let userProfile = await this.userProfileRepository.findOne({ where: { userId } });
        if (!userProfile) {
            userProfile = this.userProfileRepository.create({ userId });
            userProfile = await this.userProfileRepository.save(userProfile);
        }

        let resolvedFullName = userProfile.fullName;
        if (!resolvedFullName) {
            const buyerProfile = await AppDataSource.getRepository(BuyerProfile).findOne({ where: { userId } });
            if (buyerProfile?.fullName) {
                resolvedFullName = buyerProfile.fullName;
            } else {
                const driverProfile = await AppDataSource.getRepository(DriverProfile).findOne({ where: { userId } });
                if (driverProfile?.fullName) {
                    resolvedFullName = driverProfile.fullName;
                } else {
                    const merchantProfile = await AppDataSource.getRepository(MerchantProfile).findOne({ where: { userId } });
                    if (merchantProfile?.businessName) {
                        resolvedFullName = merchantProfile.businessName;
                    }
                }
            }
        }

        const roleDetails = (user.userRoles || []).map((userRole) => ({
            name: userRole.role?.name,
            status: userRole.status,
            assignedAt: userRole.assignedAt,
        }));

        return {
            id: user.id,
            phoneNumber: user.phoneNumber,
            email: user.email,
            status: user.status,
            activeRole: user.activeRole,
            fullName: resolvedFullName,
            profileImageUrl: rewriteToPublicAssetUrl(userProfile.profileImageUrl),
            roles: roleDetails,
        };
    }

    async updateUserProfile(userId: string, payload: { fullName?: string; email?: string; profileImageUrl?: string | null }) {
        let userProfile = await this.userProfileRepository.findOne({ where: { userId } });
        if (!userProfile) {
            userProfile = this.userProfileRepository.create({ userId });
        }

        if (payload.fullName !== undefined) {
            userProfile.fullName = payload.fullName.trim() || null;
        }

        if (payload.profileImageUrl !== undefined) {
            userProfile.profileImageUrl = payload.profileImageUrl || null;
        }

        await this.userProfileRepository.save(userProfile);

        // Update email on the User entity if provided
        if (payload.email) {
            const user = await this.userRepository.findOne({ where: { id: userId } });
            if (user) {
                user.email = payload.email.trim();
                await this.userRepository.save(user);
            }
        }

        return this.getUserProfile(userId);
    }

    async deleteMyAccount(userId: string): Promise<void> {
        // Delete = release the unique identifiers (phone/email/appleSubjectId) and
        // soft-delete, so the account is unreachable by login. We also catch any
        // duplicate rows that share the same phone in a different format (e.g.
        // "233..." vs "+233...", matched by the last 9 digits), because otherwise a
        // surviving duplicate lets the "deleted" user sign right back in. Freeing the
        // number means a future OTP with it creates a fresh, empty account.
        await AppDataSource.transaction(async (manager) => {
            const user = await manager.findOne(User, { where: { id: userId } });
            if (!user) throw new Error('User not found');

            const affected: User[] = [user];
            const tail = (user.phoneNumber || '').replace(/[^0-9]/g, '').slice(-9);
            if (tail.length === 9) {
                const dups = await manager.createQueryBuilder(User, 'u')
                    .where(`regexp_replace(u."phoneNumber", '[^0-9]', '', 'g') LIKE :tail`, { tail: `%${tail}` })
                    .andWhere('u.id != :id', { id: user.id })
                    .getMany();
                affected.push(...dups);
            }

            const now = new Date();
            for (const u of affected) {
                u.email = null;
                u.phoneNumber = null;
                u.appleSubjectId = null;
                u.status = UserStatus.INACTIVE;
                u.deletedAt = now;
            }
            await manager.save(affected);

            for (const u of affected) {
                const profile = await manager.findOne(UserProfile, { where: { userId: u.id } });
                if (profile) {
                    profile.fullName = null;
                    profile.profileImageUrl = null;
                    await manager.save(profile);
                }
            }

            log.info('User self-deleted account', { userId, releasedRows: affected.length });
        });
    }
}
