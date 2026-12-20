import '../../core/constants/system.dart';
import '../../data/repositories/node_repository.dart';
import '../models/relay/operation_payloads.dart';
import '../models/source_entry.dart';
import 'sync_v2_service.dart';
import 'undo_journal.dart';

class SourceSettingsService {
  const SourceSettingsService(this._sync);

  final SyncV2Service _sync;

  Future<Map<String, dynamic>> read() async {
    final workspaceId = await _sync.getWorkspaceId();
    if (workspaceId == null) return const {};
    final row = await _sync.cache.workspaceFeatureRow(workspaceId, 'sources');
    return row?.settings ?? const {};
  }

  Future<void> write(Map<String, dynamic> patch) async {
    final current = await read();
    await _sync.emitLocal(
      opType: 'workspace.feature.set',
      payload: OperationPayloads.workspaceFeatureSet(
        feature: 'sources',
        enabled: true,
        settings: {...current, ...patch},
      ),
      affectedNodeIds: const [],
    );
    await _sync.flush();
  }

  Future<void> setTypeActive(String classId, bool active) async {
    await _sync.emitLocal(
      opType: 'object.update',
      payload: OperationPayloads.objectUpdate(
        objectId: classId,
        active: active,
      ),
      affectedNodeIds: [classId],
    );
    await _sync.flush();
  }

  Future<void> ensureReadingTracker() async {
    final specs = <UndoOpSpec>[];
    Future<void> schema(
      String id,
      String name,
      String type, {
      bool? multi,
      List<Map<String, dynamic>>? options,
    }) async {
      if (await _sync.cache.getPropertySchema(id) != null) return;
      specs.add(
        UndoOpSpec(
          opType: 'propertySchema.create',
          payload: OperationPayloads.propertySchemaCreate(
            propertySchemaId: id,
            name: name,
            type: type,
            multi: multi,
            scopeClassIds: const [SystemClassUuids.source],
            datePrecision: type == 'datetime' ? 'day' : null,
            options: options,
          ),
          affectedNodeIds: [id],
        ),
      );
    }

    await schema(
      ReadingTrackerUuids.estado,
      'Estado',
      'select',
      options: const [
        {'id': ReadingTrackerUuids.pendiente, 'label': 'Pendiente'},
        {'id': ReadingTrackerUuids.leyendo, 'label': 'Leyendo'},
        {'id': ReadingTrackerUuids.consumido, 'label': 'Consumido'},
        {'id': ReadingTrackerUuids.abandonado, 'label': 'Abandonado'},
      ],
    );
    await schema(
      ReadingTrackerUuids.primeraLectura,
      'Primera lectura',
      'datetime',
    );
    await schema(
      ReadingTrackerUuids.ultimaLectura,
      'Última lectura',
      'datetime',
    );
    await schema(ReadingTrackerUuids.abandonadoEl, 'Abandonado el', 'datetime');
    for (final schemaId in [
      ReadingTrackerUuids.estado,
      ReadingTrackerUuids.primeraLectura,
      ReadingTrackerUuids.ultimaLectura,
      ReadingTrackerUuids.abandonadoEl,
    ]) {
      specs.add(
        UndoOpSpec(
          opType: 'class.property.set',
          payload: OperationPayloads.classPropertySet(
            classId: SystemClassUuids.source,
            propertySchemaId: schemaId,
            active: true,
            showInNodeRows: schemaId == ReadingTrackerUuids.estado,
          ),
          affectedNodeIds: [SystemClassUuids.source],
        ),
      );
    }
    if (specs.isNotEmpty) {
      await _sync.emitLocalBatch(verb: 'enable reading tracker', ops: specs);
      await _sync.flush();
    }
  }

  String? readingStateOf(SourceEntry source) {
    return switch (source.readingState) {
      ReadingTrackerUuids.pendiente => 'pendiente',
      ReadingTrackerUuids.leyendo => 'leyendo',
      ReadingTrackerUuids.consumido => 'consumido',
      ReadingTrackerUuids.abandonado => 'abandonado',
      _ => null,
    };
  }

  Future<void> setReadingState(SourceEntry source, String state) async {
    final rows = await _sync.cache.getEffectiveProperties(source.id);
    bool held(String schemaId) => rows.any(
      (row) =>
          row.propertySchemaId == schemaId &&
          row.source == 'authored' &&
          row.value != null &&
          row.value != '',
    );
    final optionId = switch (state) {
      'pendiente' => ReadingTrackerUuids.pendiente,
      'leyendo' => ReadingTrackerUuids.leyendo,
      'consumido' => ReadingTrackerUuids.consumido,
      'abandonado' => ReadingTrackerUuids.abandonado,
      _ => throw ArgumentError.value(state, 'state'),
    };
    await _sync.setPropertyValue(
      objectId: source.id,
      propertySchemaId: ReadingTrackerUuids.estado,
      value: optionId,
    );
    if (state == 'pendiente' || state == 'leyendo') {
      if (held(ReadingTrackerUuids.abandonadoEl)) {
        await _sync.unsetPropertyValue(
          objectId: source.id,
          propertySchemaId: ReadingTrackerUuids.abandonadoEl,
        );
      }
      return;
    }
    final repo = NodeRepository(dio: _sync.dio, syncService: _sync);
    final chain = await repo.ensureDateChain(DateTime.now());
    await _sync.setPropertyValue(
      objectId: source.id,
      propertySchemaId: state == 'consumido'
          ? ReadingTrackerUuids.ultimaLectura
          : ReadingTrackerUuids.abandonadoEl,
      value: {'nodeId': chain.day},
    );
    if (state == 'consumido' && !held(ReadingTrackerUuids.primeraLectura)) {
      await _sync.setPropertyValue(
        objectId: source.id,
        propertySchemaId: ReadingTrackerUuids.primeraLectura,
        value: {'nodeId': chain.day},
      );
    }
    await _sync.flush();
  }
}
