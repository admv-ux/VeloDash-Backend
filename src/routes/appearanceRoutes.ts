import { Router } from "express";
import { AppearanceController } from "../controllers/AppearanceController";

const router = Router();
const appearance = new AppearanceController();

/**
 * How the public surfaces dress themselves, and whether they are open.
 *
 * Deliberately unauthenticated, like the rest of the storefront catalogue:
 * the storefront asks for this before it has any idea who is looking, and a
 * phone that cannot read it must still be able to show the plain brand.
 */

/**
 * @openapi
 * /appearance:
 *   get:
 *     tags: [Appearance]
 *     summary: Active seasonal theme and maintenance state
 *     responses:
 *       200: { description: Palette, season, effects and maintenance flags }
 */
router.get("/", appearance.getPublicAppearance);

export default router;
