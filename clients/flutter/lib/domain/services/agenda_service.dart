import '../../core/constants/system.dart';
import '../../core/utils/date_uuid.dart';
import '../../data/models/node.dart';
import '../../data/repositories/node_repository.dart';
import 'occurrence_service.dart';
import 'recurrence_rr5.dart' as rr5;

class AgendaOccurrence {
  const AgendaOccurrence({
    required this.node,
    required this.iso,
    required this.completed,
    this.time,
    this.endTime,
  });

  final Node node;
  final String iso;
  final bool completed;
  final String? time;
  final String? endTime;
}

class AgendaDay {
  const AgendaDay(this.iso, this.occurrences);

  final String iso;
  final List<AgendaOccurrence> occurrences;
}

class AgendaService {
  AgendaService(this._repo);

  final NodeRepository _repo;

  Future<List<AgendaDay>> load({
    required DateTime from,
    required DateTime to,
  }) async {
    final fromIso = rr5.recurrenceIsoDate(from);
    final toIso = rr5.recurrenceIsoDate(to);
    final occurrences = <AgendaOccurrence>[];
    final nodes = <String, Node>{};
    for (final classId in [SystemClassUuids.event, SystemClassUuids.task]) {
      for (final node in await _repo.fetchClassMembersClosure(classId)) {
        if (!node.isClass && !node.isDeleted && !node.isArchived) {
          nodes[node.uuid] = node;
        }
      }
    }
    for (final node in nodes.values) {
      final rows = await _repo.fetchEffectiveProperties(node.uuid);
      final schemaId = node.isTask
          ? SystemPropertyUuids.taskScheduled
          : SystemPropertyUuids.eventDate;
      final dateRow = rows
          .where(
            (row) =>
                row.propertySchemaId == schemaId && row.source == 'authored',
          )
          .firstOrNull;
      if (dateRow == null) continue;
      final repeatRow = rows
          .where(
            (row) =>
                row.propertySchemaId == SystemPropertyUuids.repeat &&
                row.source == 'authored',
          )
          .firstOrNull;
      final completed = repeatRow == null
          ? const <String>[]
          : rr5.completedOccurrencesOf(repeatRow.metadata);
      final series = await OccurrenceService(_repo).recurrenceOf(node.uuid);
      if (series != null) {
        for (final iso in rr5.occurrenceIsosOf(series, fromIso, toIso)) {
          final time = _timeOf(dateRow.value, start: true);
          occurrences.add(
            AgendaOccurrence(
              node: node,
              iso: iso,
              completed: completed.contains(iso),
              time: time,
              endTime: _timeOf(dateRow.value, start: false),
            ),
          );
        }
      } else {
        for (final iso in _plainDates(dateRow.value, fromIso, toIso)) {
          final closed =
              node.isTask &&
              node.properties[SystemPropertyUuids.taskStatus] is String &&
              TaskStatuses.closed.contains(
                node.properties[SystemPropertyUuids.taskStatus],
              );
          occurrences.add(
            AgendaOccurrence(
              node: node,
              iso: iso,
              completed: closed || completed.contains(iso),
              time: _timeOf(dateRow.value, start: true),
              endTime: _timeOf(dateRow.value, start: false),
            ),
          );
        }
      }
    }
    occurrences.sort((a, b) {
      final day = a.iso.compareTo(b.iso);
      if (day != 0) return day;
      final time = (a.time ?? '').compareTo(b.time ?? '');
      if (time != 0) return time;
      final title = a.node.displayName.toLowerCase().compareTo(
        b.node.displayName.toLowerCase(),
      );
      return title != 0 ? title : a.node.uuid.compareTo(b.node.uuid);
    });
    final days = <String, List<AgendaOccurrence>>{};
    for (final occurrence in occurrences) {
      (days[occurrence.iso] ??= []).add(occurrence);
    }
    return [
      for (final entry in days.entries) AgendaDay(entry.key, entry.value),
    ];
  }

  List<String> _plainDates(dynamic value, String fromIso, String toIso) {
    if (value is! Map) return const [];
    final start = value['start'] is Map ? value['start'] as Map : value;
    final startId = start['nodeId'];
    if (startId is! String) return const [];
    final startDate = journalDateFromUuid(startId);
    if (startDate == null) return const [];
    final end = value['end'];
    final endId = end is Map ? end['nodeId'] : null;
    final endDate = endId is String ? journalDateFromUuid(endId) : startDate;
    if (endDate == null) return const [];
    final first = startDate.isBefore(fromDate(fromIso))
        ? fromDate(fromIso)
        : startDate;
    final last = endDate.isAfter(fromDate(toIso)) ? fromDate(toIso) : endDate;
    if (first.isAfter(last)) return const [];
    return [
      for (
        var day = first;
        !day.isAfter(last);
        day = day.add(const Duration(days: 1))
      )
        rr5.recurrenceIsoDate(day),
    ];
  }

  DateTime fromDate(String iso) => DateTime.parse(iso);

  String? _timeOf(dynamic value, {required bool start}) {
    if (value is! Map) return null;
    final slot = start && value['start'] is Map
        ? value['start'] as Map
        : !start && value['end'] is Map
        ? value['end'] as Map
        : start
        ? value
        : null;
    if (slot == null) return null;
    final time = slot['time'];
    return time is String && time.isNotEmpty ? time : null;
  }
}
