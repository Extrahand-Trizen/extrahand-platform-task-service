import { Router } from 'express';
import { AssignmentController } from '../controllers/AssignmentController';
import { serviceAuthMiddleware } from '../middleware/serviceAuth';
import { authMiddleware } from '../middleware/auth';
import { asyncHandler } from '../middleware/errorHandler';

const router = Router();

router.use(serviceAuthMiddleware, authMiddleware);

router.get('/pending', asyncHandler(AssignmentController.listPending));
router.get('/qc-orders/:orderId', asyncHandler(AssignmentController.getQcOrderForAdmin));
router.post('/assign', asyncHandler(AssignmentController.assignHelper));
router.post('/assign-direct', asyncHandler(AssignmentController.assignHelperDirect));
router.post('/assign-partner-direct', asyncHandler(AssignmentController.assignPartnerDirect));
router.post('/assign-qc-partner-direct', asyncHandler(AssignmentController.assignQcPartnerDirect));
router.post('/reassign-qc-partner-direct', asyncHandler(AssignmentController.reassignQcPartnerDirect));
router.post('/unassign-qc-partner', asyncHandler(AssignmentController.unassignQcPartner));
router.get(
  '/qc-orders/:orderId/partner-eligibility/:partnerProfileId',
  asyncHandler(AssignmentController.getQcPartnerEligibility),
);
router.post(
  '/qc-orders/:orderId/partner-eligibility',
  asyncHandler(AssignmentController.getQcPartnerEligibilityBatch),
);
router.post('/unassign', asyncHandler(AssignmentController.unassignHelper));
router.get('/by-task/:taskId', asyncHandler(AssignmentController.getOrderIdForTaskAdmin));

export default router;
