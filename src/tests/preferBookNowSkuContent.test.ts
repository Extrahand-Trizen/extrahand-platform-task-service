import assert from 'node:assert/strict';
import { preferBookNowSkuContent } from '../utils/preferBookNowSkuContent';

const emptyScope = { includes: [], excludes: [] };
const populatedScope = {
  includes: ['2 bedrooms sweeping & mopping', 'Dusting of fans and surfaces'],
  excludes: ['Living room or kitchen', 'Sofa or upholstery cleaning'],
};

assert.equal(preferBookNowSkuContent(emptyScope, populatedScope), populatedScope);
assert.equal(preferBookNowSkuContent(populatedScope, emptyScope), populatedScope);
assert.equal(preferBookNowSkuContent(emptyScope, emptyScope), emptyScope);
