import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildOperationsBookingTaskScope,
  normalizeOperationsScopeSlug,
} from './operationsBookingTaskDescription';

describe('buildOperationsBookingTaskScope', () => {
  it('normalizes case, spaces, and underscores for matching catalog identifiers', () => {
    assert.equal(normalizeOperationsScopeSlug(' Full_House Cleaning '), 'full-house-cleaning');
  });

  it('keeps the description separate from structured package inclusions/exclusions', () => {
    assert.deepEqual(
      buildOperationsBookingTaskScope({
        shortDescription: 'Basic cleaning',
        longDescription: 'A detailed cleaning service.',
        includes: ['Kitchen', 'Bathroom'],
        excludes: ['Heavy furniture moving'],
      }),
      {
        taskDescription: 'A detailed cleaning service.',
        serviceIncludes: ['Kitchen', 'Bathroom'],
        serviceNotIncludes: ['Heavy furniture moving'],
      },
    );
  });

  it('omits empty scope sections', () => {
    assert.equal(buildOperationsBookingTaskScope({ includes: ['  '] }), undefined);
    assert.equal(
      buildOperationsBookingTaskScope({
        shortDescription: 'Description only',
        includes: [],
        excludes: [],
      })?.serviceIncludes.length,
      0,
    );
    assert.equal(buildOperationsBookingTaskScope(undefined), undefined);
  });
});
