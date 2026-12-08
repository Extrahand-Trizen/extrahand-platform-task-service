import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { QcDatabase } from '../config/qcDatabase';
import { AssignmentService } from '../services/AssignmentService';

async function main() {
  const orderId = new mongoose.Types.ObjectId().toHexString();
  const nearbyProfileId = new mongoose.Types.ObjectId().toHexString();
  const distantProfileId = new mongoose.Types.ObjectId().toHexString();
  const invalidLocationProfileId = new mongoose.Types.ObjectId().toHexString();
  let orderReadCount = 0;
  let profileReadCount = 0;

  const profiles = [
    {
      _id: new mongoose.Types.ObjectId(nearbyProfileId),
      uid: 'partner-nearby',
      roles: ['delivery_partner'],
      activeForQCommerce: true,
      partnerProfile: {
        status: 'approved',
        categories: ['delivery_logistics'],
        activeForQCommerce: true,
      },
      location: { coordinates: [77.5946, 12.9716] },
    },
    {
      _id: new mongoose.Types.ObjectId(distantProfileId),
      uid: 'partner-distant',
      roles: ['delivery_partner'],
      activeForQCommerce: true,
      partnerProfile: {
        status: 'approved',
        categories: ['delivery_logistics'],
        activeForQCommerce: true,
      },
      location: { coordinates: [77.6946, 12.9716] },
    },
    {
      _id: new mongoose.Types.ObjectId(invalidLocationProfileId),
      uid: 'partner-invalid-location',
      roles: ['delivery_partner'],
      activeForQCommerce: true,
      partnerProfile: {
        status: 'approved',
        categories: ['delivery_logistics'],
        activeForQCommerce: true,
      },
      location: { coordinates: [0, 0] },
    },
  ];

  const fakeConnection = {
    collection(name: string) {
      if (name === 'customerorders') {
        return {
          findOne: async () => {
            orderReadCount += 1;
            return {
              _id: new mongoose.Types.ObjectId(orderId),
              status: 'PAID',
              assignmentStatus: 'pending',
              fulfillmentStatus: 'PENDING_ACCEPT',
              shopCoordinates: [77.5946, 12.9716],
            };
          },
        };
      }
      if (name === 'selleronboardings') {
        return { findOne: async () => null };
      }
      throw new Error(`Unexpected QC collection: ${name}`);
    },
  } as unknown as mongoose.Connection;

  const originalGetQcConnection = QcDatabase.getQcConnection;
  const originalProfileCollection = mongoose.connection.collection;
  QcDatabase.getQcConnection = async () => fakeConnection;
  mongoose.connection.collection = ((name: string) => {
    if (name !== 'profiles') {
      throw new Error(`Unexpected platform collection: ${name}`);
    }
    return {
      find: () => {
        profileReadCount += 1;
        return {
          project: () => ({
            toArray: async () => profiles,
          }),
        };
      },
    };
  }) as unknown as typeof mongoose.connection.collection;

  try {
    const results = await AssignmentService.getQcPartnerEligibilityBatch({
      orderId,
      partners: [
        { partnerUid: 'partner-nearby', partnerProfileId: nearbyProfileId },
        { partnerUid: 'partner-distant', partnerProfileId: distantProfileId },
        { partnerUid: 'partner-invalid-location', partnerProfileId: invalidLocationProfileId },
        { partnerUid: '', partnerProfileId: 'invalid-profile-id' },
      ],
    });

    assert.equal(orderReadCount, 1, 'batch eligibility should load the order once');
    assert.equal(profileReadCount, 1, 'batch eligibility should load profiles once');
    assert.equal(results.length, 4);
    assert.equal(results[0].eligible, true);
    assert.equal(results[1].eligible, false);
    assert.match(results[1].reasons[0], /maximum radius is 3 km/);
    assert.equal(results[2].eligible, false);
    assert.match(results[2].reasons[0], /Partner GPS coordinates are missing or invalid/);
    assert.deepEqual(results[3].reasons, ['Partner identity is incomplete']);
  } finally {
    QcDatabase.getQcConnection = originalGetQcConnection;
    mongoose.connection.collection = originalProfileCollection;
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
