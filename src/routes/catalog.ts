import { Router } from 'express';
import { CatalogController } from '../controllers/CatalogController';
import { serviceAuthMiddleware } from '../middleware/serviceAuth';
import { optionalAuthMiddleware } from '../middleware/auth';
import { asyncHandler } from '../middleware/errorHandler';
import { LocationPricingController } from '../controllers/LocationPricingController';
import { BannerController } from '../controllers/BannerController';

const router = Router();

router.use(serviceAuthMiddleware);
router.use(optionalAuthMiddleware);

router.get('/internal/book-now/location-availability', asyncHandler(CatalogController.listBookNowLocationAvailability));
router.post('/internal/book-now/location-availability/:type/:id', asyncHandler(CatalogController.updateBookNowLocationAvailability));
router.delete('/internal/book-now/location-availability/:type/:id', asyncHandler(CatalogController.removeBookNowLocation));
router.get('/internal/services', asyncHandler(CatalogController.listAdminServices));
router.post('/internal/services', asyncHandler(CatalogController.createAdminService));
router.patch('/internal/services/:id/status', asyncHandler(CatalogController.updateAdminServiceStatus));
router.patch('/internal/services/:id', asyncHandler(CatalogController.updateAdminService));
router.patch('/internal/services/:id/image', asyncHandler(CatalogController.updateAdminServiceImage));
router.patch('/internal/services/:id/offer', asyncHandler(CatalogController.updateAdminServiceOffer));
router.get('/internal/skus/content', asyncHandler(CatalogController.listSkuContent));
router.post('/internal/skus/content', asyncHandler(CatalogController.upsertSkuContent));
router.patch('/internal/skus/content/:id', asyncHandler(CatalogController.patchSkuContent));
router.delete('/internal/skus/content/:id', asyncHandler(CatalogController.deleteSkuContent));
router.get('/internal/home-promotions', asyncHandler(CatalogController.listCustomerHomePromotions));
router.post('/internal/home-promotions', asyncHandler(CatalogController.createCustomerHomePromotion));
router.patch('/internal/home-promotions/:id', asyncHandler(CatalogController.patchCustomerHomePromotion));
router.get('/home-promotions', asyncHandler(CatalogController.listPublicCustomerHomePromotions));
router.get('/home-categories', asyncHandler(CatalogController.getBookNowHomeCategories));
router.get('/internal/skus/operational', asyncHandler(CatalogController.listOperationalSkus));
router.patch(
  '/internal/skus/operational/:id/offer',
  asyncHandler(CatalogController.patchOperationalSkuOffer),
);
router.get('/internal/categories/content', asyncHandler(CatalogController.listCategoryContent));
router.post('/internal/categories/content', asyncHandler(CatalogController.upsertCategoryContent));
router.patch(
  '/internal/categories/content/:id',
  asyncHandler(CatalogController.patchCategoryContent),
);
router.get('/internal/hub-sections', asyncHandler(CatalogController.listHubSectionsAdmin));
router.post('/internal/hub-sections', asyncHandler(CatalogController.upsertHubSection));
router.patch('/internal/hub-sections/:id', asyncHandler(CatalogController.patchHubSection));
router.get(
  '/internal/help-support/:variant',
  asyncHandler(CatalogController.listHelpSupportCategoriesAdmin),
);
router.put(
  '/internal/help-support/:variant/:categoryKey',
  asyncHandler(CatalogController.upsertHelpSupportCategory),
);
router.patch('/internal/help-support/:id', asyncHandler(CatalogController.patchHelpSupportCategory));

// Isolated operational Location Master and Hourly Pricing APIs.
router.post('/internal/location-pricing/ensure-canonical-location', asyncHandler(LocationPricingController.ensureCanonicalLocation));
router.get('/internal/location-pricing/locations', asyncHandler(LocationPricingController.listLocations));
router.post('/internal/location-pricing/locations/:type', asyncHandler(LocationPricingController.createLocation));
router.patch('/internal/location-pricing/locations/:type/:id', asyncHandler(LocationPricingController.updateLocation));
router.post('/internal/location-pricing/locations/:type/:id/activate', asyncHandler(LocationPricingController.activateLocation));
router.post('/internal/location-pricing/locations/:type/:id/deactivate', asyncHandler(LocationPricingController.deactivateLocation));
router.get('/internal/location-pricing/hourly-skus', asyncHandler(LocationPricingController.listHourlySkus));
router.get('/internal/location-pricing/categories', asyncHandler(LocationPricingController.listPricingCategories));
router.patch('/internal/location-pricing/categories/:id/min-order-value', asyncHandler(LocationPricingController.updateCategoryMinOrderValue));
router.get('/internal/location-pricing/skus', asyncHandler(LocationPricingController.listPricingSkus));
router.get('/internal/location-pricing/hourly-prices', asyncHandler(LocationPricingController.listHourlyPrices));
router.post('/internal/location-pricing/hourly-prices', asyncHandler(LocationPricingController.createHourlyPrice));
router.patch('/internal/location-pricing/hourly-prices/:id', asyncHandler(LocationPricingController.updateHourlyPrice));
router.patch('/internal/location-pricing/skus/:id/global-price', asyncHandler(LocationPricingController.updateSkuGlobalPrice));
router.post('/internal/location-pricing/hourly-prices/resolve', asyncHandler(LocationPricingController.resolveHourlyPrice));
router.post('/internal/location-pricing/resolve-address', asyncHandler(LocationPricingController.resolveAddress));
router.get('/internal/location-pricing/hourly-availability', asyncHandler(LocationPricingController.listHourlyHelperAvailabilities));
router.post('/internal/location-pricing/hourly-availability/:type/:id/toggle', asyncHandler(LocationPricingController.toggleHourlyHelperAvailability));
router.patch('/internal/location-pricing/hourly-availability/:type/:id/slot-settings', asyncHandler(LocationPricingController.setHourlyHelperSlotSettings));
router.get('/internal/location-pricing/post-compare-availability/areas', asyncHandler(LocationPricingController.listPostCompareAreaAvailabilities));
router.post('/internal/location-pricing/post-compare-availability/areas/:areaId/toggle', asyncHandler(LocationPricingController.togglePostCompareAreaAvailability));

router.get('/categories', asyncHandler(CatalogController.listCategories));
router.get('/book-now/availability', asyncHandler(CatalogController.getBookNowAvailability));
router.get('/book-now/hub', asyncHandler(CatalogController.getBookNowHubCatalog));
router.post('/book-now/location-quote', asyncHandler(CatalogController.getBookNowLocationQuote));
router.get('/categories/hourly-helper/diagnostic', asyncHandler(CatalogController.getHourlyHelperSkusByCategoryId));
router.get('/categories/:slug/packages', asyncHandler(CatalogController.getBookNowCategoryPackages));
router.get('/categories/:slug/content', asyncHandler(CatalogController.getCategoryContent));
router.get('/categories/:slug', asyncHandler(CatalogController.getCategory));
router.get('/skus/content/resolve', asyncHandler(CatalogController.resolveSkuContent));
router.get('/skus/:skuSlug', asyncHandler(CatalogController.getSku));
router.get('/skus/:skuSlug/content', asyncHandler(CatalogController.getSkuContent));
router.get('/help-support/:variant', asyncHandler(CatalogController.listHelpSupportCategories));
router.get(
  '/help-support/:variant/:categoryKey',
  asyncHandler(CatalogController.getHelpSupportCategory),
);
router.get('/areas', asyncHandler(CatalogController.listAreas));

// Banner APIs
router.get('/banners', asyncHandler(BannerController.listBanners));
router.get('/internal/banners', asyncHandler(BannerController.listAdminBanners));
router.get('/internal/banners/:id', asyncHandler(BannerController.getBannerById));
router.post('/internal/banners', asyncHandler(BannerController.createBanner));
router.patch('/internal/banners/:id', asyncHandler(BannerController.updateBanner));
router.delete('/internal/banners/:id', asyncHandler(BannerController.deleteBanner));
router.post('/internal/banners/reorder', asyncHandler(BannerController.reorderBanners));

export default router;
