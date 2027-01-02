import 'dart:async';
import 'dart:io';

import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../auth/providers/auth_provider.dart';
import '../../core/api/error_reporter.dart' show apiErrorNavigatorKey;
import '../../core/utils/ast_builder.dart';
import '../../core/utils/uuid7.dart';
import '../../domain/models/relay/operation_payloads.dart';
import '../../domain/services/pending_asset_service.dart' show AssetUploadOutcome;
import '../../domain/services/quick_capture.dart';
import './recording_controller.dart';

/// The app-level save coordinator for the recorder (lives above
/// MaterialApp like the tile listeners): watches [RecordingController] for
/// a stashed [RecordingController.pendingSave] take, uploads it onto the
/// take's node through the quick-capture asset path (serverless → local
/// store; offline → background queue; online → direct upload), reports the
/// outcome through the snackbar seam, and always clears the temp file.
class RecordingSaveCoordinator extends StatefulWidget {
  const RecordingSaveCoordinator({super.key, required this.child});

  final Widget child;

  @override
  State<RecordingSaveCoordinator> createState() =>
      _RecordingSaveCoordinatorState();
}

class _RecordingSaveCoordinatorState extends State<RecordingSaveCoordinator> {
  bool _saving = false;

  @override
  Widget build(BuildContext context) {
    final recording = context.watch<RecordingController>();
    final pending = recording.pendingSave;
    if (pending != null && !_saving) {
      _saving = true;
      unawaited(_save(recording, pending));
    }
    return widget.child;
  }

  Future<void> _save(RecordingController recording, File file) async {
    final nodeUuid = recording.nodeUuidAtStop;
    final tags = recording.takeTags();
    final ctx = apiErrorNavigatorKey.currentContext;
    try {
      if (ctx == null || !ctx.mounted) return;
      final auth = ctx.read<AuthProvider>();
      if (auth.dio == null) throw StateError('No session to save with');
      final result = await QuickCaptureService(
        dio: auth.dio!,
        syncService: auth.syncService,
      ).uploadAsset(file, parentUuid: nodeUuid);
      // Flag markers become the asset node's embedded bookmark blocks — the
      // strict "⚑ m:ss [label]" convention the player parses back. Markers and
      // tags apply on the synchronous arms only: the queued offline arm's
      // drain mints the asset node later, so it has no asset id yet.
      final bookmarks = recording.takeBookmarks();
      final assetNodeId = result.assetId;
      final sync = auth.syncService;
      if (assetNodeId != null && bookmarks.isNotEmpty && sync != null) {
        for (final bookmark in bookmarks) {
          await sync.emitLocal(
            opType: 'object.create',
            payload: OperationPayloads.objectCreate(
              objectId: Uuid7.generate(),
              parentId: assetNodeId,
              contentAst: [
                AstBuilder.text(
                  '⚑ ${bookmark.seconds ~/ 60}:${(bookmark.seconds % 60).toString().padLeft(2, '0')}'
                  '${bookmark.label != null && bookmark.label!.isNotEmpty ? ' ${bookmark.label}' : ''}',
                ),
              ],
            ),
            affectedNodeIds: [assetNodeId],
          );
        }
      }
      if (assetNodeId != null && tags.isNotEmpty && sync != null) {
        try {
          for (final tag in tags) {
            await sync.enqueue(
              type: 'add_tag',
              nodeUuid: assetNodeId,
              tagUuid: tag.uuid,
            );
          }
          await sync.flush().catchError((_) => <String>[]);
        } catch (e) {
          debugPrint('RecordingSaveCoordinator: tag assignment failed: $e');
        }
      }
      final messenger = apiErrorNavigatorKey.currentContext;
      if (messenger != null && messenger.mounted) {
        ScaffoldMessenger.of(messenger).showSnackBar(
          SnackBar(
            content: Text(
              result.outcome == AssetUploadOutcome.queued
                  ? 'Recording saved — uploads when back online'
                  : 'Recording saved',
            ),
          ),
        );
      }
    } catch (e) {
      final messenger = apiErrorNavigatorKey.currentContext;
      if (messenger != null && messenger.mounted) {
        ScaffoldMessenger.of(messenger).showSnackBar(
          SnackBar(content: Text('Could not save recording: $e')),
        );
      }
    } finally {
      recording.clearPendingSave();
      try {
        if (await file.exists()) await file.delete();
      } catch (_) {
        debugPrint('RecordingSaveCoordinator: temp cleanup failed');
      }
      _saving = false;
    }
  }
}
