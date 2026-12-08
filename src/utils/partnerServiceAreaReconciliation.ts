import { hasPartnerJourneyStarted } from './partnerCancellationPolicy';

type AssignedPartnerTaskState = {
  status?: unknown;
  executionPhase?: unknown;
  onTheWayAt?: unknown;
  arrivedAt?: unknown;
  journeyStarted?: unknown;
  startedAt?: unknown;
  inProgressAt?: unknown;
  completedAt?: unknown;
};

export function shouldUnassignForServiceAreaChange(
  task: AssignedPartnerTaskState,
  matchesCurrentServiceArea: boolean,
): boolean {
  return (
    String(task.status || '').toLowerCase() === 'assigned' &&
    !hasPartnerJourneyStarted(task) &&
    !matchesCurrentServiceArea
  );
}
