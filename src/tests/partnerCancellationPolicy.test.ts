import assert from 'node:assert/strict';
import { hasPartnerJourneyStarted } from '../utils/partnerCancellationPolicy';

assert.equal(hasPartnerJourneyStarted({ executionPhase: 'assigned' }), false);
assert.equal(hasPartnerJourneyStarted({}), false);
assert.equal(hasPartnerJourneyStarted({ executionPhase: 'on_the_way' }), true);
assert.equal(hasPartnerJourneyStarted({ executionPhase: 'arrived' }), true);
assert.equal(hasPartnerJourneyStarted({ arrivedAt: new Date() }), true);
assert.equal(hasPartnerJourneyStarted({ journeyStarted: { at: new Date() } }), true);

console.log('Partner cancellation policy tests passed');
