import '../../core/constants/system.dart';
import '../../core/utils/date_uuid.dart';
import '../../data/repositories/node_repository.dart';
import 'recurrence_rr5.dart' as rr5;

enum OccurrenceScope { one, following, all }

enum OccurrenceDeleteResult { excluded, truncated, deleted }

class OccurrenceService {
  const OccurrenceService(this._repo);

  final NodeRepository _repo;

  Future<rr5.RRuleSeries?> recurrenceOf(String nodeId) async {
    final context = await _contextOf(nodeId);
    return context?.series;
  }

  Future<OccurrenceDeleteResult> delete(
    String nodeId,
    String iso,
    OccurrenceScope scope,
  ) async {
    final context = await _contextOf(nodeId);
    if (context == null || scope == OccurrenceScope.all) {
      await _repo.deleteNode(nodeId);
      return OccurrenceDeleteResult.deleted;
    }
    if (scope == OccurrenceScope.one) {
      await _writeMetadata(
        nodeId,
        context,
        rr5.withExdate(context.metadata, iso),
      );
      return OccurrenceDeleteResult.excluded;
    }
    final previous = _previousOccurrenceBefore(context.series, iso);
    if (previous == null) {
      await _repo.deleteNode(nodeId);
      return OccurrenceDeleteResult.deleted;
    }
    await _writeMetadata(
      nodeId,
      context,
      rr5.withRecurrenceUntil(context.metadata, previous),
    );
    return OccurrenceDeleteResult.truncated;
  }

  Future<void> _writeMetadata(
    String nodeId,
    _OccurrenceContext context,
    Map<String, dynamic> metadata,
  ) async {
    await _repo.syncService!.setPropertyValue(
      objectId: nodeId,
      propertySchemaId: SystemPropertyUuids.repeat,
      value: context.value,
      idx: context.index,
      metadata: metadata,
    );
  }

  Future<_OccurrenceContext?> _contextOf(String nodeId) async {
    final node = await _repo.getCachedNode(nodeId);
    if (node == null) return null;
    final rows = await _repo.fetchEffectiveProperties(nodeId);
    final repeat = rows
        .where(
          (row) =>
              row.propertySchemaId == SystemPropertyUuids.repeat &&
              row.source == 'authored',
        )
        .firstOrNull;
    if (repeat == null) return null;
    final text = await _repo.resolveRepeatText(repeat.value);
    if (text == null) return null;
    final schemaId = node.isTask
        ? SystemPropertyUuids.taskScheduled
        : SystemPropertyUuids.eventDate;
    final dateRow = rows
        .where(
          (row) =>
              row.propertySchemaId == schemaId && row.source == 'authored',
        )
        .firstOrNull;
    final value = dateRow?.value;
    if (value is! Map || value['nodeId'] is! String) return null;
    final date = journalDateFromUuid(value['nodeId'] as String);
    if (date == null) return null;
    final series = rr5.RRuleSeries(
      rule: rr5.RRule.parse(text),
      anchorIso: rr5.recurrenceIsoDate(date),
      exdates: rr5.exdatesOf(repeat.metadata),
      until: rr5.recurrenceUntilOf(repeat.metadata),
    );
    return _OccurrenceContext(
      series,
      repeat.value,
      repeat.metadata,
      repeat.idx,
    );
  }

  String? _previousOccurrenceBefore(rr5.RRuleSeries series, String iso) {
    if (series.anchorIso.compareTo(iso) >= 0) return null;
    final from = _probeWindowStart(series, iso);
    final previousDay = DateTime.parse(iso).subtract(const Duration(days: 1));
    final occurrences = rr5.occurrenceIsosOf(
      series,
      from,
      rr5.recurrenceIsoDate(previousDay),
    );
    return occurrences.isEmpty ? null : occurrences.last;
  }

  String _probeWindowStart(rr5.RRuleSeries series, String iso) {
    final date = DateTime.parse(iso);
    final interval = series.rule.interval;
    final shifted = switch (series.rule.frequency) {
      rr5.RRuleFrequency.daily => date.subtract(
        Duration(days: interval + 1),
      ),
      rr5.RRuleFrequency.weekly => date.subtract(
        Duration(days: interval * 7 + 1),
      ),
      rr5.RRuleFrequency.monthly => DateTime(
        date.year,
        date.month - interval - 1,
        date.day.clamp(1, 28),
      ),
      rr5.RRuleFrequency.yearly => DateTime(
        date.year - interval - 1,
        date.month,
        date.day.clamp(1, 28),
      ),
    };
    return rr5.recurrenceIsoDate(shifted);
  }
}

class _OccurrenceContext {
  const _OccurrenceContext(this.series, this.value, this.metadata, this.index);

  final rr5.RRuleSeries series;
  final dynamic value;
  final dynamic metadata;
  final int index;
}
