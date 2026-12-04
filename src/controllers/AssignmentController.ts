import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { AssignmentService } from '../services/AssignmentService';
import { AuthenticatedRequest } from '../types';
import { BadRequestError } from '../errors/AppError';

export class AssignmentController {
  static async getQcOrderForAdmin(req: Request, res: Response): Promise<void> {
    const order = await AssignmentService.getQcOrderForAdmin(req.params.orderId);
    res.json({ success: true, data: order });
  }

  static async getQcPartnerEligibility(req: Request, res: Response): Promise<void> {
    const result = await AssignmentService.getQcPartnerEligibility({
      orderId: req.params.orderId,
      partnerUid: String(req.query.partnerUid || req.params.partnerUid || ''),
      partnerProfileId: req.params.partnerProfileId,
      allowAssignedOrder: String(req.query.allowAssignedOrder || '').toLowerCase() === 'true',
    });
    res.json({ success: true, data: result });
  }

  static async getQcPartnerEligibilityBatch(req: Request, res: Response): Promise<void> {
    const rawPartners = req.body?.partners;
    if (!Array.isArray(rawPartners) || rawPartners.some((partner) => !partner || typeof partner !== 'object')) {
      throw new BadRequestError('partners must be an array of partner identities');
    }

    const result = await AssignmentService.getQcPartnerEligibilityBatch({
      orderId: req.params.orderId,
      partners: rawPartners.map((partner) => ({
        partnerUid: String(partner.partnerUid || ''),
        partnerProfileId: String(partner.partnerProfileId || ''),
      })),
      allowAssignedOrder: req.body?.allowAssignedOrder === true,
    });
    res.json({ success: true, data: result });
  }

  static async getTaskAssignmentHistory(req: Request, res: Response): Promise<void> {
    const data = await AssignmentService.getTaskAssignmentHistory(req.params.taskId);
    res.json({ success: true, data });
  }

  static async listPending(req: AuthenticatedRequest, res: Response): Promise<void> {
    const limit = Number(req.query.limit) || 50;
    const page = Number(req.query.page) || 1;
    const data = await AssignmentService.listPendingAssignments(limit, page);
    res.json({ success: true, data });
  }

  static async assignHelper(req: AuthenticatedRequest, res: Response): Promise<void> {
    const user = req.user;
    if (!user?.uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }

    const { orderId, helperUid, helperProfileId, helperName, bookingItemId } = req.body;
    if (!orderId || !helperUid || !helperProfileId) {
      throw new BadRequestError('orderId, helperUid, helperProfileId are required');
    }
    if (!mongoose.Types.ObjectId.isValid(helperProfileId)) {
      throw new BadRequestError('Invalid helperProfileId');
    }

    const data = await AssignmentService.assignHelper({
      orderId,
      helperUid,
      helperProfileId: new mongoose.Types.ObjectId(helperProfileId),
      helperName,
      assignedByUid: user.uid,
      bookingItemId,
    });

    res.json({ success: true, data });
  }

  static async getOrderIdForTaskAdmin(req: AuthenticatedRequest, res: Response): Promise<void> {
    const info = await AssignmentService.findOrderIdForTaskAdmin(req.params.taskId);
    if (!info) {
      res.status(404).json({ success: false, error: 'Booking not found for this task' });
      return;
    }
    res.json({ success: true, data: info });
  }

  static async unassignHelper(req: AuthenticatedRequest, res: Response): Promise<void> {
    const user = req.user;
    if (!user?.uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }

    const { taskId, escrowId } = req.body;
    if (!taskId) {
      throw new BadRequestError('taskId is required');
    }

    const data = await AssignmentService.unassignHelper({
      taskId,
      escrowId,
      unassignedByUid: user.uid,
    });

    res.json({ success: true, data });
  }

  static async assignHelperDirect(req: AuthenticatedRequest, res: Response): Promise<void> {
    const user = req.user;
    if (!user?.uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }

    const { taskId, helperUid, helperProfileId, helperName } = req.body;
    if (!taskId || !helperUid || !helperProfileId) {
      throw new BadRequestError('taskId, helperUid, and helperProfileId are required');
    }
    if (!mongoose.Types.ObjectId.isValid(helperProfileId)) {
      throw new BadRequestError('Invalid helperProfileId');
    }

    const data = await AssignmentService.assignHelperDirect({
      taskId,
      helperUid,
      helperProfileId,
      helperName,
      assignedByUid: user.uid,
    });

    res.json({ success: true, data });
  }

  /**
   * POST /api/v1/admin/assignments/assign-partner-direct
   * Admin assigns a user as a PARTNER to a Book Now task.
   * Sets task.partnerId + task.partnerUid (so it shows in partner home screen)
   * WITHOUT creating a TaskApplication (so it does NOT appear in helper/tasker home).
   */
  static async assignPartnerDirect(req: AuthenticatedRequest, res: Response): Promise<void> {
    const user = req.user;
    if (!user?.uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }

    const { taskId, partnerUid, partnerProfileId, partnerName, partnerPhone } = req.body;
    if (!taskId || !partnerUid || !partnerProfileId) {
      throw new BadRequestError('taskId, partnerUid, and partnerProfileId are required');
    }
    if (!mongoose.Types.ObjectId.isValid(partnerProfileId)) {
      throw new BadRequestError('Invalid partnerProfileId');
    }

    const data = await AssignmentService.assignPartnerDirect({
      taskId,
      partnerUid,
      partnerProfileId,
      partnerName,
      partnerPhone,
      assignedByUid: user.uid,
    });

    res.json({ success: true, data });
  }

  static async reassignQcPartnerDirect(req: AuthenticatedRequest, res: Response): Promise<void> {
    const user = req.user;
    if (!user?.uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }

    const { taskId, partnerUid, partnerProfileId, partnerName, partnerPhone } = req.body;
    if (!taskId || !partnerUid || !partnerProfileId) {
      throw new BadRequestError('taskId, partnerUid, and partnerProfileId are required');
    }
    if (!mongoose.Types.ObjectId.isValid(partnerProfileId)) {
      throw new BadRequestError('Invalid partnerProfileId');
    }

    const data = await AssignmentService.reassignQcPartnerDirect({
      taskId,
      partnerUid,
      partnerProfileId,
      partnerName,
      partnerPhone,
      assignedByUid: user.uid,
    });

    res.json({ success: true, data });
  }

  static async assignQcPartnerDirect(req: AuthenticatedRequest, res: Response): Promise<void> {
    const user = req.user;
    if (!user?.uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }

    const { taskId, partnerUid, partnerProfileId, partnerName, partnerPhone } = req.body;
    if (!taskId || !partnerUid || !partnerProfileId) {
      throw new BadRequestError('taskId, partnerUid, and partnerProfileId are required');
    }
    if (!mongoose.Types.ObjectId.isValid(partnerProfileId)) {
      throw new BadRequestError('Invalid partnerProfileId');
    }

    const data = await AssignmentService.assignQcPartnerDirect({
      taskId,
      partnerUid,
      partnerProfileId,
      partnerName,
      partnerPhone,
      assignedByUid: user.uid,
    });

    res.json({ success: true, data });
  }

  static async unassignQcPartner(req: AuthenticatedRequest, res: Response): Promise<void> {
    const user = req.user;
    if (!user?.uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }

    const { taskId, reason } = req.body;
    if (!taskId) {
      throw new BadRequestError('taskId is required');
    }

    const data = await AssignmentService.unassignQcPartner({
      orderId: taskId,
      reason,
      unassignedByUid: user.uid,
    });

    res.json({ success: true, data });
  }
}
