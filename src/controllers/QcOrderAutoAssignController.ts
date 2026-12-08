import { Request, Response } from 'express';
import { QcOrderAutoAssignService } from '../services/QcOrderAutoAssignService';

export class QcOrderAutoAssignController {
  /**
   * Service-to-service: notify eligible delivery partners who can see a new
   * Quick Commerce order.
   */
  static async notifyAvailable(req: Request, res: Response): Promise<void> {
    const { orderId, orderNumber, sellerId, shopName, shopCoordinates, shopCity, shopAddress, deliveryFee } = req.body;

    if (!orderId || !orderNumber) {
      res.status(400).json({ success: false, error: 'orderId and orderNumber are required' });
      return;
    }

    // Resolve shop coordinates if not provided directly
    let coordinates = shopCoordinates;
    if (!coordinates || !Array.isArray(coordinates) || coordinates.length !== 2) {
      coordinates = await QcOrderAutoAssignService.resolveShopCoordinates(sellerId, shopName);
    }

    const result = await QcOrderAutoAssignService.notifyNearbyPartners({
      orderId,
      orderNumber,
      sellerId,
      shopName,
      shopCoordinates: coordinates,
      shopCity,
      shopAddress,
      deliveryFee,
    });

    res.json({ success: true, data: result });
  }

  static async notifyPartner(req: Request, res: Response): Promise<void> {
    const {
      orderId,
      orderNumber,
      sellerId,
      shopName,
      shopAddress,
      deliveryFee,
      partnerUid,
      partnerProfileId,
    } = req.body;

    if (!orderId || !orderNumber || !partnerUid || !partnerProfileId) {
      res.status(400).json({
        success: false,
        error: 'orderId, orderNumber, partnerUid, and partnerProfileId are required',
      });
      return;
    }

    const result = await QcOrderAutoAssignService.notifyPartner(
      {
        orderId,
        orderNumber,
        sellerId,
        shopName,
        shopAddress,
        deliveryFee,
      },
      { partnerUid, partnerProfileId },
    );

    res.json({
      success: result.success,
      error: result.success ? undefined : result.reason,
      data: result,
    });
  }

  /**
   * Service-to-service: legacy auto-assign route now delegates to notifyAvailable
   * so orders remain open for manual application without auto-assignment.
   */
  static async autoAssign(req: Request, res: Response): Promise<void> {
    return QcOrderAutoAssignController.notifyAvailable(req, res);
  }
}
