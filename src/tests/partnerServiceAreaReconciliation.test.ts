import assert from 'node:assert/strict';
import { shouldUnassignForServiceAreaChange } from '../utils/partnerServiceAreaReconciliation';

assert.equal(
  shouldUnassignForServiceAreaChange({ status: 'assigned' }, false),
  true,
);
assert.equal(
  shouldUnassignForServiceAreaChange({ status: 'assigned' }, true),
  false,
);
assert.equal(
  shouldUnassignForServiceAreaChange(
    { status: 'assigned', journeyStarted: { at: new Date() } },
    false,
  ),
  false,
);
assert.equal(
  shouldUnassignForServiceAreaChange({ status: 'started' }, false),
  false,
);
assert.equal(
  shouldUnassignForServiceAreaChange({ status: 'completed' }, false),
  false,
);

console.log('Partner service-area reconciliation tests passed');
