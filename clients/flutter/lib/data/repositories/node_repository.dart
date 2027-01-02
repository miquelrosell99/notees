import 'dart:convert';

import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart';
import 'package:uuid/uuid.dart';

import '../../core/constants/system.dart';
import '../../core/utils/ast_builder.dart';
import '../../core/utils/date_uuid.dart';
import '../../core/utils/uuid7.dart';
import '../../domain/models/relay/operation_payloads.dart';
import '../../domain/models/relay/property_value_shapes.dart';
import '../../domain/models/relay/store_errors.dart';
import '../../domain/models/search_filters.dart';
import '../../domain/services/srs.dart';
import '../../domain/services/sync_v2_service.dart';
import '../../domain/services/board_rank.dart';
import '../../domain/services/table_grid.dart';
import '../../domain/services/undo_journal.dart';
import '../../domain/services/template_service.dart';
import './node_cache_repository.dart';
import '../models/breadcrumb_item.dart';
import '../models/class_extender.dart';
import '../models/linked_reference.dart';
import '../models/node.dart';
import '../models/page_content.dart';
import '../models/property.dart';

/// Sentinel distinguishing an omitted [NodeRepository.updateNode] `color`
/// argument from an explicit `null`: a color clear rides the wire
/// as `"color": null`, while an omitted argument writes nothing at all.
const Object _undefinedColor = Object();

class NodeRepository {
  NodeRepository({required this.dio, this.syncService});

  final Dio dio;
  final SyncV2Service? syncService;

  NodeCacheRepository? get _cache => syncService?.cache;

  void _requireCache() {
    if (_cache == null) {
      throw StateError('Local cache not available');
    }
  }

  Future<List<Node>> fetchRecentPages({int limit = 10}) async {
    _requireCache();
    return _cache!.getRecentPages(limit: limit);
  }

  Future<List<Node>> fetchFavorites({int limit = 50}) async {
    _requireCache();
    final workspaceId = await syncService!.getWorkspaceId();
    if (workspaceId == null) return const [];
    return _cache!.getFavorites(
      workspaceId,
      limit: limit,
      actorId: syncService!.hasUserActor ? syncService!.actorId : null,
    );
  }

  Future<List<String>> fetchFavoriteUuids() async {
    _requireCache();
    final workspaceId = await syncService!.getWorkspaceId();
    if (workspaceId == null) return const [];
    return _cache!.getFavoriteUuids(
      workspaceId,
      actorId: syncService!.hasUserActor ? syncService!.actorId : null,
    );
  }

  Future<void> addFavorite(String nodeUuid) async {
    _requireCache();
    final workspaceId = await syncService!.getWorkspaceId();
    if (workspaceId != null) {
      await _cache!.addFavorite(
        workspaceId,
        nodeUuid,
        actorId: syncService!.actorId,
      );
    }
    await syncService!.enqueue(type: 'add_favorite', nodeUuid: nodeUuid);
    await syncService!.flush();
  }

  Future<void> removeFavorite(String nodeUuid) async {
    _requireCache();
    final workspaceId = await syncService!.getWorkspaceId();
    if (workspaceId != null) {
      await _cache!.removeFavorite(
        workspaceId,
        nodeUuid,
        actorId: syncService!.actorId,
      );
    }
    await syncService!.enqueue(type: 'remove_favorite', nodeUuid: nodeUuid);
    await syncService!.flush();
  }

  Future<void> reorderFavorites(int fromIndex, int toIndex) async {
    _requireCache();
    final workspaceId = await syncService!.getWorkspaceId();
    if (workspaceId == null) {
      return;
    }
    final uuids = await _cache!.getFavoriteUuids(
      workspaceId,
      actorId: syncService!.hasUserActor ? syncService!.actorId : null,
    );
    if (fromIndex < 0 ||
        fromIndex >= uuids.length ||
        toIndex < 0 ||
        toIndex >= uuids.length) {
      return;
    }
    final moved = uuids.removeAt(fromIndex);
    uuids.insert(toIndex, moved);
    await _cache!.reorderFavorites(
      workspaceId,
      uuids,
      actorId: syncService!.actorId,
    );
    await syncService!.enqueue(
      type: 'reorder_favorites',
      nodeUuid: '',
      favoriteNodeUuids: uuids,
    );
    await syncService!.flush();
  }

  Future<List<Node>> fetchRootPages() async {
    _requireCache();
    return _cache!.getRootPages();
  }

  /// Nodes shared with the current actor; empty when no authenticated user
  /// is wired into sync.
  Future<List<Node>> fetchSharedWithMe({int limit = 50}) async {
    _requireCache();
    final workspaceId = await syncService!.getWorkspaceId();
    if (workspaceId == null || !syncService!.hasUserActor) return const [];
    return _cache!.getSharedWithMe(
      workspaceId,
      syncService!.actorId,
      limit: limit,
    );
  }

  Future<List<Node>> searchNodes(String query, {int limit = 20}) async {
    _requireCache();
    return _cache!.searchNodes(query, limit: limit);
  }

  Future<Node> fetchNode(String uuid) async {
    _requireCache();
    var node = await _cache!.getByUuid(uuid);
    if (node == null) {
      // The node may have been created on another device. Pull the latest
      // relay operations and try again before giving up.
      try {
        await syncService?.pull().timeout(
          const Duration(seconds: 10),
          onTimeout: () {},
        );
      } catch (e) {
        debugPrint('[fetchNode] pull failed for $uuid: $e');
      }
      node = await _cache!.getByUuid(uuid);
    }
    if (node == null) throw StateError('Node not found in local cache: $uuid');
    return node;
  }

  Future<Node> fetchNodeByUuid(String uuid) async {
    _requireCache();
    var node = await _cache!.getByUuid(uuid);
    if (node == null) {
      try {
        await syncService?.pull().timeout(
          const Duration(seconds: 10),
          onTimeout: () {},
        );
      } catch (e) {
        debugPrint('[fetchNodeByUuid] pull failed for $uuid: $e');
      }
      node = await _cache!.getByUuid(uuid);
    }
    if (node == null) throw StateError('Node not found in local cache: $uuid');
    return node;
  }

  Future<List<Node>> fetchNodesByUuids(List<String> uuids) async {
    _requireCache();
    return _cache!.getByUuids(uuids);
  }

  /// Every live PAGE whose alias-terminal is [uuid] (the aliases listing
  /// behind the title-row affordance): the store's recursive
  /// `aliasNodeIdsOf` read, mapped to nodes and filtered to pages — the
  /// render-state restriction (a non-page carrier never acts as an alias,
  /// exactly like the web's rendersWithDocumentChrome filter).
  Future<List<Node>> fetchAliasNodesOf(String uuid) async {
    _requireCache();
    final ids = await _cache!.aliasNodeIdsOf(uuid);
    if (ids.isEmpty) return const [];
    final nodes = await _cache!.getByUuids(ids);
    return nodes.where((n) => n.isPage).toList();
  }

  /// The node-alias write: point [uuid]'s `aliasedNodeId` at [aliasedNodeId]
  /// (the main page) or clear it with `null` — a single object.update op
  /// through the sync service (applied locally, pushed on the next flush).
  Future<void> setAliasedNodeId(String uuid, String? aliasedNodeId) async {
    _requireCache();
    await syncService!.setAliasedNode(
      objectId: uuid,
      aliasedNodeId: aliasedNodeId,
    );
  }

  Future<List<BreadcrumbItem>> fetchBreadcrumbs(String uuid) async {
    _requireCache();
    final uuids = await _cache!.getBreadcrumbs(uuid);
    final nodes = await _cache!.getByUuids(uuids);
    return nodes
        .map(
          (n) => BreadcrumbItem(
            uuid: n.uuid,
            name: n.name,
            displayName: n.displayName,
            icon: n.icon,
            isPage: n.isPage,
            classesUuid: n.classesUuid,
          ),
        )
        .toList();
  }

  Future<PageContent> fetchPageContent(String uuid) async {
    _requireCache();
    try {
      return await _cache!.getPageContent(uuid);
    } on StateError {
      // Page may exist on the server but not in the local cache yet.
      try {
        await syncService?.pull().timeout(
          const Duration(seconds: 10),
          onTimeout: () {},
        );
      } catch (e) {
        debugPrint('[fetchPageContent] pull failed for $uuid: $e');
      }
      return _cache!.getPageContent(uuid);
    }
  }

  /// The Home agenda's dated-items read: active nodes whose [schemaUuid]
  /// value falls on [day] (the cache's calendar-day query).
  Future<List<Node>> fetchNodesWithPropertyDateOn(
    String schemaUuid,
    DateTime day,
  ) async {
    _requireCache();
    return _cache!.nodesWithPropertyDateOn(schemaUuid, day);
  }

  Future<PageContent> fetchInboxContent() async {
    return fetchPageContent(SystemPageUuids.inbox);
  }

  Future<Node> createQuickNote({
    required String name,
    String? icon,
    List<String> additionalTypes = const [],
  }) async {
    _requireCache();
    final nodeUuid = const Uuid().v7();
    final isTask = additionalTypes.contains('task');
    final classUuids = isTask ? [SystemClassUuids.task] : <String>[];
    await syncService!.enqueue(
      type: 'create',
      nodeUuid: nodeUuid,
      contentAst: AstBuilder.parseInline(name),
      isPage: !isTask,
      isTask: isTask,
      classUuids: classUuids,
    );
    await syncService!.flush();
    return Node(
      id: 0,
      uuid: nodeUuid,
      name: AstBuilder.serialize(AstBuilder.parseInline(name)),
      displayName: name,
      icon: icon,
      isPage: !isTask,
      isTask: isTask,
    );
  }

  Future<Node> createInboxBlock({
    required String name,
    bool isTask = false,
    String? color,
    String? parentUuid,
  }) async {
    _requireCache();
    final classUuids = isTask ? [SystemClassUuids.task] : <String>[];
    final targetParent = parentUuid ?? SystemPageUuids.inbox;
    final nodeUuid = const Uuid().v7();
    await syncService!.enqueue(
      type: 'create',
      nodeUuid: nodeUuid,
      contentAst: AstBuilder.parseInline(name),
      parentUuid: targetParent,
      isPage: false,
      isTask: isTask,
      classUuids: classUuids,
      properties: color != null ? {'color': color} : null,
    );
    await syncService!.flush();
    return Node(
      id: 0,
      uuid: nodeUuid,
      name: AstBuilder.serialize(AstBuilder.parseInline(name)),
      displayName: name,
      isPage: false,
      isTask: isTask,
      color: color,
    );
  }

  Future<Node> createComment({
    required String parentUuid,
    required String text,
  }) async {
    _requireCache();
    final trimmed = text.trim();
    if (trimmed.isEmpty) {
      throw ArgumentError.value(text, 'text', 'Comment text is required');
    }
    final nodeUuid = const Uuid().v7();
    await syncService!.enqueue(
      type: 'create',
      nodeUuid: nodeUuid,
      contentAst: AstBuilder.parseInline(trimmed),
      parentUuid: parentUuid,
      isPage: false,
      classUuids: const [SystemClassUuids.comment],
    );
    await syncService!.flush();
    return Node(
      id: 0,
      uuid: nodeUuid,
      name: AstBuilder.serialize(AstBuilder.parseInline(trimmed)),
      displayName: trimmed,
      parentUuid: parentUuid,
      isPage: false,
      isComment: true,
      classesUuid: const [SystemClassUuids.comment],
    );
  }

  Future<void> deleteComment(String uuid) => archiveNode(uuid);

  Future<Node> createTask(String name) async {
    _requireCache();
    final nodeUuid = const Uuid().v7();
    await syncService!.enqueue(
      type: 'create',
      nodeUuid: nodeUuid,
      contentAst: AstBuilder.parseInline(name),
      isTask: true,
      classUuids: [SystemClassUuids.task],
    );
    await syncService!.flush();
    return Node(
      id: 0,
      uuid: nodeUuid,
      name: AstBuilder.serialize(AstBuilder.parseInline(name)),
      displayName: name,
      isTask: true,
    );
  }

  Future<Node> getOrCreateDailyJournal(DateTime date) async {
    _requireCache();
    final formatted =
        '${date.year.toString().padLeft(4, '0')}-'
        '${date.month.toString().padLeft(2, '0')}-'
        '${date.day.toString().padLeft(2, '0')}';

    final nodeUuid = dateToDayUuid(date);
    final cached = await syncService!.getCachedNode(nodeUuid);
    if (cached != null) return cached;
    await syncService!.enqueue(
      type: 'create',
      nodeUuid: nodeUuid,
      contentAst: AstBuilder.parseInline(formatted),
      isDaily: true,
      classUuids: [SystemClassUuids.day],
    );
    // Local-first: the enqueue applied locally; never hold the Home skeleton
    // hostage to a slow or offline push flush.
    await syncService!.flush().timeout(
      const Duration(seconds: 8),
      onTimeout: () => <String>[],
    ).catchError((Object _) => <String>[]);
    return Node(
      id: 0,
      uuid: nodeUuid,
      name: AstBuilder.serialize(AstBuilder.parseInline(formatted)),
      displayName: formatted,
      isDaily: true,
    );
  }

  /// The full year → month → day chain for [date] (the web `ensureDateChain`
  /// port). Ruling 2: the`getOrCreateDailyJournal` seam above
  /// is DAY-ONLY — a day node created without its month would land
  /// parentless (legal at birth, but divergent from the web's chain shape,
  /// and the date-chain nodes are parent-locked so nothing repairs it
  /// later). Every due-date write therefore ensures the whole chain here:
  /// year (workspace root) → month (under the year) → day (under the
  /// month), each created only when missing, at its deterministic chain
  /// parent. Chain nodes carry the compact date label (`YYYYMMDD` et al —
  /// the web `dateNodeLabel`), never a local-formatted string.
  ///
  /// Phase-A divergence (documented, not repaired): the web also RESTORES a
  /// trashed chain node; this client has no restore op, so a trashed chain
  /// node reads as missing and the re-issued create is a membership-only
  /// no-op against the tombstoned row.
  Future<({String year, String month, String day})> ensureDateChain(
    DateTime date,
  ) async {
    _requireCache();
    final year = dateToYearUuid(date);
    final month = dateToMonthUuid(date);
    final day = dateToDayUuid(date);
    final y = date.year.toString().padLeft(4, '0');
    final m = date.month.toString().padLeft(2, '0');
    final d = date.day.toString().padLeft(2, '0');

    if (await syncService!.getCachedNode(year) == null) {
      await syncService!.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: year,
          isEmbedded: false,
          classIds: const [SystemClassUuids.year],
          name: '${y}0000',
        ),
        affectedNodeIds: [year],
      );
    }
    if (await syncService!.getCachedNode(month) == null) {
      await syncService!.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: month,
          isEmbedded: false,
          classIds: const [SystemClassUuids.month],
          parentId: year,
          name: '$y${m}00',
        ),
        affectedNodeIds: [month, year],
      );
    }
    if (await syncService!.getCachedNode(day) == null) {
      await syncService!.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: day,
          isEmbedded: false,
          classIds: const [SystemClassUuids.day],
          parentId: month,
          name: '$y$m$d',
        ),
        affectedNodeIds: [day, month],
      );
    }
    return (year: year, month: month, day: day);
  }

  /// The one-gesture grade write (the web `client.ts reviewCard` parity,
  /// plus the `card.review` append this client folds in — Flutter has no
  /// undo journal, so "append after the property writes" is simply the
  /// order here). One gesture:
  ///
  /// (a) re-read the card's effective rows; every write addresses the
  ///     row's EXISTING idx (default 0 — the taskCycle precedent);
  /// (b) `cardDue` → the full date chain is ensured first (ruling 2, see
  ///     [ensureDateChain]), then the datetime slot `{'nodeId': dayUuid}`;
  /// (c) `cardReps`/`cardInterval` numbers;
  /// (d) sm2 → `cardEase` ONLY; fsrs → `cardDifficulty` + `cardStability`
  ///     ONLY — the inactive algorithm's fields stay byte-for-byte stale
  ///     (the srs.ts mid-deck switch contract; hard-coded branch, never a
  ///     generic write-all);
  /// (e) the `card.review` envelope appends separately — history-only,
  ///     never undone, one sessionId per session.
  ///
  /// Fails loud on a missing card before any write lands.
  Future<void> reviewCard({
    required String cardId,
    required CardSrsState stateAfter,
    required SrsAlgorithm algorithm,
    required String sessionId,
    required CardGrade grade,
    required CardSrsState stateBefore,
    required DateTime reviewedAt,
  }) async {
    _requireCache();
    if (await syncService!.getCachedNode(cardId) == null) {
      throw NodeNotFoundError(
        'reviewCard: card $cardId does not exist',
        'card.review',
      );
    }
    final props = await _cache!.getEffectiveProperties(cardId);
    int idxOf(String schemaId) {
      for (final row in props) {
        if (row.propertySchemaId == schemaId) return row.idx;
      }
      return 0;
    }

    final due = stateAfter.due;
    if (due == null) {
      throw StateError(
        'reviewCard: stateAfter.due is null — the scheduler always sets a due day',
      );
    }
    final chain = await ensureDateChain(DateTime.parse(due));
    await syncService!.setPropertyValue(
      objectId: cardId,
      propertySchemaId: SystemPropertyUuids.cardDue,
      value: {'nodeId': chain.day},
      idx: idxOf(SystemPropertyUuids.cardDue),
    );
    await syncService!.setPropertyValue(
      objectId: cardId,
      propertySchemaId: SystemPropertyUuids.cardReps,
      value: stateAfter.reps,
      idx: idxOf(SystemPropertyUuids.cardReps),
    );
    await syncService!.setPropertyValue(
      objectId: cardId,
      propertySchemaId: SystemPropertyUuids.cardInterval,
      value: stateAfter.interval,
      idx: idxOf(SystemPropertyUuids.cardInterval),
    );
    if (algorithm == SrsAlgorithm.sm2) {
      await syncService!.setPropertyValue(
        objectId: cardId,
        propertySchemaId: SystemPropertyUuids.cardEase,
        value: stateAfter.ease,
        idx: idxOf(SystemPropertyUuids.cardEase),
      );
    } else {
      await syncService!.setPropertyValue(
        objectId: cardId,
        propertySchemaId: SystemPropertyUuids.cardDifficulty,
        value: stateAfter.difficulty,
        idx: idxOf(SystemPropertyUuids.cardDifficulty),
      );
      await syncService!.setPropertyValue(
        objectId: cardId,
        propertySchemaId: SystemPropertyUuids.cardStability,
        value: stateAfter.stability,
        idx: idxOf(SystemPropertyUuids.cardStability),
      );
    }
    await syncService!.emitLocal(
      opType: 'card.review',
      payload: OperationPayloads.cardReview(
        cardId: cardId,
        grade: grade.name,
        algorithm: algorithm.wire,
        stateBefore: stateBefore.toJson(),
        stateAfter: stateAfter.toJson(),
        reviewedAt: reviewedAt.toUtc().toIso8601String(),
        sessionId: sessionId,
      ),
      affectedNodeIds: [cardId],
    );
  }

  Future<List<Node>> fetchTasks({
    bool includeComplete = false,
    int page = 1,
    int pageSize = 50,
  }) async {
    _requireCache();
    return _cache!.getTasks(includeComplete: includeComplete);
  }

  Future<List<Node>> fetchClasses() async {
    _requireCache();
    // If the class cache is empty (e.g. after a fresh install or schema
    // migration), pull from the server first so the snapshot can populate it.
    if (await _cache!.classCacheCount() == 0) {
      try {
        await syncService!.pull();
      } catch (e) {
        debugPrint('[fetchClasses] pull failed: $e');
      }
    }
    return _cache!.getClasses();
  }

  Future<void> setClassExtends(
    String classUuid,
    List<String> parentClassIds,
  ) async {
    _requireCache();
    await syncService!.emitLocal(
      opType: 'class.setExtends',
      payload: OperationPayloads.classSetExtends(
        classId: classUuid,
        parentClassIds: parentClassIds,
      ),
      affectedNodeIds: [classUuid],
    );
    await syncService!.flush();
  }

  Future<List<Node>> fetchClassMembers(String classUuid) async {
    _requireCache();
    return _cache!.getClassMembers(classUuid);
  }

  Future<List<Node>> fetchClassMembersClosure(String classUuid) async {
    _requireCache();
    return _cache!.getClassMembersClosure(classUuid);
  }

  Future<List<ClassExtender>> fetchClassExtenders(String classUuid) async {
    _requireCache();
    return _cache!.getClassExtenders(classUuid);
  }

  Future<({List<ClassBinding> direct, List<ClassBinding> inherited})>
  fetchClassBindingDefinitions(String classUuid) async {
    _requireCache();
    return _cache!.getClassBindingDefinitions(classUuid);
  }

  Future<List<Property>> fetchBindableProperties(String classUuid) async {
    _requireCache();
    return _cache!.getBindableProperties(classUuid);
  }

  Future<Property?> fetchPropertySchema(String propertySchemaId) async {
    _requireCache();
    return _cache!.getPropertySchema(propertySchemaId);
  }

  TemplateService get _templates => TemplateService(
    cache: _cache!,
    emit: (opType, payload, affectedNodeIds) => syncService!.emitLocal(
      opType: opType,
      payload: payload,
      affectedNodeIds: affectedNodeIds,
    ),
  );

  Future<void> _ensureTemplateFamily() async {
    _requireCache();
    await _templates.ensureFamily();
    await syncService!.flush();
  }

  Future<List<TemplateBinding>> fetchTemplateBindings(String classId) async {
    await _ensureTemplateFamily();
    return _templates.listBindings(classId);
  }

  Future<List<Node>> fetchTemplates([String query = '']) async {
    await _ensureTemplateFamily();
    return _templates.listTemplates(query);
  }

  Future<List<String>> extractTemplateVariables(String templateId) async {
    _requireCache();
    return _templates.extractVariables(templateId);
  }

  Future<void> bindTemplate(String classId, String templateId) async {
    _requireCache();
    await _templates.bind(classId, templateId);
    await syncService!.flush();
  }

  Future<void> unbindTemplate(String classId, TemplateBinding binding) async {
    _requireCache();
    await _templates.unbind(classId, binding);
    await syncService!.flush();
  }

  Future<String> instantiateTemplate(
    String templateId, {
    Map<String, String> variables = const {},
    List<String> classIds = const [],
  }) async {
    await _ensureTemplateFamily();
    final objectId = await _templates.instantiateToNewPage(
      templateId,
      variables: variables,
      classIds: classIds,
    );
    await syncService!.flush();
    return objectId;
  }

  Future<TemplateApplyOutcome> applyTemplate(
    String templateId,
    String targetId, {
    Map<String, String> variables = const {},
  }) async {
    await _ensureTemplateFamily();
    final outcome = await _templates.applyToExisting(
      templateId,
      targetId,
      variables: variables,
    );
    await syncService!.flush();
    return outcome;
  }

  Future<String> ensureBoardRankSchema([String? existingId]) async {
    _requireCache();
    if (existingId != null) {
      final existing = await _cache!.getPropertySchema(existingId);
      if (existing != null && existing.type == 'number') return existingId;
    }
    final existing = (await _cache!.getPropertySchemas()).where(
      (schema) => schema.name == 'Board rank' && schema.type == 'number',
    );
    if (existing.isNotEmpty) return existing.first.uuid;
    final created = await createPropertySchema(
      name: 'Board rank',
      type: 'number',
    );
    return created.uuid;
  }

  Future<void> moveBoardCard(List<BoardPropertyWrite> writes) async {
    _requireCache();
    if (writes.isEmpty) return;
    await syncService!.emitLocalBatch(
      verb: 'move card',
      ops: [
        for (final write in writes)
          UndoOpSpec(
            opType: write.unset ? 'property.unset' : 'property.set',
            payload: write.unset
                ? OperationPayloads.propertyUnset(
                    objectId: write.objectId,
                    propertySchemaId: write.schemaId,
                    idx: write.idx,
                  )
                : OperationPayloads.propertySet(
                    objectId: write.objectId,
                    propertySchemaId: write.schemaId,
                    value: write.value,
                    idx: write.idx,
                  ),
            affectedNodeIds: [write.objectId],
          ),
      ],
    );
    await syncService!.flush();
  }

  TableGridService get _tables => TableGridService(
    cache: _cache!,
    emit: (opType, payload, affectedNodeIds) => syncService!.emitLocal(
      opType: opType,
      payload: payload,
      affectedNodeIds: affectedNodeIds,
    ),
  );

  Future<CreatedTable> createTable(
    String parentId, {
    int columnCount = defaultTableColumns,
  }) async {
    _requireCache();
    final table = await _tables.createTable(parentId, columnCount: columnCount);
    await syncService!.flush();
    return table;
  }

  Future<void> addTableRow(String containerId) async {
    _requireCache();
    await _tables.addRow(containerId);
    await syncService!.flush();
  }

  Future<void> addTableColumn(String containerId) async {
    _requireCache();
    await _tables.addColumn(containerId);
    await syncService!.flush();
  }

  Future<void> deleteLastTableRow(String containerId) async {
    _requireCache();
    await _tables.deleteLastRow(containerId);
    await syncService!.flush();
  }

  Future<void> deleteLastTableColumn(String containerId) async {
    _requireCache();
    await _tables.deleteLastColumn(containerId);
    await syncService!.flush();
  }

  Future<void> setClassProperty(
    String classUuid,
    String propertySchemaId, {
    bool? active,
    bool? pinned,
    bool? showInNodeRows,
  }) async {
    _requireCache();
    await syncService!.emitLocal(
      opType: 'class.property.set',
      payload: OperationPayloads.classPropertySet(
        classId: classUuid,
        propertySchemaId: propertySchemaId,
        active: active,
        pinned: pinned,
        showInNodeRows: showInNodeRows,
      ),
      affectedNodeIds: [classUuid],
    );
    await syncService!.flush();
  }

  Future<void> unsetClassProperty(
    String classUuid,
    String propertySchemaId,
  ) async {
    _requireCache();
    await syncService!.emitLocal(
      opType: 'class.property.unset',
      payload: OperationPayloads.classPropertyUnset(
        classId: classUuid,
        propertySchemaId: propertySchemaId,
      ),
      affectedNodeIds: [classUuid],
    );
    await syncService!.flush();
  }

  Future<Node?> findClassByUuid(String uuid) async {
    final classes = await fetchClasses();
    for (final c in classes) {
      if (c.uuid == uuid) return c;
    }
    return null;
  }

  /// Fetches nodes that link to the given node (backlinks with context).
  Future<LinkedReferencesResult> fetchLinkedReferences(
    String uuid, {
    int limit = 50,
  }) async {
    _requireCache();
    return _cache!.getLinkedReferences(uuid);
  }

  Future<List<LinkedReference>> fetchUnlinkedReferences(String uuid) async {
    _requireCache();
    return _cache!.getUnlinkedReferences(uuid);
  }

  Future<int> fetchBacklinkCount(String uuid) async {
    _requireCache();
    return _cache!.getBacklinkCount(uuid);
  }

  Future<int> fetchUnlinkedReferenceCount(String uuid) async {
    _requireCache();
    return _cache!.getUnlinkedReferenceCount(uuid);
  }

  Future<List<Node>> searchWithFilters(SearchFilters filters) async {
    _requireCache();
    return _cache!.searchWithFilters(filters);
  }

  /// Color ([color]) is tri-state: omit it to leave the node's
  /// color untouched, pass a preset token or `#RRGGBB` hex to set it, or
  /// pass an explicit `null` to CLEAR it — the queued `update_color` op
  /// serializes the clear as `"color": null` on the wire, and the outbox
  /// JSON preserves the key through an offline round-trip.
  Future<Node> updateNode(
    String uuid, {
    String? name,
    String? icon,
    Object? color = _undefinedColor,
    List<String>? classes,
    List<String>? tags,
  }) async {
    _requireCache();
    final service = syncService!;

    if (name != null) {
      try {
        final ast = jsonDecode(name) as List<dynamic>;
        await service.enqueue(
          type: 'update_content',
          nodeUuid: uuid,
          contentAst: ast.cast<Map<String, dynamic>>(),
        );
      } catch (_) {
        await service.enqueue(type: 'update_node', nodeUuid: uuid, name: name);
      }
    }

    if (icon != null) {
      await service.enqueue(
        type: 'update_icon',
        nodeUuid: uuid,
        propertyValue: icon,
      );
    }
    // "Absent" is represented by the caller omitting [color] (the sentinel):
    // no op is enqueued and the wire sees no color write. Anything else —
    // token, hex, or an explicit null clear — rides a queued update_color
    // op; the payload builder turns a null propertyValue into an explicit
    // `"color": null`.
    if (!identical(color, _undefinedColor)) {
      await service.enqueue(
        type: 'update_color',
        nodeUuid: uuid,
        propertyValue: color as String?,
      );
    }

    final cached = await _cache!.getByUuid(uuid);
    final currentClasses = cached?.classesUuid ?? const [];
    final currentTags = cached?.tagsUuid ?? const [];

    if (classes != null) {
      final currentSet = currentClasses.toSet();
      final nextSet = classes.toSet();
      for (final added in nextSet.difference(currentSet)) {
        await service.enqueue(
          type: 'add_class',
          nodeUuid: uuid,
          classUuid: added,
        );
      }
      for (final removed in currentSet.difference(nextSet)) {
        await service.enqueue(
          type: 'remove_class',
          nodeUuid: uuid,
          classUuid: removed,
        );
      }
    }

    if (tags != null) {
      final currentSet = currentTags.toSet();
      final nextSet = tags.toSet();
      for (final added in nextSet.difference(currentSet)) {
        await service.enqueue(type: 'add_tag', nodeUuid: uuid, tagUuid: added);
      }
      for (final removed in currentSet.difference(nextSet)) {
        await service.enqueue(
          type: 'remove_tag',
          nodeUuid: uuid,
          tagUuid: removed,
        );
      }
    }

    await service.flush();
    // Return a best-effort local projection.
    return Node(
      id: 0,
      uuid: uuid,
      name: name ?? '',
      displayName: name ?? '',
      icon: icon,
      color: identical(color, _undefinedColor) ? null : color as String?,
    );
  }

  Future<void> archiveNode(String uuid) async {
    _requireCache();
    await syncService!.enqueue(type: 'archive', nodeUuid: uuid);
    await syncService!.flush();
  }

  Future<void> unarchiveNode(String uuid) async {
    _requireCache();
    final node = await _cache?.getByUuid(uuid);
    if (node != null) {
      await _cache!.upsert(node.copyWithIsArchived(false));
    }
    await syncService!.enqueue(type: 'restore', nodeUuid: uuid);
    await syncService!.flush();
  }

  Future<List<Node>> fetchArchived({int page = 1, int pageSize = 50}) async {
    _requireCache();
    return _cache!.getArchived();
  }

  Future<void> moveNode({
    required String nodeUuid,
    String? parentUuid,
    int? position,
  }) async {
    _requireCache();
    await syncService!.enqueue(
      type: 'move',
      nodeUuid: nodeUuid,
      parentUuid: parentUuid,
      newIndex: position,
    );
    await syncService!.flush();
  }

  Future<void> deleteNode(String uuid) async {
    _requireCache();
    await syncService!.emitLocal(
      opType: 'object.delete',
      payload: OperationPayloads.objectDelete(objectId: uuid),
      affectedNodeIds: [uuid],
    );
    await syncService!.flush();
  }

  // === Trash ===

  /// Trashed (restorable) nodes.
  ///
  /// Matches the web's Trash view: "trash" is the archived node set
  /// (`active = 0`). `node.delete` / `node.permanentDelete` are hard deletes
  /// on the server with no recoverable remainder, so archived nodes are the
  /// only entries that can be restored.
  Future<List<Node>> fetchTrash({int page = 1, int pageSize = 50}) async {
    _requireCache();
    return _cache!.getArchived();
  }

  Future<void> restoreNode(String uuid) async {
    _requireCache();
    await syncService!.emitLocal(
      opType: 'object.restore',
      payload: OperationPayloads.objectRestore(objectId: uuid),
      affectedNodeIds: [uuid],
    );
    await syncService!.flush();
  }

  // === Tags ===

  Future<void> addTag(String nodeUuid, String tagUuid) async {
    _requireCache();
    await syncService!.enqueue(
      type: 'add_tag',
      nodeUuid: nodeUuid,
      tagUuid: tagUuid,
    );
    await syncService!.flush();
  }

  Future<void> removeTag(String nodeUuid, String tagUuid) async {
    _requireCache();
    await syncService!.enqueue(
      type: 'remove_tag',
      nodeUuid: nodeUuid,
      tagUuid: tagUuid,
    );
    await syncService!.flush();
  }

  // === Properties ===

  Future<List<Property>> fetchPropertySchemas() async {
    _requireCache();
    return _cache!.getPropertySchemas();
  }

  Future<List<Property>> fetchAvailableProperties(String nodeUuid) async {
    _requireCache();
    return _cache!.getAvailableProperties(nodeUuid);
  }

  Future<List<Property>> fetchAssignableProperties(String nodeUuid) async {
    _requireCache();
    return _cache!.getAssignableProperties(nodeUuid);
  }

  Future<List<NodePropertyValue>> fetchNodeProperties(String nodeUuid) async {
    _requireCache();
    // If property schemas have not been synced yet (e.g. after a fresh install
    // or schema migration), pull first so property names resolve correctly.
    if (await _cache!.propertySchemaCacheCount() == 0) {
      try {
        await syncService?.pull().timeout(
          const Duration(seconds: 10),
          onTimeout: () {},
        );
      } catch (e) {
        debugPrint('[fetchNodeProperties] pull failed for $nodeUuid: $e');
      }
    }
    return _cache!.getNodeProperties(nodeUuid);
  }

  /// Fetches the properties a class applies to its nodes, including the
  /// class-level `hidden`, `required` and `default_value` attributes.
  Future<List<ClassProperty>> fetchClassProperties(
    String classNodeUuid, {
    bool includeInherited = true,
  }) async {
    _requireCache();
    return _cache!.getClassProperties(classNodeUuid);
  }

  Future<Property> createPropertySchema({
    required String name,
    required String type,
    bool? multi,
    List<Map<String, dynamic>>? options,
    String? datePrecision,
    bool? dateQualified,
    dynamic defaultValue,
  }) async {
    _requireCache();
    final trimmed = name.trim();
    if (await _cache!.propertySchemaNameExists(trimmed)) {
      throw StateError('A property named "$trimmed" already exists');
    }
    final uuid = Uuid7.generate();
    await syncService!.emitLocal(
      opType: 'propertySchema.create',
      payload: OperationPayloads.propertySchemaCreate(
        propertySchemaId: uuid,
        name: trimmed,
        type: type,
        multi: multi,
        options: options,
        datePrecision: datePrecision,
        dateQualified: dateQualified,
        defaultValue: defaultValue,
      ),
      affectedNodeIds: [uuid],
    );
    await syncService!.flush();
    final created = await _cache!.getPropertySchema(uuid);
    if (created == null) {
      throw StateError('The new property schema is unavailable after writing');
    }
    return created;
  }

  Future<Property> updatePropertySchema({
    required String propertySchemaId,
    String? name,
    List<Map<String, dynamic>>? options,
    List<String>? scopeClassIds,
    List<String>? targetClassFilter,
    bool updateScope = false,
    bool updateTarget = false,
    dynamic defaultValue,
    bool updateDefault = false,
  }) async {
    _requireCache();
    final trimmed = name?.trim();
    if (trimmed != null &&
        await _cache!.propertySchemaNameExists(
          trimmed,
          excludingUuid: propertySchemaId,
        )) {
      throw StateError('A property named "$trimmed" already exists');
    }
    final hasBaseUpdate =
        trimmed != null || options != null || updateScope || updateTarget;
    if (!hasBaseUpdate && !updateDefault) {
      throw ArgumentError(
        'A property schema update requires at least one field',
      );
    }
    final payload = !hasBaseUpdate
        ? OperationPayloads.propertySchemaUpdate(
            propertySchemaId: propertySchemaId,
            defaultValue: defaultValue,
          )
        : updateScope && updateTarget
        ? OperationPayloads.propertySchemaUpdate(
            propertySchemaId: propertySchemaId,
            name: trimmed,
            options: options,
            scopeClassIds: scopeClassIds,
            targetClassFilter: targetClassFilter,
          )
        : updateScope
        ? OperationPayloads.propertySchemaUpdate(
            propertySchemaId: propertySchemaId,
            name: trimmed,
            options: options,
            scopeClassIds: scopeClassIds,
          )
        : updateTarget
        ? OperationPayloads.propertySchemaUpdate(
            propertySchemaId: propertySchemaId,
            name: trimmed,
            options: options,
            targetClassFilter: targetClassFilter,
          )
        : OperationPayloads.propertySchemaUpdate(
            propertySchemaId: propertySchemaId,
            name: trimmed,
            options: options,
          );
    if (hasBaseUpdate && updateDefault) {
      payload.addAll(
        OperationPayloads.propertySchemaUpdate(
          propertySchemaId: propertySchemaId,
          defaultValue: defaultValue,
        ),
      );
    }
    await syncService!.emitLocal(
      opType: 'propertySchema.update',
      payload: payload,
      affectedNodeIds: [propertySchemaId],
    );
    await syncService!.flush();
    final updated = await _cache!.getPropertySchema(propertySchemaId);
    if (updated == null) {
      throw StateError('The property schema is unavailable after updating');
    }
    return updated;
  }

  Future<int> countPropertyReferences(String propertySchemaId) async {
    _requireCache();
    return _cache!.propertyValueCarrierCount(propertySchemaId);
  }

  Future<Property> convertPropertySchema({
    required String propertySchemaId,
    required String targetType,
    bool carryOptions = true,
  }) async {
    const targetTypes = {
      'text',
      'number',
      'boolean',
      'datetime',
      'email',
      'select',
      'multi_select',
      'object',
    };
    if (!targetTypes.contains(targetType)) {
      throw ArgumentError('Unsupported property type: $targetType');
    }
    _requireCache();
    if (await countPropertyReferences(propertySchemaId) > 0) {
      throw StateError('A property with values cannot change type');
    }
    final schema = await _cache!.getPropertySchemaRow(propertySchemaId);
    if (schema == null) throw StateError('Property schema not found');
    final createdId = Uuid7.generate();
    final sameOptionFamily =
        (schema.type == 'select' || schema.type == 'multi_select') &&
        (targetType == 'select' || targetType == 'multi_select');
    final carriesDefault =
        schema.defaultValue != null &&
        isValidDefaultForType(targetType, schema.defaultValue);
    await syncService!.emitLocal(
      opType: 'propertySchema.create',
      payload: OperationPayloads.propertySchemaCreate(
        propertySchemaId: createdId,
        name: schema.name,
        type: targetType,
        multi: targetType == 'multi_select' ? true : schema.multi,
        icon: schema.icon,
        scopeClassIds: schema.scopeClassIds,
        options: sameOptionFamily && carryOptions ? schema.options : null,
        targetClassFilter: targetType == 'object' || targetType == 'datetime'
            ? schema.classFilterUuids
            : null,
        datePrecision: targetType == 'datetime' ? schema.datePrecision : null,
        dateQualified: targetType == 'datetime' || targetType == 'object'
            ? schema.dateQualified
            : null,
        numberPad: targetType == 'number' ? schema.numberPad : null,
        numberDecimals: targetType == 'number' ? schema.numberDecimals : null,
        numberRounding: targetType == 'number' ? schema.numberRounding : null,
        display:
            targetType == 'select' ||
                targetType == 'multi_select' ||
                targetType == 'boolean'
            ? schema.display
            : null,
        hideWhenEmpty: schema.hideWhenEmpty ? true : null,
        defaultValue: carriesDefault ? schema.defaultValue : null,
      ),
      affectedNodeIds: [createdId],
    );
    if (schema.validationRules != null &&
        (targetType == 'number' ||
            targetType == 'text' ||
            targetType == 'email')) {
      await syncService!.emitLocal(
        opType: 'propertySchema.update',
        payload: OperationPayloads.propertySchemaUpdate(
          propertySchemaId: createdId,
          validationRules: schema.validationRules,
        ),
        affectedNodeIds: [createdId],
      );
    }
    for (final binding in await _cache!.classPropertyBindingsForSchema(
      propertySchemaId,
    )) {
      await syncService!.emitLocal(
        opType: 'class.property.set',
        payload: OperationPayloads.classPropertySet(
          classId: binding.classId,
          propertySchemaId: createdId,
          active: binding.active,
          pinned: binding.pinned,
          showInNodeRows: binding.showInNodeRows,
        ),
        affectedNodeIds: [binding.classId],
      );
      await syncService!.emitLocal(
        opType: 'class.property.unset',
        payload: OperationPayloads.classPropertyUnset(
          classId: binding.classId,
          propertySchemaId: propertySchemaId,
        ),
        affectedNodeIds: [binding.classId],
      );
    }
    await syncService!.emitLocal(
      opType: 'propertySchema.delete',
      payload: OperationPayloads.propertySchemaDelete(
        propertySchemaId: propertySchemaId,
      ),
      affectedNodeIds: [propertySchemaId],
    );
    await syncService!.flush();
    final created = await _cache!.getPropertySchema(createdId);
    if (created == null) {
      throw StateError('The converted property schema is unavailable');
    }
    return created;
  }

  Future<void> setNodeProperty(
    String nodeUuid,
    String propertyUuid,
    dynamic value,
  ) async {
    _requireCache();
    await syncService!.enqueue(
      type: 'set_property',
      nodeUuid: nodeUuid,
      propertyUuid: propertyUuid,
      propertyValue: value,
    );
    await syncService!.flush();
  }

  Future<String?> resolveRepeatText(dynamic value) async {
    if (value is String) return value;
    if (value is! Map || value['nodeId'] is! String) return null;
    final target = await getCachedNode(value['nodeId'] as String);
    final text = target?.displayName.trim();
    return text == null || text.isEmpty ? null : text;
  }

  Future<void> setNodeRepeatRule(String nodeUuid, String? value) async {
    _requireCache();
    final rows = await _cache!.getEffectiveProperties(nodeUuid);
    final existing = rows
        .where(
          (row) =>
              row.propertySchemaId == SystemPropertyUuids.repeat &&
              row.source == 'authored',
        )
        .firstOrNull;
    if (value == null) {
      await syncService!.unsetPropertyValue(
        objectId: nodeUuid,
        propertySchemaId: SystemPropertyUuids.repeat,
        idx: existing?.idx ?? 0,
      );
    } else {
      await syncService!.setPropertyValue(
        objectId: nodeUuid,
        propertySchemaId: SystemPropertyUuids.repeat,
        value: value,
        idx: existing?.idx ?? 0,
        metadata: existing?.metadata is Map<String, dynamic>
            ? existing!.metadata as Map<String, dynamic>
            : null,
      );
    }
    await syncService!.flush();
  }

  Future<void> assignNodeProperty(String nodeUuid, String propertyUuid) async {
    _requireCache();
    await syncService!.emitLocal(
      opType: 'property.assign',
      payload: OperationPayloads.propertyAssign(
        objectId: nodeUuid,
        propertySchemaId: propertyUuid,
      ),
      affectedNodeIds: [nodeUuid],
    );
    await syncService!.flush();
  }

  Future<void> emptyNodeProperty(String nodeUuid, String propertyUuid) async {
    _requireCache();
    await syncService!.emitLocal(
      opType: 'property.empty',
      payload: OperationPayloads.propertyEmpty(
        objectId: nodeUuid,
        propertySchemaId: propertyUuid,
      ),
      affectedNodeIds: [nodeUuid],
    );
    await syncService!.flush();
  }

  Future<void> removeNodeProperty(String nodeUuid, String propertyUuid) async {
    _requireCache();
    final rows = await _cache!.getEffectiveProperties(nodeUuid);
    for (final row in rows.where(
      (row) => row.propertySchemaId == propertyUuid && row.source == 'authored',
    )) {
      await syncService!.unsetPropertyValue(
        objectId: nodeUuid,
        propertySchemaId: propertyUuid,
        elementId:
            RegExp(
              r'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
            ).hasMatch(row.elementId)
            ? row.elementId
            : null,
        idx: row.idx,
      );
    }
    await syncService!.emitLocal(
      opType: 'property.unassign',
      payload: OperationPayloads.propertyUnassign(
        objectId: nodeUuid,
        propertySchemaId: propertyUuid,
      ),
      affectedNodeIds: [nodeUuid],
    );
    await syncService!.flush();
  }

  /// The effective (schema, idx) rows for [nodeUuid] — the source
  /// of the block-bullet value button (display bullet/inline select,
  /// multi_select and boolean rows).
  Future<List<EffectiveProperty>> fetchEffectiveProperties(
    String nodeUuid,
  ) async {
    _requireCache();
    return _cache!.getEffectiveProperties(nodeUuid);
  }

  /// One cached property-schema row by UUID (the select options ride
  /// the icon + color verbatim).
  Future<PropertySchemaRow?> fetchPropertySchemaRow(String uuid) async {
    _requireCache();
    return _cache!.getPropertySchemaRow(uuid);
  }

  Future<List<String>> fetchExternalRefsOf(String nodeUuid) async {
    _requireCache();
    final workspaceId = await syncService!.getWorkspaceId();
    if (workspaceId == null) return const [];
    return _cache!.externalRefsOf(workspaceId, nodeUuid);
  }

  Future<String?> resolveExternalRef(String ref) async {
    _requireCache();
    final workspaceId = await syncService!.getWorkspaceId();
    if (workspaceId == null) return null;
    return _cache!.resolveExternalRef(workspaceId, ref);
  }

  Future<List<({String ref, String nodeId})>> fetchExternalRefsByPrefix(
    String prefix,
  ) async {
    _requireCache();
    final workspaceId = await syncService!.getWorkspaceId();
    if (workspaceId == null) return const [];
    return _cache!.externalRefsByPrefix(workspaceId, prefix);
  }

  Future<List<Node>> getChildren(String parentUuid) async {
    _requireCache();
    return _cache!.getChildren(parentUuid);
  }

  /// The cached node, or null when absent — NO pull (the review session's
  /// "vanished between hand-off and open" read).
  Future<Node?> getCachedNode(String uuid) async {
    _requireCache();
    return syncService!.getCachedNode(uuid);
  }

  /// The op-log class binding's active flag for [classUuid]/[schemaUuid];
  /// null when no binding row exists.
  Future<bool?> fetchClassPropertyBindingActive(
    String classUuid,
    String schemaUuid,
  ) async {
    _requireCache();
    return _cache!.classPropertyBindingActive(classUuid, schemaUuid);
  }

  Future<String?> getMostRecentTaskCompletionId(String taskUuid) async {
    _requireCache();
    return _cache!.getMostRecentTaskCompletionId(taskUuid);
  }

  Future<int> getTaskCompletionCount(String taskUuid) async {
    _requireCache();
    return _cache!.getTaskCompletionCount(taskUuid);
  }

  Future<Map<String, dynamic>?> getTaskRecurrence(String taskUuid) async {
    _requireCache();
    return _cache!.getTaskRecurrence(taskUuid);
  }

  Future<void> recordTaskCompletion(
    String taskUuid, {
    String status = 'done',
  }) async {
    _requireCache();
    final completionId = Uuid7.generate();
    final completedAt = DateTime.now().toUtc().toIso8601String();
    String? scheduledDate;
    String? deadlineDate;

    final node = await _cache?.getByUuid(taskUuid);
    if (node != null) {
      scheduledDate =
          node.properties[SystemPropertyUuids.taskScheduled] as String?;
      deadlineDate =
          node.properties[SystemPropertyUuids.taskDeadline] as String?;
    }

    await _cache!.recordTaskCompletion(
      taskUuid,
      completionId,
      completedAt: completedAt,
      scheduledDate: scheduledDate,
      deadlineDate: deadlineDate,
      status: status,
    );
    await syncService!.enqueue(
      type: 'task_record_completion',
      nodeUuid: taskUuid,
      completionId: completionId,
      completionStatus: status,
      completedAt: completedAt,
      scheduledDate: scheduledDate,
      deadlineDate: deadlineDate,
    );
    await syncService!.flush();
  }

  Future<void> deleteTaskCompletion(
    String taskUuid,
    String completionId,
  ) async {
    _requireCache();
    await _cache!.deleteTaskCompletion(taskUuid, completionId);
    await syncService!.enqueue(
      type: 'task_delete_completion',
      nodeUuid: taskUuid,
      completionId: completionId,
    );
    await syncService!.flush();
  }
}
