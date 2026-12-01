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
      'Cabinet repair × 2\n\nDetailed service description from the catalog.',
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

  it('uses database scope when long description duplicates short metadata', () => {
    assert.equal(
      buildBookNowCatalogTaskDescription({
        longDescription: '1.5 hrs • Offer ₹5 from ₹5',
        shortDescription: '1.5 hrs • Offer ₹5 from ₹5',
        includes: ['Submeter mounting', 'Basic electrical connection', 'Testing'],
        excludes: ['New submeter cost', 'Approval fees'],
        serviceName: 'Submeter Installation',
      }),
      "What's included:\n" +
        '• Submeter mounting\n' +
        '• Basic electrical connection\n' +
        '• Testing\n\n' +
        'Not included:\n' +
        '• New submeter cost\n' +
        '• Approval fees',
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
        fallbackDescription: 'Cabinet repair × 2\n\nCabinet repair',
      }),
      'Cabinet repair × 2\n\nCabinet repair',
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

  it('uses the database scope instead of short-description metadata', () => {
    assert.deepEqual(
      buildOperationsBookingTaskScope({
        shortDescription: '30 mins • Offer ₹129 from ₹179',
        longDescription: '',
        includes: ['Removal of existing doorbell', 'Installation of replacement doorbell'],
        excludes: ['New doorbell cost'],
      }),
      {
        taskDescription:
          "What's included:\n" +
          '• Removal of existing doorbell\n' +
          '• Installation of replacement doorbell\n\n' +
          'Not included:\n' +
          '• New doorbell cost',
        serviceIncludes: ['Removal of existing doorbell', 'Installation of replacement doorbell'],
        serviceNotIncludes: ['New doorbell cost'],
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
