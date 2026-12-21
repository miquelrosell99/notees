import 'dart:async';

import 'package:flutter/foundation.dart';

import '../models/relay/operation_envelope.dart';
import 'shared_space_bootstrap.dart';
import 'shared_space_mirror.dart';

class SharedSpaceMirrorScope {
  const SharedSpaceMirrorScope({
    required this.sharedNodeIds,
    required this.supportClassIds,
    required this.supportPropertySchemaIds,
    required this.supportCollectionIds,
    this.assetIds = const {},
    this.assetMetadata = const {},
    this.propertyValueTypes = const {},
  });

  final List<String> sharedNodeIds;
  final List<String> supportClassIds;
  final List<String> supportPropertySchemaIds;
  final List<String> supportCollectionIds;
  final Map<String, String> assetIds;
  final Map<String, SharedSpaceAssetMetadata> assetMetadata;
  final Map<String, String> propertyValueTypes;

  factory SharedSpaceMirrorScope.fromConfig(SharedSpaceMirrorConfig config) =>
      SharedSpaceMirrorScope(
        sharedNodeIds: config.sharedNodeIds,
        supportClassIds: config.supportClassIds,
        supportPropertySchemaIds: config.supportPropertySchemaIds,
        supportCollectionIds: config.supportCollectionIds,
        assetIds: config.assetIds,
        assetMetadata: config.assetMetadata,
        propertyValueTypes: config.propertyValueTypes,
      );

  Map<String, dynamic> toJson() => {
    'sharedNodeIds': sharedNodeIds,
    'supportIds': {
      'classIds': supportClassIds,
      'propertySchemaIds': supportPropertySchemaIds,
      'collectionIds': supportCollectionIds,
    },
    'assetIds': assetIds,
    'assetMetadata': {
      for (final entry in assetMetadata.entries)
        entry.key: entry.value.toJson(),
    },
    'propertyValueTypes': propertyValueTypes,
  };

  factory SharedSpaceMirrorScope.fromJson(Map<String, dynamic> json) {
    final support = json['supportIds'] as Map<String, dynamic>? ?? {};
    return SharedSpaceMirrorScope(
      sharedNodeIds: [for (final id in json['sharedNodeIds'] as List) '$id'],
      supportClassIds: [
        for (final id in support['classIds'] as List? ?? const []) '$id',
      ],
      supportPropertySchemaIds: [
        for (final id in support['propertySchemaIds'] as List? ?? const [])
          '$id',
      ],
      supportCollectionIds: [
        for (final id in support['collectionIds'] as List? ?? const []) '$id',
      ],
      assetIds: {
        for (final entry in (json['assetIds'] as Map? ?? {}).entries)
          '${entry.key}': '${entry.value}',
      },
      assetMetadata: {
        for (final entry in (json['assetMetadata'] as Map? ?? {}).entries)
          '${entry.key}': SharedSpaceAssetMetadata(
            hash: entry.value['hash'] as String,
            size: (entry.value['size'] as num).toInt(),
          ),
      },
      propertyValueTypes: {
        for (final entry in (json['propertyValueTypes'] as Map? ?? {}).entries)
          '${entry.key}': '${entry.value}',
      },
    );
  }
}

class SharedSpaceMirrorQueuedInput {
  const SharedSpaceMirrorQueuedInput({
    required this.sequence,
    required this.direction,
    required this.envelope,
  });

  final int sequence;
  final String direction;
  final OperationEnvelope envelope;

  Map<String, dynamic> toJson() => {
    'sequence': sequence,
    'direction': direction,
    'envelope': envelope.toJson(),
  };

  factory SharedSpaceMirrorQueuedInput.fromJson(Map<String, dynamic> json) =>
      SharedSpaceMirrorQueuedInput(
        sequence: (json['sequence'] as num).toInt(),
        direction: json['direction'] as String,
        envelope: OperationEnvelope.fromJson(
          Map<String, dynamic>.from(json['envelope'] as Map),
        ),
      );
}

class SharedSpaceMirrorPendingSubmission {
  const SharedSpaceMirrorPendingSubmission({
    required this.sequence,
    required this.direction,
    required this.inputId,
    required this.envelope,
  });

  final int sequence;
  final String direction;
  final String inputId;
  final OperationEnvelope envelope;

  Map<String, dynamic> toJson() => {
    'sequence': sequence,
    'direction': direction,
    'inputId': inputId,
    'envelope': envelope.toJson(),
  };

  factory SharedSpaceMirrorPendingSubmission.fromJson(
    Map<String, dynamic> json,
  ) => SharedSpaceMirrorPendingSubmission(
    sequence: (json['sequence'] as num).toInt(),
    direction: json['direction'] as String,
    inputId: json['inputId'] as String,
    envelope: OperationEnvelope.fromJson(
      Map<String, dynamic>.from(json['envelope'] as Map),
    ),
  );
}

class SharedSpaceMirrorRejectedInput {
  const SharedSpaceMirrorRejectedInput({
    required this.sequence,
    required this.direction,
    required this.envelope,
    required this.code,
    required this.message,
  });

  final int sequence;
  final String direction;
  final OperationEnvelope envelope;
  final String code;
  final String message;

  Map<String, dynamic> toJson() => {
    'sequence': sequence,
    'direction': direction,
    'envelope': envelope.toJson(),
    'code': code,
    'message': message,
  };

  factory SharedSpaceMirrorRejectedInput.fromJson(Map<String, dynamic> json) =>
      SharedSpaceMirrorRejectedInput(
        sequence: (json['sequence'] as num).toInt(),
        direction: json['direction'] as String,
        envelope: OperationEnvelope.fromJson(
          Map<String, dynamic>.from(json['envelope'] as Map),
        ),
        code: json['code'] as String,
        message: json['message'] as String,
      );
}

class SharedSpaceMirrorPersistedState {
  SharedSpaceMirrorPersistedState({
    required this.mirror,
    required this.scope,
    required this.cursors,
    required this.incoming,
    required this.outgoing,
    required this.rejected,
    required this.nextSequence,
    required this.bootstrapped,
    required this.mode,
  });

  final int version = 1;
  SharedSpaceMirrorState mirror;
  SharedSpaceMirrorScope scope;
  Map<String, int?> cursors;
  List<SharedSpaceMirrorQueuedInput> incoming;
  List<SharedSpaceMirrorPendingSubmission> outgoing;
  Map<String, SharedSpaceMirrorRejectedInput> rejected;
  int nextSequence;
  bool bootstrapped;
  String mode;

  Map<String, dynamic> toJson() => {
    'version': version,
    'mirror': mirror.toJson(),
    'scope': scope.toJson(),
    'cursors': cursors,
    'incoming': [for (final item in incoming) item.toJson()],
    'outgoing': [for (final item in outgoing) item.toJson()],
    'rejected': {
      for (final entry in rejected.entries) entry.key: entry.value.toJson(),
    },
    'nextSequence': nextSequence,
    'bootstrapped': bootstrapped,
    'mode': mode,
  };

  factory SharedSpaceMirrorPersistedState.fromJson(Map<String, dynamic> json) {
    if (json['version'] != 1) {
      throw StateError(
        'unsupported shared-space mirror runner state version ${json['version']}',
      );
    }
    return SharedSpaceMirrorPersistedState(
      mirror: SharedSpaceMirrorState.fromJson(
        Map<String, dynamic>.from(json['mirror'] as Map),
      ),
      scope: SharedSpaceMirrorScope.fromJson(
        Map<String, dynamic>.from(json['scope'] as Map),
      ),
      cursors: {
        'source': (json['cursors'] as Map)['source'] as int?,
        'shared': (json['cursors'] as Map)['shared'] as int?,
      },
      incoming: [
        for (final item in json['incoming'] as List? ?? const [])
          SharedSpaceMirrorQueuedInput.fromJson(
            Map<String, dynamic>.from(item as Map),
          ),
      ],
      outgoing: [
        for (final item in json['outgoing'] as List? ?? const [])
          SharedSpaceMirrorPendingSubmission.fromJson(
            Map<String, dynamic>.from(item as Map),
          ),
      ],
      rejected: {
        for (final entry in (json['rejected'] as Map? ?? {}).entries)
          '${entry.key}': SharedSpaceMirrorRejectedInput.fromJson(
            Map<String, dynamic>.from(entry.value as Map),
          ),
      },
      nextSequence: (json['nextSequence'] as num).toInt(),
      bootstrapped: json['bootstrapped'] as bool,
      mode: json['mode'] as String? ?? 'read',
    );
  }

  SharedSpaceMirrorPersistedState copy() =>
      SharedSpaceMirrorPersistedState.fromJson(toJson());
}

class SharedSpaceMirrorCatchUp {
  const SharedSpaceMirrorCatchUp(this.envelopes, this.nextCursor);

  final List<OperationEnvelope> envelopes;
  final int? nextCursor;
}

abstract class SharedSpaceMirrorSession {
  Future<SharedSpaceMirrorCatchUp> catchUp(int? afterCursor);

  Future<void> submit(OperationEnvelope envelope);

  Future<void> flush();

  VoidCallback? subscribe(VoidCallback onChange) => null;
}

abstract class SharedSpaceMirrorDurableStore {
  Future<SharedSpaceMirrorPersistedState?> load();

  Future<void> save(SharedSpaceMirrorPersistedState state);
}

typedef SharedSpaceMirrorScopeResolver =
    Future<SharedSpaceMirrorScope?> Function(
      String direction,
      OperationEnvelope envelope,
      SharedSpaceMirrorScope scope,
    );

class SharedSpaceMirrorRunner {
  SharedSpaceMirrorRunner._({
    required this.sourceSession,
    required this.sharedSession,
    required this.config,
    required this.store,
    required SharedSpaceMirrorPersistedState state,
    required String? explicitMode,
    this.resolveScope,
    this.onError,
  }) : _state = state,
       mode = explicitMode ?? state.mode {
    if (mode != 'read' && mode != 'read-write') {
      throw ArgumentError.value(mode, 'mode', 'must be read or read-write');
    }
  }

  final SharedSpaceMirrorSession sourceSession;
  final SharedSpaceMirrorSession sharedSession;
  final SharedSpaceMirrorConfig config;
  final SharedSpaceMirrorDurableStore store;
  final SharedSpaceMirrorScopeResolver? resolveScope;
  final void Function(Object error)? onError;
  SharedSpaceMirrorPersistedState _state;
  final String mode;
  var _changeCounter = 0;
  Future<void> _tail = Future.value();
  var _started = false;
  var _flushAgain = false;
  Future<void>? _automaticFlush;
  final _unsubscribe = <VoidCallback>[];

  static Future<SharedSpaceMirrorRunner> open({
    required SharedSpaceMirrorSession sourceSession,
    required SharedSpaceMirrorSession sharedSession,
    required SharedSpaceMirrorConfig config,
    required SharedSpaceMirrorDurableStore store,
    String? mode,
    SharedSpaceMirrorScopeResolver? resolveScope,
    void Function(Object error)? onError,
  }) async {
    final persisted = await store.load();
    final state =
        persisted ??
        SharedSpaceMirrorPersistedState(
          mirror: SharedSpaceMirrorState(),
          scope: SharedSpaceMirrorScope.fromConfig(config),
          cursors: {'source': null, 'shared': null},
          incoming: [],
          outgoing: [],
          rejected: {},
          nextSequence: 0,
          bootstrapped: false,
          mode: mode ?? 'read-write',
        );
    if (persisted == null) await store.save(state.copy());
    return SharedSpaceMirrorRunner._(
      sourceSession: sourceSession,
      sharedSession: sharedSession,
      config: config,
      store: store,
      state: state,
      explicitMode: mode,
      resolveScope: resolveScope,
      onError: onError,
    );
  }

  SharedSpaceMirrorPersistedState getState() => _state.copy();

  List<SharedSpaceMirrorRejectedInput> getRejectedInputs() {
    return _state.rejected.values.toList()
      ..sort((a, b) => a.sequence.compareTo(b.sequence));
  }

  Future<T> _exclusive<T>(Future<T> Function() run) {
    final result = _tail.then<T>(
      (_) => run(),
      onError: (Object _, StackTrace _) => run(),
    );
    _tail = result.then<void>((_) {}, onError: (Object _, StackTrace _) {});
    return result;
  }

  Future<void> _commit(
    void Function(SharedSpaceMirrorPersistedState draft) update,
  ) async {
    final draft = _state.copy();
    update(draft);
    await store.save(draft.copy());
    _state = draft;
    _changeCounter++;
  }

  SharedSpaceMirrorConfig _effectiveConfig() => SharedSpaceMirrorConfig(
    sourceWorkspaceId: config.sourceWorkspaceId,
    sharedWorkspaceId: config.sharedWorkspaceId,
    rootNodeId: config.rootNodeId,
    sharedNodeIds: _state.scope.sharedNodeIds,
    sourceNodeIds: config.sourceNodeIds,
    supportClassIds: _state.scope.supportClassIds,
    supportPropertySchemaIds: _state.scope.supportPropertySchemaIds,
    supportCollectionIds: _state.scope.supportCollectionIds,
    assetIds: _state.scope.assetIds,
    assetMetadata: _state.scope.assetMetadata,
    propertyValueTypes: _state.scope.propertyValueTypes,
    sourceNodeIdsResolver: config.sourceNodeIdsResolver,
    allocateEnvelopeId: config.allocateEnvelopeId,
    placeholderId: config.placeholderId,
  );

  String _opposite(String direction) =>
      direction == 'source-to-shared' ? 'shared-to-source' : 'source-to-shared';

  bool _known(String direction, String inputId) {
    if (_state.incoming.any(
      (item) => item.direction == direction && item.envelope.id == inputId,
    )) {
      return true;
    }
    if (_state.rejected[inputId]?.direction == direction) return true;
    if (_state.mirror.operations[inputId]?.direction == direction) return true;
    return _state.mirror.origins[inputId]?.direction == _opposite(direction);
  }

  Future<void> enqueueSource(OperationEnvelope envelope) =>
      _enqueue('source-to-shared', envelope);

  Future<void> enqueueShared(OperationEnvelope envelope) =>
      _enqueue('shared-to-source', envelope);

  Future<void> _enqueue(String direction, OperationEnvelope envelope) {
    return _exclusive(() async {
      if (direction == 'shared-to-source' && mode == 'read') return;
      if (_known(direction, envelope.id)) return;
      await _commit((draft) {
        draft.incoming.add(
          SharedSpaceMirrorQueuedInput(
            sequence: draft.nextSequence++,
            direction: direction,
            envelope: envelope,
          ),
        );
      });
    });
  }

  Future<void> bootstrap(
    SharedSpaceBootstrapProjection projection,
    OperationEnvelope Function(SharedSpaceBootstrapEnvelopeInput input)
    createEnvelope, {
    List<OperationEnvelope> historicalInputs = const [],
  }) {
    return _exclusive(() async {
      if (!_state.bootstrapped) {
        if (_state.incoming.isNotEmpty ||
            _state.outgoing.isNotEmpty ||
            _state.mirror.operations.isNotEmpty) {
          throw StateError(
            'shared-space bootstrap must run before live mirroring',
          );
        }
        final plan = planSharedSpaceBootstrap(
          projection,
          _effectiveConfig(),
          createEnvelope,
          _state.mirror,
        );
        await _commit((draft) {
          draft.mirror = plan.state;
          for (final operation in plan.operations) {
            draft.outgoing.add(
              SharedSpaceMirrorPendingSubmission(
                sequence: draft.nextSequence++,
                direction: 'source-to-shared',
                inputId: operation.inputId,
                envelope: operation.envelope,
              ),
            );
          }
          draft.bootstrapped = true;
        });
        if (historicalInputs.isNotEmpty) {
          final mappings = historicalContentMappings(plan, historicalInputs);
          await _commit((draft) {
            draft.mirror.operations.addAll(mappings);
          });
        }
      }
      await _flushInternal();
    });
  }

  Future<void> flush() => _exclusive(_flushInternal);

  Future<void> initializeCursors({int? source, int? shared}) {
    return _exclusive(() async {
      await _commit((draft) {
        draft.cursors['source'] = source;
        draft.cursors['shared'] = shared;
      });
    });
  }

  Future<void> refreshScope(SharedSpaceMirrorScope scope) {
    return _exclusive(() async {
      await _commit((draft) => draft.scope = scope);
    });
  }

  Future<void> checkpointScope(SharedSpaceMirrorScope scope) =>
      _commit((draft) => draft.scope = scope);

  Future<void> retryRejected() {
    return _exclusive(() async {
      final rejected = getRejectedInputs();
      if (rejected.isEmpty) return;
      await _commit((draft) {
        for (final item in rejected) {
          draft.incoming.add(
            SharedSpaceMirrorQueuedInput(
              sequence: item.sequence,
              direction: item.direction,
              envelope: item.envelope,
            ),
          );
          draft.rejected.remove(item.envelope.id);
        }
        draft.incoming.sort((a, b) => a.sequence.compareTo(b.sequence));
      });
    });
  }

  void start() {
    if (_started) return;
    _started = true;
    for (final session in [sourceSession, sharedSession]) {
      final unsubscribe = session.subscribe(requestAutomaticFlush);
      if (unsubscribe != null) _unsubscribe.add(unsubscribe);
    }
    requestAutomaticFlush();
  }

  void stop() {
    _started = false;
    for (final unsubscribe in _unsubscribe) {
      unsubscribe();
    }
    _unsubscribe.clear();
  }

  Future<void> whenIdle() => flush();

  Future<void> _pull(String direction) async {
    final source = direction == 'source-to-shared';
    final session = source ? sourceSession : sharedSession;
    final cursorKey = source ? 'source' : 'shared';
    final cursor = _state.cursors[cursorKey];
    final page = await session.catchUp(cursor);
    if (page.envelopes.isNotEmpty && page.nextCursor == cursor) {
      throw StateError(
        '$cursorKey session returned new envelopes without advancing its cursor',
      );
    }
    final additions = [
      for (final envelope in page.envelopes)
        if (!(direction == 'shared-to-source' && mode == 'read') &&
            !_known(direction, envelope.id))
          envelope,
    ];
    if (additions.isEmpty && page.nextCursor == cursor) return;
    await _commit((draft) {
      for (final envelope in additions) {
        draft.incoming.add(
          SharedSpaceMirrorQueuedInput(
            sequence: draft.nextSequence++,
            direction: direction,
            envelope: envelope,
          ),
        );
      }
      draft.cursors[cursorKey] = page.nextCursor;
    });
  }

  Future<void> _processIncoming() async {
    while (_state.incoming.isNotEmpty) {
      final item = _state.incoming.first;
      if (item.direction == 'shared-to-source' && mode == 'read') {
        await _commit((draft) => draft.incoming.removeAt(0));
        continue;
      }
      final resolver = resolveScope;
      if (resolver != null) {
        final resolved = await resolver(
          item.direction,
          item.envelope,
          _state.scope,
        );
        if (resolved != null) {
          await _commit((draft) => draft.scope = resolved);
        }
      }
      SharedSpaceMirrorPlan plan;
      try {
        plan = planSharedSpaceMirror(
          item.direction,
          item.envelope,
          _effectiveConfig(),
          _state.mirror,
        );
      } on SharedSpaceMirrorError catch (error) {
        await _commit((draft) {
          draft.incoming.removeAt(0);
          draft.rejected[item.envelope.id] = SharedSpaceMirrorRejectedInput(
            sequence: item.sequence,
            direction: item.direction,
            envelope: item.envelope,
            code: error.code,
            message: error.toString(),
          );
        });
        onError?.call(error);
        continue;
      }
      await _commit((draft) {
        draft.incoming.removeAt(0);
        if (plan.kind == 'converted') {
          draft.mirror = plan.state;
          draft.outgoing.add(
            SharedSpaceMirrorPendingSubmission(
              sequence: draft.nextSequence++,
              direction: item.direction,
              inputId: item.envelope.id,
              envelope: plan.envelope!,
            ),
          );
        }
      });
    }
  }

  Future<void> _submitOutgoing() async {
    while (_state.outgoing.isNotEmpty) {
      final item = _state.outgoing.first;
      final session = item.direction == 'source-to-shared'
          ? sharedSession
          : sourceSession;
      await session.submit(item.envelope);
      await _commit((draft) => draft.outgoing.removeAt(0));
    }
  }

  Future<void> _flushInternal() async {
    try {
      while (true) {
        final startingChange = _changeCounter;
        await _processIncoming();
        await _submitOutgoing();
        await _pull('source-to-shared');
        await _pull('shared-to-source');
        await _processIncoming();
        await _submitOutgoing();
        await sourceSession.flush();
        await sharedSession.flush();
        await _pull('source-to-shared');
        await _pull('shared-to-source');
        await _processIncoming();
        await _submitOutgoing();
        if (_changeCounter == startingChange) return;
      }
    } catch (error) {
      onError?.call(error);
      rethrow;
    }
  }

  void requestAutomaticFlush() {
    if (!_started) return;
    if (_automaticFlush != null) {
      _flushAgain = true;
      return;
    }
    _automaticFlush = flush()
        .catchError((Object error) => onError?.call(error))
        .whenComplete(() {
          _automaticFlush = null;
          if (_flushAgain) {
            _flushAgain = false;
            requestAutomaticFlush();
          }
        });
  }
}
