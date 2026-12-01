import assert from 'node:assert/strict';
import { hasDeliveryLogisticsCategory } from '../constants/quickCommerce';

assert.equal(hasDeliveryLogisticsCategory({ categories: ['delivery_logistics'] }), true);
assert.equal(hasDeliveryLogisticsCategory({ categories: ['Delivery & Logistics'] }), true);
assert.equal(hasDeliveryLogisticsCategory({ categories: ['delivery-pickup-services'] }), true);
assert.equal(hasDeliveryLogisticsCategory({ skills: { delivery_logistics: ['courier'] } }), true);
assert.equal(hasDeliveryLogisticsCategory({ categories: ['home_services'] }), false);
assert.equal(hasDeliveryLogisticsCategory({ categories: ['quick_commerce_delivery'] }), false);
assert.equal(hasDeliveryLogisticsCategory(null), false);
