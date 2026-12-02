import assert from 'node:assert/strict';
import { unassignedQcOrderFilter } from '../utils/qcOrderTaskAdapter';

const filter = unassignedQcOrderFilter();

assert.equal(filter.partnerId, null);
assert.equal(filter.assigneeId, null);
assert.equal(filter.partnerUid, null);
assert.equal(filter.assigneeUid, null);
assert.equal(filter['assignedTo.userId'], null);
assert.equal(filter['assignedTo.profileId'], null);
assert.deepEqual(filter.assignmentStatus, { $in: ['pending', null] });
