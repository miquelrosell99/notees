import 'dart:convert';

import '../../core/constants/system.dart';
import '../../core/utils/date_uuid.dart';
import '../../core/utils/uuid7.dart';
import '../../data/repositories/node_repository.dart';
import '../models/relay/operation_payloads.dart';
import 'recurrence_rr5.dart' as rr5;
import 'undo_journal.dart';

enum OccurrenceScope { one, following, all }

enum OccurrenceDeleteResult { excluded, truncated, deleted }

enum OccurrenceMoveKind { moved, detached, split }

class OccurrenceMoveResult {
  const OccurrenceMoveResult(this.kind, this.nodeId);

  final OccurrenceMoveKind kind;
  final String? nodeId;
}

class OccurrenceService {
  const OccurrenceService(this._repo);

  final NodeRepository _repo;

  Future<rr5.RRuleSeries?> recurrenceOf(String nodeId) async {
    final context = await _contextOf(nodeId);
    return context?.series;
  }

  Future<OccurrenceMoveResult> move(
    String nodeId,
    String fromIso,
    String toIso,
    OccurrenceScope scope,
  ) async {
    final context = await _contextOf(nodeId);
    if (context == null) {
      throw StateError('The node has no recurring driving date');
    }
    await _repo.ensureDateChain(DateTime.parse(toIso));
    if (scope == OccurrenceScope.all) {
      await _moveSeriesDate(nodeId, context, toIso);
      return const OccurrenceMoveResult(OccurrenceMoveKind.moved, null);
    }
    if (scope == OccurrenceScope.one) {
      final exceptionId = await _copyNode(
        nodeId,
        context,
        toIso,
      );
      await _writeMetadata(
        nodeId,
        context,
        rr5.withExdate(context.metadata, fromIso),
      );
      return OccurrenceMoveResult(OccurrenceMoveKind.detached, exceptionId);
    }
    final previous = _previousOccurrenceBefore(context.series, fromIso);
    if (previous == null) {
      await _moveSeriesDate(nodeId, context, toIso);
      return const OccurrenceMoveResult(OccurrenceMoveKind.moved, null);
    }
    final futureExdates = rr5
        .exdatesOf(context.metadata)
        .where((day) => day.compareTo(toIso) >= 0)
        .toList();
    final continuationId = await _copyNode(
      nodeId,
      context,
      toIso,
      repeatValue: context.series.rule.format(),
      repeatMetadata: futureExdates.isEmpty ? null : {'exdates': futureExdates},
    );
    await _writeMetadata(
      nodeId,
      context,
      rr5.withRecurrenceUntil(context.metadata, previous),
    );
    return OccurrenceMoveResult(OccurrenceMoveKind.split, continuationId);
  }

  Future<void> _moveSeriesDate(
    String nodeId,
    _OccurrenceContext context,
    String toIso,
  ) async {
    await _repo.syncService!.setPropertyValue(
      objectId: nodeId,
      propertySchemaId: context.dateSchemaId,
      value: {'nodeId': dayUuidFromIsoDate(toIso)},
      idx: context.dateIndex,
      metadata: context.dateMetadata,
    );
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

  Future<String> _copyNode(
    String nodeId,
    _OccurrenceContext context,
    String toIso, {
    String? repeatValue,
    Map<String, dynamic>? repeatMetadata,
  }) async {
    final node = await _repo.getCachedNode(nodeId);
    if (node == null) throw StateError('Source node not found: $nodeId');
    final id = Uuid7.generate();
    final decoded = jsonDecode(node.name);
    final contentAst = decoded is List
        ? decoded.map((token) => (token as Map).cast<String, dynamic>()).toList()
        : [
            {'type': 'text', 'text': node.displayName},
          ];
    final ops = <UndoOpSpec>[
      UndoOpSpec(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: id,
          parentId: node.parentUuid,
          isEmbedded: node.isEmbedded,
          classIds: node.classesUuid,
          contentAst: contentAst,
        ),
        affectedNodeIds: [id],
      ),
    ];
    for (final row in await _repo.fetchEffectiveProperties(nodeId)) {
      if (row.source != 'authored' ||
          row.propertySchemaId == context.dateSchemaId ||
          row.propertySchemaId == SystemPropertyUuids.repeat) {
        continue;
      }
      ops.add(
        UndoOpSpec(
          opType: 'property.set',
          payload: OperationPayloads.propertySet(
            objectId: id,
            propertySchemaId: row.propertySchemaId,
            value: row.value,
            idx: row.idx,
            metadata: row.metadata is Map<String, dynamic>
                ? row.metadata as Map<String, dynamic>
                : null,
          ),
          affectedNodeIds: [id],
        ),
      );
    }
    if (repeatValue != null) {
      ops.add(
        UndoOpSpec(
          opType: 'property.set',
          payload: OperationPayloads.propertySet(
            objectId: id,
            propertySchemaId: SystemPropertyUuids.repeat,
            value: repeatValue,
            metadata: repeatMetadata,
          ),
          affectedNodeIds: [id],
        ),
      );
    }
    ops.add(
      UndoOpSpec(
        opType: 'property.set',
        payload: OperationPayloads.propertySet(
          objectId: id,
          propertySchemaId: context.dateSchemaId,
          value: {'nodeId': dayUuidFromIsoDate(toIso)},
        ),
        affectedNodeIds: [id],
      ),
    );
    await _repo.syncService!.emitLocalBatch(verb: 'move occurrence', ops: ops);
    return id;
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
      schemaId,
      dateRow!.idx,
      dateRow.metadata,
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
  const _OccurrenceContext(
    this.series,
    this.value,
    this.metadata,
    this.index,
    this.dateSchemaId,
    this.dateIndex,
    this.dateMetadata,
  );

  final rr5.RRuleSeries series;
  final dynamic value;
  final dynamic metadata;
  final int index;
  final String dateSchemaId;
  final int dateIndex;
  final dynamic dateMetadata;
}
