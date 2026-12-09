import assert from 'assert';
import { upsertSkuContentSchema } from '../schemas/catalogContent';

const baseConfig = {
  categorySlug: 'bathroom',
  skuSlug: 'bathroom-cleaning-4-visits',
  displayName: 'Bathroom Cleaning - 4 Visits',
  packageConfig: {
    visitCount: 4,
    validityDays: 60,
    minimumGapDays: 3,
    advanceBookingWindowDays: 60,
    reschedulingCutoffHours: 24,
    samePartnerPreference: true,
    expiryPolicyText: 'Unused visits expire after 60 days.',
    cancellationPolicyText: 'Unused visits follow the standard policy.',
    schedulingPlans: [
      {
        planId: 'weekdays_only',
        label: 'Weekdays Only',
        allowedWeekdays: [1, 2, 3, 4, 5],
        price: 1499,
      },
      {
        planId: 'all_days',
        label: 'All Days',
        allowedWeekdays: [0, 1, 2, 3, 4, 5, 6],
        price: 1799,
      },
    ],
  },
};

assert.strictEqual(upsertSkuContentSchema.safeParse(baseConfig).success, true);

const invalidDaysConfig = {
  ...baseConfig,
  packageConfig: {
    ...baseConfig.packageConfig,
    schedulingPlans: [
      {
        ...baseConfig.packageConfig.schedulingPlans[0],
        allowedWeekdays: [1, 2, 3, 4, 5, 6],
      },
      baseConfig.packageConfig.schedulingPlans[1],
    ],
  },
};
assert.strictEqual(upsertSkuContentSchema.safeParse(invalidDaysConfig).success, false);

console.log('Maintenance package config validation passed');
