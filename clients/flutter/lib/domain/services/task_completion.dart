import 'package:flutter/services.dart';

import '../../core/constants/system.dart';
import '../../data/models/node.dart';
import '../../data/models/property.dart';
import '../../data/repositories/node_repository.dart';
import '../../native/reminder_service.dart';
import './recurrence_expansion.dart';
import './recurrence_rr5.dart' as rr5;
import './task_dates.dart';

/// The failure surfaces the toggle can hit — callers render the message.
class TaskToggleException implements Exception {
  const TaskToggleException(this.message);

  final String message;

  @override
  String toString() => message;
}

/// The outcome of a completion toggle.
class TaskToggleResult {
  const TaskToggleResult({required this.closed});

  /// Whether the task is closed after the toggle.
  final bool closed;
}

/// The task completion toggle, shared by the Tasks hub and the Home Today
/// section: flips the task Status option (Pending ⇄ Done by name), records
/// or retracts the completion row, and keeps the local reminders honest.
/// Extracted from the tasks screen so Home's inline checkbox rides the
/// exact same write path — one behavior, two surfaces.
class TaskCompletionService {
  const TaskCompletionService();

  static const _closedStatuses = TaskStatuses.closed;

  Future<TaskToggleResult> toggle(
    NodeRepository repo,
    String taskUuid,
  ) async {
    HapticFeedback.selectionClick();
    final properties = await repo.fetchNodeProperties(taskUuid);
    final statusValue = properties.cast<NodePropertyValue?>().firstWhere(
          (p) => p?.property.uuid == SystemPropertyUuids.taskStatus,
          orElse: () => null,
        );
    if (statusValue == null) {
      throw const TaskToggleException('Task status property not found');
    }

    var statusProperty = statusValue.property;
    if (statusProperty.options.isEmpty) {
      final available = await repo.fetchAvailableProperties(taskUuid);
      for (final p in available) {
        if (p.uuid == statusProperty.uuid) {
          statusProperty = p;
          break;
        }
      }
    }
    if (statusProperty.options.isEmpty) {
      throw const TaskToggleException('Task status options not found');
    }

    final currentOption = statusValue.values.isNotEmpty
        ? _currentOption(statusValue.values.first, statusProperty.options)
        : null;
    final isClosed =
        currentOption != null && _closedStatuses.contains(currentOption.name);
    final targetName = isClosed ? 'Pending' : 'Done';
    final targetOption = statusProperty.options.firstWhere(
      (o) => o.name == targetName,
      orElse: () => throw StateError('Option "$targetName" not found'),
    );

    await repo.setNodeProperty(taskUuid, statusProperty.uuid, targetOption.uuid);

    final closed = _closedStatuses.contains(targetOption.name);
    if (closed) {
      await repo.recordTaskCompletion(taskUuid);
    } else {
      final completionId =
          await repo.getMostRecentTaskCompletionId(taskUuid);
      if (completionId != null) {
        await repo.deleteTaskCompletion(taskUuid, completionId);
      }
    }
    return TaskToggleResult(closed: closed);
  }

  /// After a toggle: recurring tasks roll to their next occurrence; plain
  /// tasks cancel. Open tasks schedule when they carry a reminder date.
  /// Takes the task NODE — the reminder rule reads its raw properties map,
  /// exactly the shape the tasks screen always used.
  Future<void> reconcileReminders(
    NodeRepository repo,
    Node task,
    bool closed,
  ) async {
    if (closed) {
      await _rescheduleAfterCompletion(repo, task);
    } else {
      await scheduleIfOpen(repo, task);
    }
  }

  Future<void> _rescheduleAfterCompletion(
    NodeRepository repo,
    Node task,
  ) async {
    final taskUuid = task.uuid;
    final displayName = task.displayName;
    final ruleJson = await repo.getTaskRecurrence(taskUuid);
    final rule = ruleJson == null ? null : RecurrenceRule.fromJson(ruleJson);
    if (rule == null || !rule.active) {
      await ReminderService.instance.cancelTaskReminder(taskUuid);
      return;
    }

    final due = taskReminderDate(task.properties) ?? DateTime.now();
    // Skip occurrences that are already in the past (e.g. completing an
    // overdue task) so the reminder fires in the future.
    var seed = nextOccurrence(rule, due);
    final now = DateTime.now();
    while (seed != null && seed.isBefore(now)) {
      seed = nextOccurrence(rule, seed);
    }

    final completedCount = await repo.getTaskCompletionCount(taskUuid);
    if (seed == null || hasEnded(rule, completedCount, seed)) {
      await ReminderService.instance.cancelTaskReminder(taskUuid);
      return;
    }

    final occurrences = occurrenceSeries(
      rule,
      seed,
      count: ReminderService.maxOccurrenceReminders,
      completedCount: completedCount,
    );
    await ReminderService.instance.scheduleRecurringTaskReminders(
      taskUuid,
      displayName,
      occurrences,
    );
  }

  Future<void> scheduleIfOpen(NodeRepository repo, Node task) async {
    final taskUuid = task.uuid;
    final displayName = task.displayName;
    final due = taskReminderDate(task.properties);
    if (due == null) return;

    // Only schedule for tasks that are not already closed.
    final properties = await repo.fetchNodeProperties(taskUuid);
    final statusValue = properties.cast<NodePropertyValue?>().firstWhere(
          (p) => p?.property.uuid == SystemPropertyUuids.taskStatus,
          orElse: () => null,
        );
    if (statusValue != null) {
      final options = statusValue.property.options;
      final currentUuid = statusValue.values.isNotEmpty
          ? _selectionUuid(statusValue.values.first)
          : null;
      final currentOption = options.cast<SelectionOption?>().firstWhere(
            (o) => o?.uuid == currentUuid,
            orElse: () => null,
          );
      if (currentOption != null &&
          _closedStatuses.contains(currentOption.name)) {
        return;
      }
    }

    final repeat = await _repeatSeries(repo, taskUuid, task);
    if (repeat != null) {
      final now = DateTime.now();
      final from = DateTime(now.year, now.month, now.day);
      final isos = rr5.occurrenceIsosOf(
        repeat,
        rr5.recurrenceIsoDate(from),
        rr5.recurrenceIsoDate(from.add(const Duration(days: 3660))),
        cap: ReminderService.maxOccurrenceReminders,
      );
      final occurrences = [for (final iso in isos) DateTime.parse(iso)];
      if (occurrences.isEmpty) {
        await ReminderService.instance.cancelTaskReminder(taskUuid);
      } else {
        await ReminderService.instance.scheduleRecurringTaskReminders(
          taskUuid,
          displayName,
          occurrences,
        );
      }
      return;
    }

    final ruleJson = await repo.getTaskRecurrence(taskUuid);
    final rule = ruleJson == null ? null : RecurrenceRule.fromJson(ruleJson);
    if (rule == null || !rule.active) {
      await ReminderService.instance.scheduleTaskReminder(
        taskUuid,
        displayName,
        due,
      );
      return;
    }
    // Recurring: schedule the occurrence series from the driving date.
    final completedCount = await repo.getTaskCompletionCount(taskUuid);
    final occurrences = occurrenceSeries(
      rule,
      due,
      count: ReminderService.maxOccurrenceReminders,
      completedCount: completedCount,
    );
    await ReminderService.instance.scheduleRecurringTaskReminders(
      taskUuid,
      displayName,
      occurrences,
    );
  }

  Future<rr5.RRuleSeries?> _repeatSeries(
    NodeRepository repo,
    String taskUuid,
    Node task,
  ) async {
    final rows = await repo.fetchEffectiveProperties(taskUuid);
    final row = rows
        .where(
          (entry) =>
              entry.propertySchemaId == SystemPropertyUuids.repeat &&
              entry.source == 'authored',
        )
        .firstOrNull;
    if (row == null) return null;
    final text = await repo.resolveRepeatText(row.value);
    if (text == null) return null;
    final scheduled = extractTaskDate(
      task.properties[SystemPropertyUuids.taskScheduled],
    );
    if (scheduled == null) return null;
    return rr5.RRuleSeries(
      rule: rr5.RRule.parse(text),
      anchorIso: rr5.recurrenceIsoDate(scheduled),
      exdates: rr5.exdatesOf(row.metadata),
      until: rr5.recurrenceUntilOf(row.metadata),
    );
  }

  static String? _selectionUuid(dynamic value) {
    return switch (value) {
      {'nodeId': final String id} => id,
      {'optionId': final String id} => id,
      _ => null,
    };
  }

  static SelectionOption? _currentOption(
    dynamic value,
    List<SelectionOption> options,
  ) {
    final uuid = _selectionUuid(value);
    if (uuid == null) return null;
    for (final option in options) {
      if (option.uuid == uuid) return option;
    }
    return null;
  }
}
