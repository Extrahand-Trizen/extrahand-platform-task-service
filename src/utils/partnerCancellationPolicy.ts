type PartnerCancellationJourneyState = {
  executionPhase?: unknown;
  onTheWayAt?: unknown;
  arrivedAt?: unknown;
  journeyStarted?: unknown;
  startedAt?: unknown;
  inProgressAt?: unknown;
  completedAt?: unknown;
};

export function hasPartnerJourneyStarted(value: unknown): boolean {
  const task =
    value && typeof value === 'object'
      ? (value as PartnerCancellationJourneyState)
      : {};
  const phase = String(task.executionPhase || '').trim().toLowerCase();
  return (
    phase === 'on_the_way' ||
    phase === 'arrived' ||
    phase === 'started' ||
    phase === 'in_progress' ||
    phase === 'completed' ||
    Boolean(
      task.onTheWayAt ||
      task.arrivedAt ||
      task.journeyStarted ||
      task.startedAt ||
      task.inProgressAt ||
      task.completedAt
    )
  );
}
