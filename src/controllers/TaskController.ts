import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { AuthenticatedRequest } from '../types';
import { TaskService } from '../services/TaskService';
import Task from '../models/Task';
import { ApplicationService } from '../services/ApplicationService';
import { BadRequestError, ConflictError, ForbiddenError } from '../errors/AppError';
import { ApiResponse } from '../utils/ApiResponse';
import { getRedisClient } from '../config/redis';
import { containsPhoneNumber, PHONE_NUMBER_ERROR } from '../utils/phoneDetection';
import { getMeaningfulTextError } from '../utils/textValidation';
import logger from '../config/logger';
import { TaskTrackingBundleService } from '../services/TaskTrackingBundleService';
import { ConsultationProjectService } from '../services/ConsultationProjectService';
import { ProjectExecutionService } from '../services/ProjectExecutionService';
import { attachProfileIdForLocalTestIfNeeded } from '../utils/resolveLocalTestProfile';
import { assertMongoObjectIdTaskId } from '../utils/isMongoObjectId';
import { resolvePartnerMatchConditions } from '../services/partnerVisibility';
import { BookNowAutoAssignService } from '../services/BookNowAutoAssignService';
import { AssignmentService } from '../services/AssignmentService';
import { ProfileUtils } from '../utils/ProfileUtils';

/**
 * Internal/system service callers that legitimately list the Book Now pool
 * without going through the partner feed (main admin dashboard).
 */
const INTERNAL_SERVICE_UIDS = ['main-admin-service'];

async function requireHelperIdentity(req: AuthenticatedRequest): Promise<{
  uid: string;
  profileId: mongoose.Types.ObjectId;
  isAadhaarVerified: boolean;
}> {
  const { uid, profileId } = req.user || {};
  if (!uid || !profileId) {
    throw new BadRequestError('Profile not found. Please complete onboarding.');
  }

  const profile = await ProfileUtils.getByProfileId(
    profileId,
    'roles role primaryRole partnerProfile isAadhaarVerified',
  );
  const roles = [
    ...(Array.isArray(profile?.roles) ? profile.roles : []),
    profile?.role,
    profile?.primaryRole,
  ]
    .map((role) => String(role || '').trim().toLowerCase())
    .filter(Boolean);
  const hasHelperRole = roles.some((role) =>
    ['helper', 'tasker', 'performer', 'partner', 'both'].includes(role),
  );
  if (!hasHelperRole && !profile?.partnerProfile) {
    throw new ForbiddenError('Only helpers can accept or reject available work');
  }

  return {
    uid,
    profileId,
    isAadhaarVerified: profile?.isAadhaarVerified === true,
  };
}

/**
 * Book Now pool visibility guard for GET /tasks?bookingSource=book_now.
 *
 * End users (partners) may only ever receive Book Now jobs that match BOTH
 * their registered service categories and their selected work areas. When the
 * caller cannot be resolved to a partner, the pool is fully blocked. Internal
 * service callers (admin) stay unrestricted.
 */
async function resolveBookNowVisibilityGuard(
  req: AuthenticatedRequest,
  bookingSource: string | undefined,
): Promise<{
  partnerVisibilityFilter?: Record<string, any>;
  partnerVisibilityBlocked?: boolean;
}> {
  if (bookingSource !== 'book_now' || !req.user?.uid) return {};
  if (INTERNAL_SERVICE_UIDS.includes(req.user.uid)) return {};

  const partnerMatch = await resolvePartnerMatchConditions(req);
  if (partnerMatch) {
    return { partnerVisibilityFilter: { $and: [partnerMatch.category, partnerMatch.workArea] } };
  }
  return { partnerVisibilityBlocked: true };
}

export class TaskController {
  static async getOperationsBookingDispatchPreview(
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<void> {
    const serviceName =
      req.headers['x-service-name'] || (req as any).serviceName;
    if (serviceName !== 'main-admin-service') {
      res.status(403).json({ success: false, error: 'Only the admin service can view this dispatch preview' });
      return;
    }

    const preview = await BookNowAutoAssignService.getOperationsBookingDispatchPreview(
      req.params.id,
    );
    ApiResponse.success(res, preview);
  }

  static async startOperationsBookingDispatch(
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<void> {
    const serviceName =
      req.headers['x-service-name'] || (req as any).serviceName;
    if (serviceName !== 'main-admin-service') {
      res.status(403).json({ success: false, error: 'Only the admin service can start this dispatch' });
      return;
    }

    const preferredPartnerUids = req.body?.preferredPartnerUids;
    const otherEligiblePartnerUids = req.body?.otherEligiblePartnerUids;
    if (
      !Array.isArray(preferredPartnerUids) ||
      !preferredPartnerUids.every((uid: unknown) => typeof uid === 'string') ||
      !Array.isArray(otherEligiblePartnerUids) ||
      !otherEligiblePartnerUids.every((uid: unknown) => typeof uid === 'string')
    ) {
      throw new BadRequestError('Preferred and other eligible partner selections are required');
    }

    const result = await BookNowAutoAssignService.startOperationsBookingDispatch(
      req.params.id,
      { preferredPartnerUids, otherEligiblePartnerUids },
    );
    ApiResponse.success(res, result, 'Operations dispatch started');
  }

  static async updateOperationsBookingDispatchSelection(
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<void> {
    const serviceName =
      req.headers['x-service-name'] || (req as any).serviceName;
    if (serviceName !== 'main-admin-service') {
      res.status(403).json({ success: false, error: 'Only the admin service can update dispatch recipients' });
      return;
    }

    const preferredPartnerUids = req.body?.preferredPartnerUids;
    const otherEligiblePartnerUids = req.body?.otherEligiblePartnerUids;
    if (
      !Array.isArray(preferredPartnerUids) ||
      !preferredPartnerUids.every((uid: unknown) => typeof uid === 'string') ||
      !Array.isArray(otherEligiblePartnerUids) ||
      !otherEligiblePartnerUids.every((uid: unknown) => typeof uid === 'string')
    ) {
      throw new BadRequestError('Preferred and other eligible partner selections are required');
    }

    const result = await BookNowAutoAssignService.updateOperationsBookingDispatchSelection(
      req.params.id,
      { preferredPartnerUids, otherEligiblePartnerUids },
    );
    ApiResponse.success(res, result, 'Dispatch recipients updated');
  }

  static async notifyBookNowStageImmediately(
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<void> {
    const serviceName =
      req.headers['x-service-name'] || (req as any).serviceName;
    if (serviceName !== 'main-admin-service') {
      res.status(403).json({ success: false, error: 'Only the admin service can notify this dispatch stage' });
      return;
    }

    const stage = req.body?.stage;
    if (stage !== 'area_rule' && stage !== 'all') {
      throw new BadRequestError('Stage must be area_rule or all');
    }

    const result = await BookNowAutoAssignService.notifyOfferStageImmediately(
      req.params.id,
      stage,
    );
    ApiResponse.success(res, result, 'Partner notifications sent');
  }

  /**
   * GET /api/v1/tasks/count/open
   * Fast open-task count by requesterId
   */
  static async getOpenTaskCount(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { requesterId } = req.query;

    if (!requesterId || typeof requesterId !== 'string') {
      throw new BadRequestError('requesterId is required');
    }

    const openTasksCount = await TaskService.getOpenTaskCountByRequesterId(requesterId);

    res.json({
      success: true,
      openTasksCount,
    });
  }

  /**
   * GET /api/v1/tasks
   * Get all tasks with optional filtering
   */
  static async getTasks(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { status, excludeOverdue, category, city, limit, page, minBudget, maxBudget, search, suburb, remotely, sortBy, sortOrder, excludeRequesterId, assigneeId, posterUid, requesterId, bookingSource, scheduledDateFrom, scheduledDateTo } = req.query;

    // Allow comma-separated statuses (frontend may send multiple, e.g. "open,assigned")
    const statusParam = status ? (status as string) : undefined;
    const statuses = statusParam && statusParam.includes(',') ? statusParam.split(',').map(s => s.trim()).filter(Boolean) : statusParam;

    // Allow comma-separated categories (frontend may send multiple)
    const categoriesParam = category ? (category as string) : undefined;
    const categories = categoriesParam && categoriesParam.includes(',') ? categoriesParam.split(',').map(s => s.trim()).filter(Boolean) : categoriesParam;

    // Parse remotely (could be 'true'/'false' string)
    let remotelyBool: boolean | null = null;
    if (typeof remotely !== 'undefined') {
      remotelyBool = remotely === 'true' ? true : remotely === 'false' ? false : null;
    }

    const isInternalService =
      (req as any).serviceName === 'main-admin-service' ||
      req.headers['x-service-name'] === 'main-admin-service' ||
      (req.user?.uid ? INTERNAL_SERVICE_UIDS.includes(req.user.uid) : false);

    const result = await TaskService.getTasks({
      status: statuses as any,
      excludeOverdue: excludeOverdue as string | undefined,
      category: categories as any,
      city: city as string,
      minBudget: minBudget ? parseFloat(minBudget as string) : undefined,
      maxBudget: maxBudget ? parseFloat(maxBudget as string) : undefined,
      search: search ? (search as string) : undefined,
      suburb: suburb ? (suburb as string) : undefined,
      remotely: remotelyBool,
      sortBy: sortBy ? (sortBy as string) : undefined,
      sortOrder: sortOrder ? ((sortOrder as string) as 'asc' | 'desc') : undefined,
      excludeRequesterId: excludeRequesterId ? (excludeRequesterId as string) : undefined,
      assigneeId: assigneeId ? (assigneeId as string) : undefined,
      posterUid: posterUid ? (posterUid as string) : undefined,
      requesterId: requesterId ? (requesterId as string) : undefined,
      bookingSource: bookingSource ? (bookingSource as string) : undefined,
      scheduledDateFrom: scheduledDateFrom ? (scheduledDateFrom as string) : undefined,
      scheduledDateTo: scheduledDateTo ? (scheduledDateTo as string) : undefined,
      rejectedByHelperUid: req.user?.uid,
      isInternalService,
      ...(await resolveBookNowVisibilityGuard(req, bookingSource ? (bookingSource as string) : undefined)),
      limit: limit ? parseInt(limit as string) : undefined,
      page: page ? parseInt(page as string) : undefined,
    });

    ApiResponse.paginated(res, result.tasks, 'Tasks retrieved successfully', result.pagination);
  }

  /**
   * GET /api/v1/tasks/nearby
   * Get nearby tasks using geospatial query
   */
  static async getNearbyTasks(req: AuthenticatedRequest, res: Response): Promise<void> {
    const {
      lat,
      lng,
      radiusKm,
      limit,
      page,
      status,
      category,
      city,
      minBudget,
      maxBudget,
      search,
      suburb,
      remotely,
      sortBy,
      excludeRequesterId,
      assigneeId,
      posterUid,
    } = req.query;

    if (!lat || !lng) {
      throw new BadRequestError('Latitude and longitude required');
    }

    const parsedLat = parseFloat(lat as string);
    const parsedLng = parseFloat(lng as string);
    if (!Number.isFinite(parsedLat) || !Number.isFinite(parsedLng)) {
      throw new BadRequestError('Invalid latitude/longitude');
    }

    // Allow comma-separated statuses and categories for parity with GET /tasks
    const statusParam = status ? (status as string) : undefined;
    const statuses = statusParam && statusParam.includes(',')
      ? statusParam.split(',').map(s => s.trim()).filter(Boolean)
      : statusParam;
    const categoriesParam = category ? (category as string) : undefined;
    const categories = categoriesParam && categoriesParam.includes(',')
      ? categoriesParam.split(',').map(s => s.trim()).filter(Boolean)
      : categoriesParam;

    let remotelyBool: boolean | null = null;
    if (typeof remotely !== 'undefined') {
      remotelyBool = remotely === 'true' ? true : remotely === 'false' ? false : null;
    }

    const result = await TaskService.getNearbyTasks({
      lat: parsedLat,
      lng: parsedLng,
      radiusKm: radiusKm ? parseFloat(radiusKm as string) : undefined,
      limit: limit ? parseInt(limit as string) : undefined,
      page: page ? parseInt(page as string) : undefined,
      status: statuses as any,
      category: categories as any,
      city: city as string,
      minBudget: minBudget ? parseFloat(minBudget as string) : undefined,
      maxBudget: maxBudget ? parseFloat(maxBudget as string) : undefined,
      search: search ? (search as string) : undefined,
      suburb: suburb ? (suburb as string) : undefined,
      remotely: remotelyBool,
      sortBy: sortBy ? (sortBy as string) : undefined,
      excludeRequesterId: excludeRequesterId ? (excludeRequesterId as string) : undefined,
      rejectedByHelperUid: req.user?.uid,
      assigneeId: assigneeId ? (assigneeId as string) : undefined,
      posterUid: posterUid ? (posterUid as string) : undefined,
    });

    ApiResponse.paginated(res, result.tasks, 'Nearby tasks retrieved successfully', result.pagination);
  }

  /**
   * GET /api/v1/tasks/my-tasks
   * Get tasks posted by the current user
   */
  static async getMyTasks(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { status, limit, page, include } = req.query;

    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }

    const result = await TaskService.getMyTasks(req.user!.profileId, {
      status: status as any,
      limit: limit ? parseInt(limit as string) : undefined,
      page: page ? parseInt(page as string) : undefined,
      include: typeof include === 'string' ? include : undefined,
    });

    ApiResponse.paginated(res, result.tasks, 'Your tasks retrieved successfully', result.pagination);
  }

  /**
   * GET /api/v1/tasks/:id
   * Get a single task by ID
   */
  static async getTask(req: AuthenticatedRequest, res: Response): Promise<void> {
    assertMongoObjectIdTaskId(req.params.id);
    const isServiceCall = Boolean(req.headers['x-service-auth'] || (req as any).serviceName);
    const task = await TaskService.getTaskById(req.params.id, {
      allowDeleted: isServiceCall,
      viewerUid: req.user?.uid,
      includeJourneyStartLocation:
        String(req.headers['x-service-name'] || (req as any).serviceName || '') ===
        'main-admin-service',
    });

    // Increment views in background so response is not blocked
    setImmediate(() => {
      TaskService.incrementViews(req.params.id).catch(() => { });
    });

    ApiResponse.success(res, task, 'Task retrieved successfully');
  }

  static async acceptOpenTask(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { uid, profileId, isAadhaarVerified } = await requireHelperIdentity(req);
    if (!isAadhaarVerified) {
      throw new ForbiddenError('Complete Aadhaar verification before accepting work');
    }

    const result = await AssignmentService.acceptOpenTask({
      taskId: req.params.id,
      helperUid: uid,
      helperProfileId: String(profileId),
    });
    await TaskService.invalidateTaskCacheAsync(req.params.id);
    TaskService.invalidateTaskListCache();

    ApiResponse.success(res, result, 'Work accepted and assigned to you');
  }

  static async rejectOpenTask(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { uid, profileId } = await requireHelperIdentity(req);

    const result = await TaskService.rejectOpenTaskForHelper(
      req.params.id,
      profileId,
      uid,
    );
    ApiResponse.success(res, result, 'Work rejected');
  }

  /**
   * POST /api/v1/tasks
   * Create a new task
   */
  static async createTask(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }

    const { title, description, category, categorySlug } = req.body;

    // Delivery/pickup tasks have system-generated titles and descriptions — skip meaningful-text checks
    const isDeliveryPickup = [category, categorySlug].some((c: string) =>
      String(c || '').toLowerCase().includes('delivery') ||
      String(c || '').toLowerCase().includes('pickup') ||
      String(c || '').toLowerCase().includes('pick-drop') ||
      String(c || '').toLowerCase().includes('pick_drop') ||
      String(c || '').toLowerCase().includes('packers') ||
      String(c || '').toLowerCase().includes('movers')
    );

    if (!isDeliveryPickup) {
      const titleError = getMeaningfulTextError(title, {
        fieldName: 'Title',
        minLength: 3,
        minWords: 2,
        allowSingleWord: true,
        minSingleWordLength: 4,
        minSingleWordVowelRatio: 0.25,
        minVowelRatio: 0.25,
      });
      if (titleError) {
        throw new BadRequestError(titleError);
      }

      const descriptionError = getMeaningfulTextError(description, {
        fieldName: 'Description',
        minLength: 10,
        minWords: 3,
        minVowelRatio: 0.25,
      });
      if (descriptionError) {
        throw new BadRequestError(descriptionError);
      }
    }

    if (containsPhoneNumber(title) || containsPhoneNumber(description)) {
      throw new BadRequestError(PHONE_NUMBER_ERROR);
    }

    const idempotencyKey = String(req.headers['idempotency-key'] || '').trim().slice(0, 128);
    const redis = idempotencyKey ? getRedisClient() : null;
    const idemRedisKey = `task:create:idem:${String(req.user!.profileId)}:${idempotencyKey}`;
    if (redis) {
      // Same key from the same poster = same submission (client retry after timeout / double tap).
      const claimed = await redis.set(idemRedisKey, 'pending', 'EX', 600, 'NX').catch(() => 'OK');
      if (claimed !== 'OK') {
        const existingId = await redis.get(idemRedisKey).catch(() => null);
        if (existingId && existingId !== 'pending') {
          const existing = await TaskService.getTaskById(existingId).catch(() => null);
          if (existing) {
            ApiResponse.created(res, existing, 'Task created successfully');
            return;
          }
        }
        throw new ConflictError('This work is already being posted. Please wait a moment.');
      }
    }

    // Pass both profileId (ObjectId) and uid (Firebase UID string)
    // profileId is used for database references, uid is used for notifications (actorId)
    let task: Awaited<ReturnType<typeof TaskService.createTask>>;
    try {
      task = await TaskService.createTask(
        req.user!.profileId,
        req.body,
        req.user!.uid // Firebase UID for notification actorId
      );
    } catch (error) {
      if (redis) await redis.del(idemRedisKey).catch(() => undefined);
      throw error;
    }

    if (redis) {
      const createdId = String((task as { _id?: unknown; id?: unknown })._id ?? (task as { id?: unknown }).id ?? '');
      if (createdId) {
        await redis.set(idemRedisKey, createdId, 'EX', 24 * 60 * 60).catch(() => undefined);
      }
    }

    ApiResponse.created(res, task, 'Task created successfully');
  }

  /**
   * PUT /api/v1/tasks/:id
   * Update a task
   */
  static async updateTask(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }

    const task = await TaskService.updateTask(req.params.id, req.user!.profileId, req.body);

    ApiResponse.success(res, task, 'Task updated successfully');
  }

  static async getRescheduleEligibility(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }
    const data = await TaskService.getRescheduleEligibility(req.params.id, req.user!.profileId);
    ApiResponse.success(res, data, 'Reschedule eligibility retrieved');
  }

  static async getRescheduleSlots(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }
    const date = String(req.query.date || '').trim();
    if (!date) {
      throw new BadRequestError('date is required');
    }
    const data = await TaskService.getRescheduleSlots(req.params.id, req.user!.profileId, date);
    ApiResponse.success(res, data, 'Reschedule slots retrieved');
  }

  static async rescheduleTask(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }
    const task = await TaskService.rescheduleTask(req.params.id, req.user!.profileId, {
      scheduledDate: req.body?.scheduledDate,
      scheduledTimeStart: req.body?.scheduledTimeStart,
      scheduledTimeEnd: req.body?.scheduledTimeEnd,
      reason: req.body?.reason,
      actorUid: req.user!.uid,
    });
    ApiResponse.success(res, task, 'Task rescheduled successfully');
  }

  static async getConsultationFlow(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }
    const data = await ConsultationProjectService.getConsultationFlow(
      req.params.id,
      req.user!.profileId,
    );
    ApiResponse.success(res, data, 'Consultation flow retrieved');
  }

  static async submitConsultationAssessment(
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<void> {
    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }
    const data = await ConsultationProjectService.submitAssessment(
      req.params.id,
      req.user!.profileId,
      req.user!.uid,
      req.body || {},
    );
    ApiResponse.success(res, data, 'Consultation assessment submitted');
  }

  static async createConsultationQuotation(
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<void> {
    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }
    const data = await ConsultationProjectService.createQuotation(
      req.params.id,
      req.user!.profileId,
      req.user!.uid,
      req.body || {},
    );
    ApiResponse.success(res, data, 'Consultation quotation created');
  }

  static async acceptConsultationQuotation(
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<void> {
    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }
    const data = await ConsultationProjectService.acceptQuotation(
      req.params.id,
      req.params.quotationId,
      req.user!.profileId,
      req.body || {},
    );
    ApiResponse.success(res, data, 'Quotation accepted and project payment initiated');
  }

  static async rejectConsultationQuotation(
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<void> {
    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }
    const data = await ConsultationProjectService.rejectQuotation(
      req.params.id,
      req.params.quotationId,
      req.user!.profileId,
      req.body?.reason,
    );
    ApiResponse.success(res, data, 'Quotation rejected');
  }

  static async getProjectExecution(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }
    const data = await ProjectExecutionService.getProjectExecution(
      req.params.id,
      req.user!.profileId,
      req.user!.uid,
    );
    ApiResponse.success(res, data, 'Project execution retrieved');
  }

  static async startProjectDay(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }
    const dayNumber = Number(req.body?.dayNumber);
    const data = await ProjectExecutionService.startDay(
      req.params.id,
      dayNumber,
      req.user!.profileId,
      req.user!.uid,
    );
    ApiResponse.success(res, data, 'Project day started');
  }

  static async completeProjectDay(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }
    const dayNumber = Number(req.body?.dayNumber);
    const data = await ProjectExecutionService.completeDay(
      req.params.id,
      dayNumber,
      req.user!.profileId,
      {
        notes: req.body?.notes,
        proofUrls: req.body?.proofUrls,
      },
      req.user!.uid,
    );
    ApiResponse.success(res, data, 'Project day completed');
  }

  static async completeProjectExecution(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }
    const data = await ProjectExecutionService.completeProject(
      req.params.id,
      req.user!.profileId,
      {
        proofUrls: req.body?.proofUrls,
        notes: req.body?.notes,
        endedEarly: req.body?.endedEarly,
      },
      req.user!.uid,
    );
    ApiResponse.success(res, data, 'Project completed');
  }

  /**
   * DELETE /api/v1/tasks/:id
   * Hard-delete untouched open tasks, or soft-remove from customer lists.
   */
  static async deleteTask(req: AuthenticatedRequest, res: Response): Promise<void> {
    const isServiceCall = Boolean(req.headers['x-service-auth'] || (req as any).serviceName);
    const isAdmin = isServiceCall && (req.headers['x-service-name'] === 'main-admin-service' || (req as any).serviceName === 'main-admin-service');
    const profileId = req.user?.profileId;

    if (!isAdmin && !profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }

    const adminUserId = (req.headers['x-admin-user-id'] as string) || (req.headers['x-user-id'] as string) || req.body?.adminUserId;
    const reason = req.body?.reason;

    const result = await TaskService.deleteTask(req.params.id, profileId as any, {
      actorUid: req.user?.uid || adminUserId || 'main-admin',
      isAdmin,
      adminUserId,
      reason,
    });

    ApiResponse.success(res, { deletionType: result.deletionType }, result.message);
  }

  /**
   * GET /api/v1/tasks/:id/applications
   * Get applications for a specific task
   */
  static async getTaskApplications(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { id: taskId } = req.params;
    const { limit, page } = req.query;

    if (!taskId) {
      throw new BadRequestError('Task ID is required');
    }

    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }

    const result = await ApplicationService.getApplications(req.user!.profileId, {
      taskId,
      limit: limit ? parseInt(limit as string) : undefined,
      page: page ? parseInt(page as string) : undefined,
    });

    ApiResponse.paginated(res, result.applications, 'Applications retrieved successfully', result.pagination);
  }

  /**
   * PATCH /api/v1/tasks/:id/status
   * Update task status
   */
  static async updateTaskStatus(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { status, cancellationReason } = req.body;
    const taskId = req.params.id;
    const isMainAdminService = req.headers['x-service-name'] === 'main-admin-service';

    logger.info('➡️ TaskController.updateTaskStatus called', {
      taskId,
      profileId: req.user?.profileId,
      userUid: req.user?.uid,
      status,
    });

    if (isMainAdminService) {
      const task = await TaskService.adminUpdateTaskStatus(taskId, status);
      ApiResponse.success(res, task, 'Task status updated successfully');
      return;
    }

    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }

    const task = await TaskService.updateTaskStatus(
      taskId,
      req.user!.profileId,
      status,
      { cancellationReason }
    );

    ApiResponse.success(res, task, 'Task status updated successfully');
  }

  /**
   * POST /api/v1/tasks/:id/start-otp/send
   * Generate and send task start OTP to requester
   */
  static async sendStartOtp(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }

    let journeyStarted:
      | { at: Date; location: { lat: number; lng: number } }
      | undefined;
    if (req.body?.journeyStarted !== undefined) {
      const input = req.body.journeyStarted;
      if (!input || typeof input !== 'object') {
        throw new BadRequestError('Journey start requires a valid time and GPS location');
      }
      const { at, location } = input;
      const lat = location?.lat;
      const lng = location?.lng;
      const timestamp = typeof at === 'string' ? new Date(at) : new Date(Number.NaN);
      if (
        !Number.isFinite(timestamp.getTime()) ||
        typeof lat !== 'number' ||
        typeof lng !== 'number' ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        Math.abs(lat) > 90 ||
        Math.abs(lng) > 180
      ) {
        throw new BadRequestError('Journey start requires a valid time and GPS location');
      }
      journeyStarted = { at: timestamp, location: { lat, lng } };
    }

    const result = await TaskService.requestStartOtp(
      req.params.id,
      req.user!.profileId,
      req.user!.uid,
      journeyStarted,
    );

    ApiResponse.success(res, result, 'Task start OTP sent to requester');
  }

  /**
   * POST /api/v1/tasks/:id/start-otp/resend
   * Resend a fresh task start OTP to requester
   */
  static async resendStartOtp(req: AuthenticatedRequest, _res: Response): Promise<void> {
    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }

    throw new BadRequestError('Start OTP resend is disabled for this task');
  }

  /**
   * POST /api/v1/tasks/:id/start-otp/verify
   * Verify OTP and mark task as started
   */
  static async verifyStartOtp(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }

    const { otp } = req.body;
    if (!otp) {
      throw new BadRequestError('OTP is required');
    }

    const task = await TaskService.verifyStartOtp(
      req.params.id,
      req.user!.profileId,
      String(otp)
    );

    ApiResponse.success(res, task, 'OTP verified. Task started successfully');
  }

  /**
   * GET /api/v1/tasks/:id/start-otp
   * Poster-only: read active start OTP for Work Progress
   */
  static async getStartOtp(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }

    const result = await TaskService.getStartOtpForPoster(
      req.params.id,
      req.user!.profileId,
    );

    ApiResponse.success(res, result, 'Start OTP retrieved');
  }

  /**
   * POST /api/v1/tasks/:id/execution-phase/arrived
   * Helper marks arrived at customer location
   */
  static async markExecutionArrived(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }

    const task = await TaskService.markExecutionArrived(
      req.params.id,
      req.user!.profileId,
      req.user!.uid,
    );

    ApiResponse.success(res, task, 'Marked as arrived');
  }

  /**
   * POST /api/v1/tasks/:id/submit-proof
   * Submit completion proof for review
   */
  static async submitCompletionProof(req: AuthenticatedRequest, res: Response): Promise<void> {
    await attachProfileIdForLocalTestIfNeeded(req);

    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }

    const { proofUrls, notes } = req.body;

    // Import CompletionService for proper proof submission
    const { CompletionService } = await import('../services/CompletionService');

    const task = await CompletionService.submitCompletionProof(
      req.params.id,
      req.user!.profileId.toString(),
      { proofUrls, notes }
    );

    const isAutoCompleted =
      task?.status === 'completed' && task?.completionStatus === 'approved';
    ApiResponse.success(
      res,
      task,
      isAutoCompleted
        ? 'Task completed successfully.'
        : 'Completion proof submitted for review',
    );
  }

  /**
   * POST /api/v1/tasks/:id/request-changes
   * Request changes from tasker (poster action in review status)
   */
  static async requestChanges(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }

    const { message } = req.body;

    const task = await TaskService.requestChanges(
      req.params.id,
      req.user!.profileId,
      message
    );

    ApiResponse.success(res, task, 'Changes requested successfully');
  }

  static async createAdditionalQuoteRequest(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }
    // TEMP DISABLED: selfie/work-photo specific request fields.
    // const { amount, reason, selfieImage, workImage } = req.body || {};
    const { amount, reason, proofImages } = req.body || {};
    const task = await TaskService.createAdditionalQuoteRequest(
      req.params.id,
      req.user!.profileId,
      { amount, reason, proofImages }
    );
    ApiResponse.success(res, task, 'Additional payment request submitted');
  }

  static async getAdditionalQuoteRequests(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }
    const requests = await TaskService.getAdditionalQuoteRequests(
      req.params.id,
      req.user!.profileId
    );
    ApiResponse.success(res, requests, 'Additional payment requests fetched');
  }

  static async getActiveAdditionalQuoteRequest(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }
    const request = await TaskService.getActiveAdditionalQuoteRequest(
      req.params.id,
      req.user!.profileId
    );
    ApiResponse.success(res, request, 'Active additional payment request fetched');
  }

  static async acceptAdditionalQuoteRequest(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }
    const task = await TaskService.decideAdditionalQuoteRequest(
      req.params.id,
      req.params.requestId,
      req.user!.profileId,
      'accepted'
    );
    ApiResponse.success(res, task, 'Additional payment request accepted');
  }

  static async rejectAdditionalQuoteRequest(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }
    const task = await TaskService.decideAdditionalQuoteRequest(
      req.params.id,
      req.params.requestId,
      req.user!.profileId,
      'rejected',
      req.body?.reason
    );
    ApiResponse.success(res, task, 'Additional payment request rejected');
  }

  static async withdrawAdditionalQuoteRequest(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }
    const task = await TaskService.withdrawAdditionalQuoteRequest(
      req.params.id,
      req.params.requestId,
      req.user!.profileId
    );
    ApiResponse.success(res, task, 'Additional payment request withdrawn');
  }

  static async getTrackingBundle(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { id: taskId } = req.params;

    if (!taskId) {
      throw new BadRequestError('Task ID is required');
    }

    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }

    const bundle = await TaskTrackingBundleService.getTrackingBundle(
      taskId,
      req.user!.profileId,
    );

    ApiResponse.success(res, bundle, 'Task tracking bundle retrieved successfully');
  }

  static async getMyApplication(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { id: taskId } = req.params;

    if (!taskId) {
      throw new BadRequestError('Task ID is required');
    }

    if (!req.user!.profileId) {
      throw new BadRequestError('Profile not found. Please complete onboarding.');
    }

    const result = await TaskTrackingBundleService.getMyApplicationForTask(
      taskId,
      req.user!.profileId,
    );

    ApiResponse.success(res, result, 'My application retrieved successfully');
  }

  static async getTasksBatch(req: Request, res: Response): Promise<void> {
    const { taskIds } = req.body || {};
    if (!taskIds || !Array.isArray(taskIds)) {
      throw new BadRequestError('taskIds array is required');
    }

    const validObjectIds = taskIds.filter((id: string) => mongoose.Types.ObjectId.isValid(id));
    const tasks = await Task.find({
      _id: { $in: validObjectIds }
    }).lean();

    res.json({ success: true, tasks });
  }

  /**
   * GET /api/v1/tasks/recycle-bin
   * List soft-deleted tasks (service/admin access only).
   */
  static async getRecycleBinTasks(req: Request, res: Response): Promise<void> {
    const page = req.query.page ? Number(req.query.page) : 1;
    const limit = req.query.limit ? Number(req.query.limit) : 20;
    const search = (req.query.search as string) || undefined;

    const result = await TaskService.getRecycleBinTasks({ page, limit, search });
    ApiResponse.paginated(res, result.tasks, 'Recycle bin tasks retrieved successfully', result.pagination);
  }

  /**
   * POST /api/v1/tasks/:id/restore
   * Restore a soft-deleted task (service/admin access only).
   */
  static async restoreTask(req: Request, res: Response): Promise<void> {
    const { id } = req.params;
    const restored = await TaskService.restoreTask(id);
    ApiResponse.success(res, restored, 'Task restored successfully');
  }

  /**
   * DELETE /api/v1/tasks/:id/permanent
   * Permanently delete a soft-deleted task (service/admin access only).
   */
  static async permanentlyDeleteTask(req: Request, res: Response): Promise<void> {
    const { id } = req.params;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
    const result = await TaskService.permanentlyDeleteTask(id, reason);
    ApiResponse.success(res, result, result.message);
  }
}
