import assert from 'node:assert/strict';
import { isBookNowScopeDescription } from '../utils/isBookNowScopeDescription';

assert.equal(
  isBookNowScopeDescription(
    "What's included:\n• Bedroom vacuum\n\nNot included:\n• Living/kitchen",
  ),
  true,
);
assert.equal(
  isBookNowScopeDescription(
    "What's included:\n• Bedroom vacuum\n\nCustomer requested an extra room",
  ),
  false,
);
assert.equal(isBookNowScopeDescription('Please call before arriving'), false);
