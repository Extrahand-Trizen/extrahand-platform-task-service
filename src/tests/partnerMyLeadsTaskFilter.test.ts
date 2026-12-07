import assert from 'node:assert/strict';
import {
  partnerMyLeadsTaskMongoFilter,
  partnerOfferTaskMongoFilter,
} from '../utils/partnerOfferTasks';

const partnerProfileId = 'partner-profile-id';

assert.deepEqual(partnerMyLeadsTaskMongoFilter(partnerProfileId), {
  $or: [
    { partnerId: partnerProfileId },
    {
      $and: [
        partnerOfferTaskMongoFilter(),
        { assigneeId: partnerProfileId },
      ],
    },
  ],
});

console.log('Partner my-leads task filter tests passed');
