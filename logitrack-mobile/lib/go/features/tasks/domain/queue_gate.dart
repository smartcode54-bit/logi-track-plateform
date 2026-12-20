import 'driver_task.dart';

/// Whether [t] holds back the tasks after it in the queue (spec mobile-go-core-loop R11; the port of
/// `taskBlocksSuccessorInQueue`, task_repository.dart:79-98, on the canonical statuses). Completed and cancelled
/// tasks never block; a checked-in task whose trip is delivered does not either; pending, assigned, in transit,
/// an undelivered check-in and unknown statuses do. The server enforces the same gate (409 queue_blocked, R22).
bool taskBlocksSuccessor(DriverTask t) {
  switch (t.status) {
    case TaskStatus.completed:
    case TaskStatus.cancelled:
      return false;
    case TaskStatus.checkedIn:
      return !(t.trip?.delivered ?? false);
    case TaskStatus.pending:
    case TaskStatus.assigned:
    case TaskStatus.inTransit:
    case TaskStatus.unknown:
      return true;
  }
}

/// Whether [t] is actively in progress (already checked in without a delivered trip, or in transit).
/// An active task always blocks checking in to any other task, even if a newly assigned task
/// has an earlier `actual_pickup_at` and sorts ahead of it in the queue.
bool isTaskActivelyOngoing(DriverTask t) {
  switch (t.status) {
    case TaskStatus.inTransit:
      return true;
    case TaskStatus.checkedIn:
      return !(t.trip?.delivered ?? false);
    case TaskStatus.pending:
    case TaskStatus.assigned:
    case TaskStatus.completed:
    case TaskStatus.cancelled:
    case TaskStatus.unknown:
      return false;
  }
}

/// Returns the task in [ordered] that blocks [task] from checking in,
/// or `null` if [task] is eligible (or missing from [ordered]):
/// 1. Any other task actively in progress (`checkedIn` without a delivered trip, or `inTransit`)
///    always blocks checking in to another task, regardless of queue position.
/// 2. Otherwise, the first earlier task in [ordered] that blocks its successor.
DriverTask? blockingTaskForCheckIn(DriverTask task, List<DriverTask> ordered) {
  final idx = ordered.indexWhere((x) => x.id == task.id);
  if (idx < 0) return null;
  for (final other in ordered) {
    if (other.id != task.id && isTaskActivelyOngoing(other)) {
      return other;
    }
  }
  for (var i = 0; i < idx; i++) {
    if (taskBlocksSuccessor(ordered[i])) return ordered[i];
  }
  return null;
}

/// Whether [task] may be checked in given the queue [ordered] as the server sent it (ADR 0028 order): no task before
/// it blocks. A task missing from the queue is not eligible.
bool isQueueEligibleForCheckIn(DriverTask task, List<DriverTask> ordered) {
  final idx = ordered.indexWhere((x) => x.id == task.id);
  if (idx < 0) return false;
  return blockingTaskForCheckIn(task, ordered) == null;
}
