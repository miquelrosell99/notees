import 'dart:convert';

import 'package:uuid/uuid.dart';

import '../../core/utils/ast_builder.dart';
import '../models/editor_block_snapshot.dart';
import './sync_v2_service.dart';

/// Persists page edits as the smallest operation set that explains the change.
class EditorSaveService {
  EditorSaveService({required this.syncService});

  final SyncV2Service syncService;

  Future<int> savePage({
    required String pageUuid,
    required String title,
    required List<EditorBlockSnapshot> roots,
    required List<String> deletedUuids,
    List<EditorBlockSnapshot>? previousRoots,
    bool updateTitle = true,
    bool flush = true,
  }) async {
    var writeCount = 0;
    if (updateTitle) {
      await syncService.enqueue(
        type: 'update_node',
        nodeUuid: pageUuid,
        name: title,
      );
      writeCount++;
    }

    final (preparedRoots, newUuids) = _assignUuids(roots);
    if (previousRoots == null) {
      writeCount += await _enqueueAll(
        preparedRoots,
        pageUuid,
        newUuids: newUuids,
        parentUuid: null,
      );
    } else {
      writeCount += await _enqueueDiff(preparedRoots, previousRoots, pageUuid);
    }

    for (final uuid in deletedUuids.toSet()) {
      await syncService.enqueue(type: 'delete', nodeUuid: uuid);
      writeCount++;
    }

    if (flush) await syncService.flush();
    return writeCount;
  }

  (List<EditorBlockSnapshot>, Set<String>) _assignUuids(
    List<EditorBlockSnapshot> roots,
  ) {
    final newUuids = <String>{};
    EditorBlockSnapshot assign(EditorBlockSnapshot node) {
      var uuid = node.uuid;
      if (uuid.isEmpty) {
        uuid = const Uuid().v7();
        newUuids.add(uuid);
      }
      return EditorBlockSnapshot(
        uuid: uuid,
        text: node.text,
        parentUuid: node.parentUuid,
        contentAst: node.contentAst,
        children: node.children.map(assign).toList(),
      );
    }

    return (roots.map(assign).toList(), newUuids);
  }

  Future<int> _enqueueAll(
    List<EditorBlockSnapshot> nodes,
    String pageUuid, {
    required Set<String> newUuids,
    required String? parentUuid,
  }) async {
    var writeCount = 0;
    final existingIds = nodes
        .where((node) => !newUuids.contains(node.uuid))
        .map((node) => node.uuid)
        .toSet();
    for (var i = 0; i < nodes.length; i++) {
      final node = nodes[i];
      final effectiveParent = parentUuid ?? pageUuid;
      final isNew = newUuids.contains(node.uuid);
      final anchor = _anchorFor(
        nodes,
        i,
        existingIds: isNew ? existingIds : null,
      );
      if (isNew) {
        await syncService.enqueue(
          type: 'create',
          nodeUuid: node.uuid,
          parentUuid: effectiveParent,
          afterUuid: anchor.afterUuid,
          beforeUuid: anchor.beforeUuid,
          contentAst: _astOf(node),
        );
        writeCount++;
      } else {
        await syncService.enqueue(
          type: 'update_content',
          nodeUuid: node.uuid,
          contentAst: _astOf(node),
        );
        writeCount++;
        if (node.parentUuid != null && node.parentUuid != effectiveParent) {
          await syncService.enqueue(
            type: 'move',
            nodeUuid: node.uuid,
            parentUuid: effectiveParent,
            afterUuid: anchor.afterUuid,
            beforeUuid: anchor.beforeUuid,
          );
          writeCount++;
        }
      }
      writeCount += await _enqueueAll(
        node.children,
        pageUuid,
        newUuids: newUuids,
        parentUuid: node.uuid,
      );
    }
    return writeCount;
  }

  Future<int> _enqueueDiff(
    List<EditorBlockSnapshot> roots,
    List<EditorBlockSnapshot> previousRoots,
    String pageUuid,
  ) async {
    final previousById = _flatten(previousRoots, pageUuid);
    final reordered = _reorderedExisting(roots, previousRoots, pageUuid);
    var writeCount = 0;

    Future<void> createNew(
      List<EditorBlockSnapshot> nodes,
      String parent,
    ) async {
      for (var i = 0; i < nodes.length; i++) {
        final node = nodes[i];
        if (!previousById.containsKey(node.uuid)) {
          final anchor = _anchorFor(
            nodes,
            i,
            existingIds: previousById.keys.toSet(),
          );
          await syncService.enqueue(
            type: 'create',
            nodeUuid: node.uuid,
            parentUuid: parent,
            afterUuid: anchor.afterUuid,
            beforeUuid: anchor.beforeUuid,
            contentAst: _astOf(node),
          );
          writeCount++;
        }
        await createNew(node.children, node.uuid);
      }
    }

    Future<void> updateExisting(
      List<EditorBlockSnapshot> nodes,
      String parent,
    ) async {
      for (var i = 0; i < nodes.length; i++) {
        final node = nodes[i];
        final previous = previousById[node.uuid];
        if (previous != null) {
          if (jsonEncode(_astOf(previous)) != jsonEncode(_astOf(node))) {
            await syncService.enqueue(
              type: 'update_content',
              nodeUuid: node.uuid,
              contentAst: _astOf(node),
            );
            writeCount++;
          }
          if (previous.parentUuid != parent || reordered.contains(node.uuid)) {
            final anchor = _anchorFor(nodes, i);
            await syncService.enqueue(
              type: 'move',
              nodeUuid: node.uuid,
              parentUuid: parent,
              afterUuid: anchor.afterUuid,
              beforeUuid: anchor.beforeUuid,
            );
            writeCount++;
          }
        }
        await updateExisting(node.children, node.uuid);
      }
    }

    await createNew(roots, pageUuid);
    await updateExisting(roots, pageUuid);
    return writeCount;
  }

  Map<String, EditorBlockSnapshot> _flatten(
    List<EditorBlockSnapshot> roots,
    String pageUuid,
  ) {
    final result = <String, EditorBlockSnapshot>{};
    void visit(List<EditorBlockSnapshot> nodes, String parent) {
      for (final node in nodes) {
        result[node.uuid] = EditorBlockSnapshot(
          uuid: node.uuid,
          text: node.text,
          parentUuid: parent,
          contentAst: node.contentAst,
          children: const [],
        );
        visit(node.children, node.uuid);
      }
    }

    visit(roots, pageUuid);
    return result;
  }

  Set<String> _reorderedExisting(
    List<EditorBlockSnapshot> roots,
    List<EditorBlockSnapshot> previousRoots,
    String pageUuid,
  ) {
    final previousById = _flatten(previousRoots, pageUuid);
    final previousOrders = _orders(previousRoots, pageUuid);
    final currentOrders = _orders(roots, pageUuid);
    final reordered = <String>{};

    for (final entry in currentOrders.entries) {
      final parent = entry.key;
      final currentExisting = entry.value
          .where((uuid) => previousById[uuid]?.parentUuid == parent)
          .toList();
      final previousOrder = (previousOrders[parent] ?? const <String>[])
          .where(currentExisting.contains)
          .toList();
      if (_sameOrder(previousOrder, currentExisting)) continue;
      final stable = _longestCommonSubsequence(previousOrder, currentExisting);
      reordered.addAll(currentExisting.where((uuid) => !stable.contains(uuid)));
    }
    return reordered;
  }

  Map<String, List<String>> _orders(
    List<EditorBlockSnapshot> roots,
    String pageUuid,
  ) {
    final result = <String, List<String>>{};
    void visit(List<EditorBlockSnapshot> nodes, String parent) {
      result[parent] = nodes.map((node) => node.uuid).toList();
      for (final node in nodes) {
        visit(node.children, node.uuid);
      }
    }

    visit(roots, pageUuid);
    return result;
  }

  bool _sameOrder(List<String> a, List<String> b) {
    if (a.length != b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (a[i] != b[i]) return false;
    }
    return true;
  }

  Set<String> _longestCommonSubsequence(List<String> a, List<String> b) {
    final lengths = List.generate(
      a.length + 1,
      (_) => List<int>.filled(b.length + 1, 0),
    );
    for (var i = a.length - 1; i >= 0; i--) {
      for (var j = b.length - 1; j >= 0; j--) {
        lengths[i][j] = a[i] == b[j]
            ? lengths[i + 1][j + 1] + 1
            : lengths[i + 1][j] >= lengths[i][j + 1]
            ? lengths[i + 1][j]
            : lengths[i][j + 1];
      }
    }
    final result = <String>{};
    var i = 0;
    var j = 0;
    while (i < a.length && j < b.length) {
      if (a[i] == b[j]) {
        result.add(a[i]);
        i++;
        j++;
      } else if (lengths[i + 1][j] >= lengths[i][j + 1]) {
        i++;
      } else {
        j++;
      }
    }
    return result;
  }

  ({String? afterUuid, String? beforeUuid}) _anchorFor(
    List<EditorBlockSnapshot> siblings,
    int index, {
    Set<String>? existingIds,
  }) {
    if (index > 0) {
      return (afterUuid: siblings[index - 1].uuid, beforeUuid: null);
    }
    if (siblings.length > 1) {
      if (existingIds == null) {
        return (afterUuid: null, beforeUuid: siblings[1].uuid);
      }
      for (final sibling in siblings.skip(1)) {
        if (existingIds.contains(sibling.uuid)) {
          return (afterUuid: null, beforeUuid: sibling.uuid);
        }
      }
    }
    return (afterUuid: null, beforeUuid: null);
  }

  List<Map<String, dynamic>> _astOf(EditorBlockSnapshot node) =>
      node.contentAst ?? AstBuilder.parseInline(node.text);
}
