import { Request, Response } from 'express';
import { BookingService, type BookingAddress } from '../services/BookingService';
import { CatalogService } from '../services/CatalogService';
import { HourlyHelperAvailabilityService } from '../services/HourlyHelperAvailabilityService';
import { AuthenticatedRequest } from '../types';
import { BadRequestError, ForbiddenError } from '../errors/AppError';
import mongoose from 'mongoose';
import { ProfileUtils } from '../utils/ProfileUtils';
import logger from '../config/logger';
import {
  buildOperationsBookingTaskScope,
  normalizeOperationsScopeSlug,
} from '../utils/operationsBookingTaskDescription';
import { resolveTaskCityFromAddress } from '../utils/resolveTaskArea';

function resolveSavedLocationParts(source: any, address: string): { city: string; pinCode: string } {
  const details = source.addressDetails || {};
  let city = String(details.city || source.city || '').trim();
  let pinCode = String(
    details.pinCode || source.pinCode || details.postalCode || source.postalCode || '',
  ).trim();

  if (/^\d{6}$/.test(city)) {
    if (!pinCode) pinCode = city;
    city = '';
  }
  if (!/^\d{6}$/.test(pinCode)) {
    pinCode = address.match(/\b\d{6}\b/)?.[0] || '';
  }

  city = resolveTaskCityFromAddress({
    address,
    city,
    state: String(details.state || source.state || ''),
    pinCode,
  }) || String(details.area || '').trim();

  return { city, pinCode };
}

function resolveOperationsAddress(profile: any, addressRef: string): BookingAddress | null {
  let source: any;
  if (addressRef.startsWith('saved:')) {
    const index = Number(addressRef.slice('saved:'.length));
    if (!Number.isInteger(index) || index < 0) return null;
    source = Array.isArray(profile.savedAddresses) ? profile.savedAddresses[index] : null;
  } else if (addressRef === 'home') {
    source = profile.homeLocation;
  } else if (addressRef === 'current') {
    source = profile.location;
  } else {
    return null;
  }
  if (!source) return null;

  const details = source.addressDetails || {};
  const line1 = String(
    source.address ||
    [details.doorNo, details.landmark, details.area].filter(Boolean).join(', '),
  ).trim();
  const { city, pinCode } = resolveSavedLocationParts(source, line1);
  if (!line1 || !city) return null;

  return {
    ...(source.label ? { label: String(source.label) } : {}),
    line1,
    ...(details.area ? { line2: String(details.area), area: String(details.area) } : {}),
    city,
    ...(source.state || details.state
      ? { state: String(source.state || details.state) }
      : {}),
    ...(pinCode ? { pinCode } : {}),
    ...(Array.isArray(source.coordinates) && source.coordinates.length === 2
      ? { coordinates: source.coordinates.map(Number) as [number, number] }
      : {}),
  };
}

function resolveOneTimeOperationsAddress(source: any): BookingAddress | null {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  const line1 = String(source.address || '').trim();
  const area = String(source.area || '').trim();
  const rawCity = String(source.city || '').trim();
  const state = String(source.state || '').trim();
  const rawPinCode = String(source.pinCode || '').trim();
  const pinCode = /^\d{6}$/.test(rawPinCode) ? rawPinCode : undefined;
  const city = resolveTaskCityFromAddress({
    address: [line1, area].filter(Boolean).join(', '),
    city: rawCity,
    state,
    pinCode,
  });
  if (!line1 || !city) return null;
  const longitude = Number(source.coordinates?.[0]);
  const latitude = Number(source.coordinates?.[1]);
  const hasValidCoordinates =
    Array.isArray(source.coordinates) &&
    source.coordinates.length === 2 &&
    Number.isFinite(longitude) &&
    Number.isFinite(latitude) &&
    longitude >= -180 &&
    longitude <= 180 &&
    latitude >= -90 &&
    latitude <= 90;

  return {
    label: 'Operations booking',
    line1,
    ...(area ? { line2: area, area } : {}),
    city,
    ...(state ? { state } : {}),
    ...(pinCode ? { pinCode } : {}),
    ...(hasValidCoordinates ? { coordinates: [longitude, latitude] as [number, number] } : {}),
  };
}

export class BookingController {
  static async getInternalPendingRefundFollowUps(req: Request, res: Response): Promise<void> {
    if (String(req.headers['x-service-name'] || '') !== 'main-admin-service') {
      throw new ForbiddenError('Refund follow-up access is restricted to the admin service');
    }

    const rawLimit = Number(req.query.limit);
    const rawOffset = Number(req.query.offset);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.floor(rawLimit), 1), 100)
      : 20;
    const offset = Number.isFinite(rawOffset) ? Math.max(Math.floor(rawOffset), 0) : 0;
    const search = typeof req.query.q === 'string' ? req.query.q : undefined;
    const rawPostedBy = req.query.postedBy;
    let postedBy: 'customer' | 'team_member' | undefined;
    if (typeof rawPostedBy === 'string') {
      if (rawPostedBy !== 'customer' && rawPostedBy !== 'team_member') {
        throw new BadRequestError('postedBy must be customer or team_member');
      }
      postedBy = rawPostedBy;
    }
    const rawStatus = req.query.status;
    let status: 'pending_admin' | 'initiated' | 'bank_processing' | 'refund_credited' | undefined;
    if (rawStatus !== undefined) {
      if (
        typeof rawStatus !== 'string' ||
        (rawStatus !== 'pending_admin' &&
          rawStatus !== 'initiated' &&
          rawStatus !== 'bank_processing' &&
          rawStatus !== 'refund_credited')
      ) {
        throw new BadRequestError('status must be pending_admin, initiated, bank_processing, or refund_credited');
      }
      status = rawStatus;
    }
    const excludedCustomerIds =
      typeof req.query.excludedCustomerIds === 'string'
        ? req.query.excludedCustomerIds.split(',').map((id) => id.trim()).filter(Boolean)
        : [];
    const result = await BookingService.listPendingRefundFollowUps({
      search,
      postedBy,
      status,
      excludedCustomerIds,
      limit,
      offset,
    });

    res.json({
      success: true,
      data: result.rows,
      pagination: {
        page: Math.floor(offset / limit) + 1,
        limit,
        total: result.total,
        pages: Math.ceil(result.total / limit),
      },
    });
  }

  static async updateInternalRefundFollowUpStatus(req: Request, res: Response): Promise<void> {
    if (String(req.headers['x-service-name'] || '') !== 'main-admin-service') {
      throw new ForbiddenError('Refund follow-up access is restricted to the admin service');
    }

    const status = req.body?.status;
    if (
      status !== 'pending_admin' &&
      status !== 'initiated' &&
      status !== 'bank_processing' &&
      status !== 'refund_credited'
    ) {
      throw new BadRequestError('status must be pending_admin, initiated, bank_processing, or refund_credited');
    }

    const data = await BookingService.updateRefundFollowUpStatus(req.params.id, status);
    res.json({ success: true, data });
  }

  static async getOperationsSlotAvailability(req: Request, res: Response): Promise<void> {
    if (String(req.headers['x-service-name'] || '') !== 'main-admin-service') {
      throw new ForbiddenError('Operations booking access is restricted to the admin service');
    }
    return BookingController.getSlotAvailability(req as AuthenticatedRequest, res);
  }

  static async createOperationsBooking(req: Request, res: Response): Promise<void> {
    if (String(req.headers['x-service-name'] || '') !== 'main-admin-service') {
      throw new ForbiddenError('Operations booking access is restricted to the admin service');
    }
    const {
      customerProfileId,
      addressRef,
      newAddress,
      items,
      scheduledDate,
      scheduledTimeStart,
      scheduledTimeEnd,
      timeSlot,
      paymentReference: paymentReferenceBody,
      couponApplied,
      razorpayPaymentId,
      checkoutAttemptId,
      createdByAdminId,
    } = req.body || {};
    const rawPaymentReference = paymentReferenceBody ?? razorpayPaymentId;
    const paymentReference =
      typeof rawPaymentReference === 'string' ? rawPaymentReference.trim() : '';
    if (
      typeof customerProfileId !== 'string' ||
      !mongoose.isValidObjectId(customerProfileId) ||
      Boolean(String(addressRef || '').trim()) === Boolean(newAddress) ||
      !Array.isArray(items) ||
      items.length === 0 ||
      !scheduledDate ||
      !scheduledTimeStart ||
      !scheduledTimeEnd ||
      (rawPaymentReference != null && typeof rawPaymentReference !== 'string') ||
      (couponApplied !== undefined && typeof couponApplied !== 'boolean') ||
      (paymentReference &&
        !paymentReference.startsWith('pay_') &&
        !paymentReference.startsWith('escrow_')) ||
      typeof checkoutAttemptId !== 'string' ||
      !/^[a-zA-Z0-9_-]{8,128}$/.test(checkoutAttemptId) ||
      !['morning', 'midday', 'afternoon', 'evening'].includes(String(timeSlot))
    ) {
      throw new BadRequestError(
        'A customer, services, and booking schedule are required',
      );
    }

    const profile = await ProfileUtils.getByProfileId(
      customerProfileId,
      'uid role roles email phone savedAddresses homeLocation location',
    );
    const roles = [profile?.role, ...(Array.isArray(profile?.roles) ? profile.roles : [])]
      .map((role) => String(role || '').trim().toLowerCase());
    if (
      !profile?.uid ||
      !roles.some((role) => ['customer', 'poster', 'requester'].includes(role))
    ) {
      throw new BadRequestError('Selected customer profile is invalid');
    }

    const address = newAddress
      ? resolveOneTimeOperationsAddress(newAddress)
      : resolveOperationsAddress(profile, String(addressRef || ''));
    if (!address) {
      throw new BadRequestError(
        newAddress
          ? 'Enter a booking address and city'
          : 'Select a complete saved location for this customer',
      );
    }

    const bookingItems = items.map((item: any) => {
      const skuSlug = String(item?.skuSlug || '').trim();
      const categorySlug = String(item?.categorySlug || '').trim();
      if (!skuSlug || !categorySlug) {
        throw new BadRequestError('Each selected service must include a category and package');
      }
      return {
        skuSlug,
        categorySlug,
        quantity: 1,
        scheduledDate: String(scheduledDate),
        scheduledTimeStart: String(scheduledTimeStart),
        scheduledTimeEnd: String(scheduledTimeEnd),
        timeSlot,
      };
    });
    const categorySlugs = [...new Set(bookingItems.map((item) => item.categorySlug))];
    const scopeGroups = await Promise.all(
      categorySlugs.map(async (categorySlug) => [
        normalizeOperationsScopeSlug(categorySlug),
        await CatalogService.listSkuContent({ categorySlug }),
      ] as const),
    );
    const skuContentByCategory = new Map(scopeGroups);
    const bookingItemsWithScope = bookingItems.map((item) => {
      const skuScope = skuContentByCategory
        .get(normalizeOperationsScopeSlug(item.categorySlug))
        ?.find(
          (content) =>
            normalizeOperationsScopeSlug(content.skuSlug) ===
            normalizeOperationsScopeSlug(item.skuSlug),
        );
      const taskScope = buildOperationsBookingTaskScope(skuScope);
      if (!skuScope || (!skuScope.includes?.length && !skuScope.excludes?.length)) {
        logger.warn('Operations booking package scope is missing', {
          categorySlug: item.categorySlug,
          skuSlug: item.skuSlug,
          contentFound: Boolean(skuScope),
        });
      }
      return {
        ...item,
        ...(taskScope || {}),
      };
    });

    const result = await BookingService.createBooking({
      customerUid: String(profile.uid),
      customerProfileId: new mongoose.Types.ObjectId(customerProfileId),
      checkoutAttemptId,
      items: bookingItemsWithScope,
      address,
      operationsCreated: true,
      operationsCreatedBy: String(createdByAdminId || '').trim() || undefined,
      scheduledDate: String(scheduledDate),
      scheduledTimeStart: String(scheduledTimeStart),
      scheduledTimeEnd: String(scheduledTimeEnd),
      timeSlot,
      fulfillmentType: 'scheduled',
    });
    let linkedPayment:
      | Awaited<ReturnType<typeof BookingService.linkOperationsBookingPayment>>
      | undefined;
    if (paymentReference) {
      const linkedByAdminId = String(createdByAdminId || '').trim();
      if (!linkedByAdminId) {
        throw new BadRequestError('Admin identity is required to link a payment');
      }
      try {
        linkedPayment = await BookingService.linkOperationsBookingPayment({
          orderId: result.order.orderId,
          paymentReference,
          couponApplied,
          linkedByAdminId,
        });
      } catch (error) {
        const detail =
          error instanceof Error ? error.message : 'Payment verification failed';
        throw new BadRequestError(
          `Booking ${result.order.orderId} was created, but payment could not be linked: ${detail}`,
        );
      }
    }

    res.status(201).json({
      success: true,
      data: {
        order: linkedPayment?.order || result.order,
        items: result.items,
        tasks: linkedPayment?.tasks || result.tasks,
        escrow: linkedPayment?.escrow || result.escrow,
        isPaymentPending: result.isPaymentPending,
      },
    });
  }

  static async linkOperationsBookingPayment(req: Request, res: Response): Promise<void> {
    if (String(req.headers['x-service-name'] || '') !== 'main-admin-service') {
      throw new ForbiddenError('Operations booking access is restricted to the admin service');
    }
    const paymentReference = String(
      req.body?.paymentReference || req.body?.razorpayPaymentId || '',
    ).trim();
    const couponApplied = req.body?.couponApplied;
    const reassignExistingTask = req.body?.reassignExistingTask;
    const linkedByAdminId = String(req.body?.linkedByAdminId || '').trim();
    if (couponApplied !== undefined && typeof couponApplied !== 'boolean') {
      throw new BadRequestError('couponApplied must be a boolean');
    }
    if (reassignExistingTask !== undefined && typeof reassignExistingTask !== 'boolean') {
      throw new BadRequestError('reassignExistingTask must be a boolean');
    }
    if (
      !paymentReference ||
      !linkedByAdminId
    ) {
      throw new BadRequestError('Payment reference and admin identity are required');
    }

    const result = await BookingService.linkOperationsBookingPayment({
      orderId: String(req.params.orderId || ''),
      paymentReference,
      couponApplied,
      reassignExistingTask,
      linkedByAdminId,
    });
    res.json({
      success: true,
      data: {
        order: result.order,
        tasks: result.tasks,
      },
    });
  }

  static async getOperationsBookingPaymentLinks(req: Request, res: Response): Promise<void> {
    if (String(req.headers['x-service-name'] || '') !== 'main-admin-service') {
      throw new ForbiddenError('Operations booking access is restricted to the admin service');
    }
    const paymentReference = String(req.body?.paymentReference || '').trim();
    if (!paymentReference) {
      throw new BadRequestError('Payment reference is required');
    }
    const result = await BookingService.getOperationsBookingPaymentLinks({
      orderId: String(req.params.orderId || ''),
      paymentReference,
    });
    res.json({ success: true, data: result });
  }

  static async createBooking(req: AuthenticatedRequest, res: Response): Promise<void> {
    const user = req.user;
    if (!user?.uid || !user.profileId) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }

    const {
      skuSlug,
      categorySlug,
      variantSlug,
      addonSlugs,
      quantity,
      items,
      address,
      scheduledDate,
      scheduledTimeStart,
      scheduledTimeEnd,
      timeSlot,
      notes,
      name,
      unitPrice,
      lineTotal,
      useExtraCoins,
      requestedCoinDiscountRupees,
      fulfillmentType,
      couponCode,
      serviceFlowType,
      bookingKind,
      serviceType,
      consultationMeta,
      gstExempt,
      preferredHelperGender,
      serviceRecipient,
    } = req.body;
    const idempotencyKey = String(
      req.get('Idempotency-Key') || req.body?.checkoutAttemptId || '',
    ).trim();

    const hasItems = Array.isArray(items) && items.length > 0;
    if ((!skuSlug && !hasItems) || !address?.line1 || !address?.city) {
      throw new BadRequestError('Service item(s) and full address are required');
    }

    const result = await BookingService.createBooking({
      customerUid: user.uid,
      customerProfileId: user.profileId,
      skuSlug,
      categorySlug,
      variantSlug,
      addonSlugs,
      quantity,
      items,
      address,
      scheduledDate,
      scheduledTimeStart,
      scheduledTimeEnd,
      timeSlot,
      notes,
      name,
      unitPrice,
      lineTotal,
      useExtraCoins: useExtraCoins === true,
      requestedCoinDiscountRupees: Number(requestedCoinDiscountRupees) || 0,
      fulfillmentType,
      couponCode: couponCode ? String(couponCode) : undefined,
      serviceFlowType,
      bookingKind,
      serviceType,
      consultationMeta,
      gstExempt: gstExempt === true,
      preferredHelperGender,
      serviceRecipient,
      checkoutAttemptId: idempotencyKey || undefined,
    });

    res.status(201).json({
      success: true,
      data: {
        order: result.order,
        item: result.item,
        items: result.items,
        task: result.task,
        tasks: result.tasks,
        escrow: result.escrow,
        razorpayOrder: result.razorpayOrder,
      },
    });
  }

  static async getSlotAvailability(req: AuthenticatedRequest, res: Response): Promise<void> {
    const date = String(req.query.date || '').trim();
    const city = String(req.query.city || '').trim();
    if (!date || !city) {
      throw new BadRequestError('date and city are required');
    }

    const data = await BookingService.getSlotAvailability(date, city, {
      durationMinutes: Number(req.query.durationMinutes),
      availabilityMode: req.query.availabilityMode === 'hourly' ? 'hourly' : 'standard',
      area: String(req.query.area || '').trim() || undefined,
      serviceArea: String(req.query.serviceArea || '').trim() || undefined,
      serviceAddress: String(req.query.serviceAddress || '').trim() || undefined,
      state: String(req.query.state || '').trim() || undefined,
      categorySlug: String(req.query.categorySlug || '').trim() || undefined,
      skuSlug: String(req.query.skuSlug || '').trim() || undefined,
      lat: Number(req.query.lat),
      lng: Number(req.query.lng),
      preferredHelperGender: ['male', 'female', 'any'].includes(String(req.query.preferredHelperGender || '').trim().toLowerCase())
        ? String(req.query.preferredHelperGender).trim().toLowerCase() as 'male' | 'female' | 'any'
        : undefined,
      requiredPartnerCategory:
        String(req.query.categorySlug || '').trim().toLowerCase() === 'daily-labour'
          ? 'daily-labour'
          : undefined,
    });
    res.json({ success: true, data });
  }

  static async getHourlyHelperAvailability(req: AuthenticatedRequest, res: Response): Promise<void> {
    const area = String(req.query.area || '').trim();
    const address = String(req.query.address || '').trim();
    const city = String(req.query.city || '').trim();
    const state = String(req.query.state || '').trim();
    if (!area && !address) {
      throw new BadRequestError('area or address is required');
    }

    const data = address || city
      ? await HourlyHelperAvailabilityService.getAvailabilityForAddress(
          { area, address, city, state },
          { fastAvailabilityCheck: true },
        )
      : await HourlyHelperAvailabilityService.getExactAreaAvailability(area);
    res.json({ success: true, data });
  }

  static async getRescheduleEligibility(req: AuthenticatedRequest, res: Response): Promise<void> {
    const user = req.user;
    if (!user?.uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }
    const data = await BookingService.getRescheduleEligibility(req.params.orderId, user.uid);
    res.json({ success: true, data });
  }

  static async getRescheduleSlots(req: AuthenticatedRequest, res: Response): Promise<void> {
    const user = req.user;
    if (!user?.uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }
    const date = String(req.query.date || '').trim();
    if (!date) {
      throw new BadRequestError('date is required');
    }
    const data = await BookingService.getRescheduleSlots(req.params.orderId, user.uid, date);
    res.json({ success: true, data });
  }

  static async rescheduleOrder(req: AuthenticatedRequest, res: Response): Promise<void> {
    const user = req.user;
    if (!user?.uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }
    const data = await BookingService.rescheduleOrder(req.params.orderId, user.uid, {
      scheduledDate: req.body?.scheduledDate,
      scheduledTimeStart: req.body?.scheduledTimeStart,
      scheduledTimeEnd: req.body?.scheduledTimeEnd,
      reason: req.body?.reason,
    });
    res.json({ success: true, data });
  }

  static async getOrderIdForTask(req: AuthenticatedRequest, res: Response): Promise<void> {
    const user = req.user;
    if (!user?.uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }
    const orderId = await BookingService.findOrderIdForTask(req.params.taskId, user.uid);
    if (!orderId) {
      res.status(404).json({ success: false, error: 'Booking not found for this work' });
      return;
    }
    res.json({ success: true, data: { orderId } });
  }

  static async getOrder(req: AuthenticatedRequest, res: Response): Promise<void> {
    const user = req.user;
    if (!user?.uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }
    const data = await BookingService.getOrderForCustomer(req.params.orderId, user.uid);
    res.json({ success: true, data });
  }

  static async listMyOrders(req: AuthenticatedRequest, res: Response): Promise<void> {
    const user = req.user;
    if (!user?.uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }
    const limit = Number(req.query.limit) || 20;
    const page = Number(req.query.page) || 1;
    const data = await BookingService.listOrdersForCustomer(user.uid, limit, page);
    res.json({ success: true, data });
  }

  static async listMyMaintenancePackages(
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<void> {
    const user = req.user;
    if (!user?.uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }
    const data = await BookingService.listMaintenancePackagesForCustomer(user.uid);
    res.json({ success: true, data });
  }

  static async scheduleMaintenancePackageVisit(
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<void> {
    const user = req.user;
    if (!user?.uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }
    const { scheduledDate, scheduledTimeStart, scheduledTimeEnd, timeSlot } = req.body || {};
    if (
      typeof scheduledDate !== 'string' ||
      typeof scheduledTimeStart !== 'string' ||
      (scheduledTimeEnd !== undefined && typeof scheduledTimeEnd !== 'string') ||
      (timeSlot !== undefined &&
        !['morning', 'midday', 'afternoon', 'evening'].includes(String(timeSlot)))
    ) {
      throw new BadRequestError('A valid date and time are required');
    }
    const data = await BookingService.scheduleMaintenancePackageVisit({
      orderId: req.params.orderId,
      itemId: req.params.itemId,
      customerUid: user.uid,
      scheduledDate,
      scheduledTimeStart,
      scheduledTimeEnd,
      timeSlot,
    });
    res.json({ success: true, data });
  }

  static async rescheduleMaintenancePackageVisit(
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<void> {
    const user = req.user;
    if (!user?.uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }
    const { scheduledDate, scheduledTimeStart, scheduledTimeEnd, timeSlot, reason } =
      req.body || {};
    if (
      typeof scheduledDate !== 'string' ||
      typeof scheduledTimeStart !== 'string' ||
      (scheduledTimeEnd !== undefined && typeof scheduledTimeEnd !== 'string') ||
      (timeSlot !== undefined &&
        !['morning', 'midday', 'afternoon', 'evening'].includes(String(timeSlot))) ||
      (reason !== undefined && typeof reason !== 'string')
    ) {
      throw new BadRequestError('A valid date and time are required');
    }
    const data = await BookingService.rescheduleMaintenancePackageVisit({
      orderId: req.params.orderId,
      itemId: req.params.itemId,
      customerUid: user.uid,
      scheduledDate,
      scheduledTimeStart,
      scheduledTimeEnd,
      timeSlot,
      reason,
    });
    res.json({ success: true, data });
  }

  static async cancelMaintenancePackage(
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<void> {
    const user = req.user;
    if (!user?.uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }
    const reason = req.body?.reason;
    if (reason !== undefined && typeof reason !== 'string') {
      throw new BadRequestError('reason must be a string');
    }
    const data = await BookingService.cancelMaintenancePackage(
      req.params.orderId,
      req.params.packageGroupId,
      user.uid,
      reason,
    );
    res.json({ success: true, data });
  }

  static async listMyPendingRefundFollowUps(
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<void> {
    const user = req.user;
    if (!user?.uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }

    const data = await BookingService.listCustomerPendingRefundFollowUps(
      user.uid,
      user.profileId?.toString(),
    );
    res.json({ success: true, data });
  }

  static async cancelOrder(req: AuthenticatedRequest, res: Response): Promise<void> {
    const user = req.user;
    if (!user?.uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }
    const data = await BookingService.cancelBooking(
      req.params.orderId,
      user.uid,
      req.body?.reason
    );
    res.json({ success: true, data });
  }

  static async confirmPayment(req: AuthenticatedRequest, res: Response): Promise<void> {
    const user = req.user;
    if (!user?.uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }

    const result = await BookingService.confirmPaymentForCustomer(req.params.orderId, user.uid);
    res.json({ success: true, data: result });
  }

  static async abandonUnpaidBooking(req: AuthenticatedRequest, res: Response): Promise<void> {
    const user = req.user;
    if (!user?.uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }
    const data = await BookingService.abandonUnpaidBooking(req.params.orderId, user.uid);
    res.json({ success: true, data });
  }

  static async cancelOrderItem(req: AuthenticatedRequest, res: Response): Promise<void> {
    const user = req.user;
    if (!user?.uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }
    const taskId = String(req.body?.taskId || '').trim();
    if (!taskId) {
      throw new BadRequestError('taskId is required');
    }
    const data = await BookingService.cancelBookingItem(
      req.params.orderId,
      taskId,
      user.uid,
      req.body?.reason,
      req.body?.confirmCategoryCancellation === true,
    );
    res.json({ success: true, data });
  }

  static async quoteOrderItemCancellation(req: AuthenticatedRequest, res: Response): Promise<void> {
    const user = req.user;
    if (!user?.uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }
    const taskId = String(req.body?.taskId || '').trim();
    if (!taskId) {
      throw new BadRequestError('taskId is required');
    }
    const data = await BookingService.quoteBookingItemCancellation(
      req.params.orderId,
      taskId,
      user.uid,
    );
    res.json({ success: true, data });
  }

  static async getFirstBookingEligibleCustomers(req: Request, res: Response): Promise<void> {
    const { uids } = req.body;
    if (!Array.isArray(uids)) {
      throw new BadRequestError('uids array is required');
    }

    const eligibleUids = await BookingService.getFirstBookingEligibleCustomerUids(uids);
    const eligibleSet = new Set(eligibleUids);
    const normalizedRequested = Array.from(
      new Set(
        uids
          .map((uid) => String(uid || '').trim())
          .filter(Boolean),
      ),
    );

    res.json({
      success: true,
      data: {
        eligibleUids,
        ineligibleUids: normalizedRequested.filter((uid) => !eligibleSet.has(uid)),
        requestedCount: normalizedRequested.length,
        eligibleCount: eligibleUids.length,
      },
    });
  }

  /** Service-to-service: payment-service webhook callback after capture */
  static async paymentCaptured(req: Request, res: Response): Promise<void> {
    const {
      bookingOrderId,
      escrowId,
      razorpayOrderId,
      taskId,
      razorpayPaymentId,
    } = req.body;
    if (!bookingOrderId || !escrowId || !razorpayOrderId || !taskId) {
      throw new BadRequestError('bookingOrderId, escrowId, razorpayOrderId, taskId required');
    }
    const result = await BookingService.onPaymentCaptured({
      bookingOrderId,
      escrowId,
      razorpayOrderId,
      taskId,
      razorpayPaymentId:
        typeof razorpayPaymentId === 'string' ? razorpayPaymentId : undefined,
    });
    if (!result.success) {
      res.status(503).json({ success: false, error: result.error || 'Booking confirmation failed' });
      return;
    }
    res.json({ success: true, data: result });
  }
}
