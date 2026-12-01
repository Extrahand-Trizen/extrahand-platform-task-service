import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildBookNowCatalogTaskDescription,
  buildOperationsBookingTaskScope,
  normalizeOperationsScopeSlug,
} from './operationsBookingTaskDescription';

describe('buildBookNowCatalogTaskDescription', () => {
  it('uses the database long description and formats quantity', () => {
    assert.equal(
      buildBookNowCatalogTaskDescription({
        longDescription: 'Detailed service description from the catalog.',
        includes: ['Do not replace the database description'],
        quantity: 2,
        serviceName: 'Cabinet repair',
        fallbackDescription: 'Client description',
      }),
      'Quantity: 2 × Cabinet repair\n\nDetailed service description from the catalog.',
    );
  });

  it('uses database scope when the long description is empty', () => {
    assert.equal(
      buildBookNowCatalogTaskDescription({
        includes: ['Repair one cabinet hinge'],
        excludes: ['Replacement parts'],
        serviceName: 'Cabinet hinge repair',
        fallbackDescription: 'Client description',
      }),
      "What's included:\n• Repair one cabinet hinge\n\nNot included:\n• Replacement parts",
    );
  });

  it('uses the client fallback only when the catalog has no description or scope', () => {
    assert.equal(
      buildBookNowCatalogTaskDescription({
        longDescription: '',
        includes: [],
        excludes: [],
        quantity: 2,
        serviceName: 'Cabinet repair',
        fallbackDescription: 'Quantity: 2 × Cabinet repair\n\nCabinet repair',
      }),
      'Quantity: 2 × Cabinet repair\n\nCabinet repair',
    );
  });
});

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
