import assert from 'node:assert/strict';
import test from 'node:test';
import Assignment from '../models/Assignment';
import AssignmentLog from '../models/AssignmentLog';
import BookingItem from '../models/BookingItem';
import Task from '../models/Task';
import TaskApplication from '../models/TaskApplication';
import { InAppNotificationClient } from '../clients/InAppNotificationClient';
import { NotificationClient } from '../services/NotificationClient';
import { AssignmentService } from '../services/AssignmentService';

test('unassign notifications target the old helper with partner role', async () => {
  const task = {
    _id: 'task-id',
    title: 'Deep home cleaning',
    assigneeUid: 'old-helper-uid',
    requesterUid: undefined,
    acceptedApplicationId: undefined,
    save: async () => undefined,
    toObject: () => ({}),
  };
  const pushes: any[] = [];
  const inApp: any[] = [];

  const originals = {
    taskFindById: Task.findById,
    assignmentFindOne: Assignment.findOne,
    assignmentUpdateMany: Assignment.updateMany,
    assignmentLogCreate: AssignmentLog.create,
    taskApplicationUpdate: TaskApplication.findByIdAndUpdate,
    bookingItemFindOne: BookingItem.findOne,
    pushSend: NotificationClient.send,
    inAppSend: InAppNotificationClient.send,
  };

  try {
    (Task as any).findById = async () => task;
    (Assignment as any).findOne = async () => null;
    (Assignment as any).updateMany = async () => undefined;
    (AssignmentLog as any).create = async () => undefined;
    (TaskApplication as any).findByIdAndUpdate = async () => undefined;
    (BookingItem as any).findOne = () => ({ lean: async () => null });
    (NotificationClient as any).send = async (payload: unknown) => pushes.push(payload);
    (InAppNotificationClient as any).send = async (payload: unknown) => inApp.push(payload);

    await AssignmentService.unassignHelper({
      taskId: 'task-id',
      unassignedByUid: 'ops-uid',
    });

    assert.equal(pushes.length, 1);
    assert.deepEqual(pushes[0].recipients, ['old-helper-uid']);
    assert.equal(pushes[0].recipientRole, 'partner');
    assert.equal(pushes[0].data.recipientRole, 'partner');
    assert.deepEqual(inApp[0].data, {
      taskId: 'task-id',
      action: 'unassigned',
      recipientRole: 'partner',
    });
  } finally {
    (Task as any).findById = originals.taskFindById;
    (Assignment as any).findOne = originals.assignmentFindOne;
    (Assignment as any).updateMany = originals.assignmentUpdateMany;
    (AssignmentLog as any).create = originals.assignmentLogCreate;
    (TaskApplication as any).findByIdAndUpdate = originals.taskApplicationUpdate;
    (BookingItem as any).findOne = originals.bookingItemFindOne;
    (NotificationClient as any).send = originals.pushSend;
    (InAppNotificationClient as any).send = originals.inAppSend;
  }
});
