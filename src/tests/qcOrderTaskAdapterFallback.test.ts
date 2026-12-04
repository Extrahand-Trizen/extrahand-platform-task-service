import assert from 'node:assert/strict';
import { readQcOrdersWithPrimaryFallback } from '../utils/qcOrderTaskAdapter';

async function run(): Promise<void> {
  const qcOrders = [{ id: 'qc-order' }];
  const primaryOrders = [{ id: 'primary-order' }];
  let fallbackCalls = 0;
  let qcFailures = 0;
  let primaryFailures = 0;

  const result = await readQcOrdersWithPrimaryFallback(
    async () => {
      throw new Error('QC database unavailable');
    },
    async () => {
      fallbackCalls += 1;
      return primaryOrders;
    },
    () => {
      qcFailures += 1;
    },
    () => {
      primaryFailures += 1;
    },
  );

  assert.deepEqual(result, primaryOrders);
  assert.equal(fallbackCalls, 1);
  assert.equal(qcFailures, 1);
  assert.equal(primaryFailures, 0);

  const qcResult = await readQcOrdersWithPrimaryFallback(
    async () => qcOrders,
    async () => {
      throw new Error('Primary database should not be queried');
    },
    () => {
      throw new Error('QC success should not be reported as a failure');
    },
    () => {
      throw new Error('Fallback should not be queried after QC succeeds');
    },
  );
  assert.deepEqual(qcResult, qcOrders);

  const unavailableResult = await readQcOrdersWithPrimaryFallback(
    async () => {
      throw new Error('QC database unavailable');
    },
    async () => {
      throw new Error('Primary database unavailable');
    },
    () => {},
    () => {
      primaryFailures += 1;
    },
  );
  assert.equal(unavailableResult, null);
  assert.equal(primaryFailures, 1);
  console.log('QC partner-order fallback tests passed');
}

void run();
