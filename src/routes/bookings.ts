import { Router } from 'express';
import { BookingController } from '../controllers/BookingController';
import { serviceAuthMiddleware } from '../middleware/serviceAuth';
import { authMiddleware } from '../middleware/auth';
import { asyncHandler } from '../middleware/errorHandler';

const router = Router();

router.use(serviceAuthMiddleware);

router.get(
  '/internal/refund-follow-ups',
  asyncHandler(BookingController.getInternalPendingRefundFollowUps),
);
router.patch(
  '/internal/refund-follow-ups/:id/status',
  asyncHandler(BookingController.updateInternalRefundFollowUpStatus),
);
router.get(
  '/internal/operations/slot-availability',
  asyncHandler(BookingController.getOperationsSlotAvailability),
);
router.post(
  '/internal/operations',
  asyncHandler(BookingController.createOperationsBooking),
);
router.post(
  '/internal/operations/:orderId/payment',
  asyncHandler(BookingController.linkOperationsBookingPayment),
);
router.post(
  '/internal/operations/:orderId/payment/check',
  asyncHandler(BookingController.getOperationsBookingPaymentLinks),
);

router.post('/', authMiddleware, asyncHandler(BookingController.createBooking));
router.get('/mine', authMiddleware, asyncHandler(BookingController.listMyOrders));
router.get(
  '/maintenance-packages/mine',
  authMiddleware,
  asyncHandler(BookingController.listMyMaintenancePackages),
);
router.post(
  '/maintenance-packages/:orderId/visits/:itemId/schedule',
  authMiddleware,
  asyncHandler(BookingController.scheduleMaintenancePackageVisit),
);
router.post(
  '/maintenance-packages/:orderId/visits/:itemId/reschedule',
  authMiddleware,
  asyncHandler(BookingController.rescheduleMaintenancePackageVisit),
);
router.post(
  '/maintenance-packages/:orderId/groups/:packageGroupId/cancel',
  authMiddleware,
  asyncHandler(BookingController.cancelMaintenancePackage),
);
router.get(
  '/refund-follow-ups/mine',
  authMiddleware,
  asyncHandler(BookingController.listMyPendingRefundFollowUps),
);
router.get(
  '/slot-availability',
  authMiddleware,
  asyncHandler(BookingController.getSlotAvailability),
);
router.get(
  '/hourly-helper-availability',
  authMiddleware,
  asyncHandler(BookingController.getHourlyHelperAvailability),
);
router.get(
  '/by-task/:taskId',
  authMiddleware,
  asyncHandler(BookingController.getOrderIdForTask),
);
router.get(
  '/:orderId/reschedule/eligibility',
  authMiddleware,
  asyncHandler(BookingController.getRescheduleEligibility),
);
router.get(
  '/:orderId/reschedule/slots',
  authMiddleware,
  asyncHandler(BookingController.getRescheduleSlots),
);
router.post(
  '/:orderId/reschedule',
  authMiddleware,
  asyncHandler(BookingController.rescheduleOrder),
);
router.get('/:orderId', authMiddleware, asyncHandler(BookingController.getOrder));
router.post(
  '/:orderId/abandon',
  authMiddleware,
  asyncHandler(BookingController.abandonUnpaidBooking),
);
router.post(
  '/:orderId/confirm-payment',
  authMiddleware,
  asyncHandler(BookingController.confirmPayment),
);
router.post(
  '/:orderId/cancel-item/quote',
  authMiddleware,
  asyncHandler(BookingController.quoteOrderItemCancellation),
);
router.post(
  '/:orderId/cancel-item',
  authMiddleware,
  asyncHandler(BookingController.cancelOrderItem),
);
router.post('/:orderId/cancel', authMiddleware, asyncHandler(BookingController.cancelOrder));

export default router;
