import 'dart:async';

import '../../data/local/app_database.dart';
import '../../data/models/workflow_rule.dart';
import '../models/relay/operation_envelope.dart';
import '../query/query_ast.dart';
import '../query/query_compiler.dart';
import 'workflow_rule_validation.dart';
import 'sync_metrics.dart';

const rulesEngineClient = 'rules-engine';
const workflowMaxDepth = 1;

final _workflowUuidPattern = RegExp(
  r'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
);

typedef WorkflowRulesLoader = Future<List<WorkflowRule>> Function();
typedef WorkflowActionsWriter =
    Future<Set<String>> Function(List<OperationEnvelope> envelopes);
typedef WorkflowEnvelopeFactory =
    Future<OperationEnvelope> Function({
      required String opType,
      required Map<String, dynamic> payload,
      required List<String> affectedNodeIds,
    });
typedef WorkflowRunRecorder =
    FutureOr<void> Function(WorkflowEvaluationRun run);

class WorkflowEvaluationRun {
  const WorkflowEvaluationRun({
    required this.ruleId,
    required this.workspaceId,
    required this.triggerEnvelopeId,
    required this.nodeId,
    required this.actionsWritten,
    required this.outcome,
    this.detail,
  });

  final String ruleId;
  final String workspaceId;
  final String triggerEnvelopeId;
  final String nodeId;
  final List<Map<String, dynamic>> actionsWritten;
  final String outcome;
  final String? detail;

  Map<String, dynamic> toJson() => {
    'triggerEnvelopeId': triggerEnvelopeId,
    'nodeId': nodeId,
    'actionsWritten': actionsWritten,
    'outcome': outcome,
    'detail': detail,
  };
}

class WorkflowEvaluator {
  WorkflowEvaluator({
    required this._database,
    required this._workspaceId,
    required this._rules,
    required this._writeActions,
    required this._makeEnvelope,
    required this._recordRun,
  });

  final AppDatabase _database;
  final String _workspaceId;
  final WorkflowRulesLoader _rules;
  final WorkflowActionsWriter _writeActions;
  final WorkflowEnvelopeFactory _makeEnvelope;
  final WorkflowRunRecorder _recordRun;
  final _runs = <WorkflowEvaluationRun>[];
  final _causedChains = <String, Set<String>>{};
  final _completedTriggers = <String>{};

  List<WorkflowEvaluationRun> get runLog => List.unmodifiable(_runs);

  void reset() {
    _runs.clear();
    _causedChains.clear();
    _completedTriggers.clear();
  }

  Future<void> evaluate(List<OperationEnvelope> batch) async {
    final sw = Stopwatch()..start();
    try {
      await _evaluateBatch(batch);
    } finally {
      SyncMetrics.instance.record('workflow.evaluate', sw.elapsedMicroseconds, items: batch.length);
    }
  }

  Future<void> _evaluateBatch(List<OperationEnvelope> batch) async {
    late final List<WorkflowRule> rules;
    try {
      rules = (await _rules()).where((rule) => rule.enabled).toList();
    } catch (_) {
      return;
    }
    if (rules.isEmpty || batch.isEmpty) return;
    final compiled = <({WorkflowRule rule, CompiledQuery query})>[];
    for (final rule in rules) {
      try {
        final ast = QueryAst.parse(rule.criteria);
        if (ast.aggregation != null) continue;
        compiled.add((rule: rule, query: compile(ast)));
      } catch (_) {}
    }
    final batchChain = <String>{};
    for (final envelope in batch) {
      final inherited = _causedChains.remove(envelope.id) ?? <String>{};
      final depth = envelope.client == rulesEngineClient ? 1 : 0;
      final candidates = _affectedNodeCandidates(envelope);
      if (candidates.isEmpty) continue;
      for (final entry in compiled) {
        if (!_triggerMatches(entry.rule.triggerOpType, envelope)) continue;
        final pending = <String>[
          for (final nodeId in candidates)
            if (!_completedTriggers.contains('${entry.rule.id}:${envelope.id}:$nodeId'))
              nodeId,
        ];
        if (pending.isEmpty) continue;
        final matchedIds = <String>{};
        for (var i = 0; i < pending.length; i += 400) {
          final end = i + 400 < pending.length ? i + 400 : pending.length;
          final slice = pending.sublist(i, end);
          final ph = slice.map((_) => '?').join(',');
          try {
            final db = await _database.executor;
            SyncMetrics.instance.increment('workflow.match_queries');
            final rows = await db.rawQuery(
              'SELECT q.uuid FROM (${entry.query.sql}) q WHERE q.uuid IN ($ph)',
              [...entry.query.params, ...slice],
            );
            for (final r in rows) {
              matchedIds.add(r['uuid'] as String);
            }
          } catch (_) {}
        }
        for (final nodeId in pending) {
          if (!matchedIds.contains(nodeId)) continue;
          final triggerIdentity = '${entry.rule.id}:${envelope.id}:$nodeId';
          if (!_completedTriggers.add(triggerIdentity)) continue;
          final fired = await _fire(
            entry.rule,
            envelope,
            nodeId,
            depth,
            inherited,
            batchChain,
          );
          if (fired) batchChain.add(entry.rule.id);
        }
      }
    }
  }

  bool _triggerMatches(String trigger, OperationEnvelope envelope) {
    if (envelope.opType == trigger) return true;
    if (trigger != 'class.assign' || envelope.opType != 'object.create') {
      return false;
    }
    final classIds = envelope.payload['classIds'];
    return classIds is List && classIds.isNotEmpty;
  }

  List<String> _affectedNodeCandidates(OperationEnvelope envelope) {
    final ids = <String>{};
    for (final id in envelope.affectedNodeIds) {
      if (_workflowUuidPattern.hasMatch(id)) ids.add(id);
    }
    for (final key in ['objectId', 'classId']) {
      final value = envelope.payload[key];
      if (value is String && _workflowUuidPattern.hasMatch(value)) {
        ids.add(value);
      }
    }
    return ids.toList();
  }

  Future<bool> _fire(
    WorkflowRule rule,
    OperationEnvelope envelope,
    String nodeId,
    int depth,
    Set<String> inherited,
    Set<String> batchChain,
  ) async {
    final chain = <String>{...inherited, ...batchChain};
    if (chain.contains(rule.id)) {
      await _record(
        WorkflowEvaluationRun(
          ruleId: rule.id,
          workspaceId: _workspaceId,
          triggerEnvelopeId: envelope.id,
          nodeId: nodeId,
          actionsWritten: const [],
          outcome: 'skipped_loop',
          detail:
              'the rule already fired on this causal chain — engine envelopes never re-trigger the same rule',
        ),
      );
      return false;
    }
    if (depth >= workflowMaxDepth) {
      await _record(
        WorkflowEvaluationRun(
          ruleId: rule.id,
          workspaceId: _workspaceId,
          triggerEnvelopeId: envelope.id,
          nodeId: nodeId,
          actionsWritten: const [],
          outcome: 'skipped_depth_cap',
          detail: 'rule chains beyond depth $workflowMaxDepth do not execute',
        ),
      );
      return false;
    }
    final envelopes = <OperationEnvelope>[];
    for (final action in rule.actions) {
      envelopes.add(
        await _makeEnvelope(
          opType: workflowActionOpType(action.data),
          payload: workflowActionPayload(action.data, nodeId),
          affectedNodeIds: [nodeId],
        ),
      );
    }
    final nextChain = <String>{...chain, rule.id};
    for (final actionEnvelope in envelopes) {
      _causedChains[actionEnvelope.id] = nextChain;
    }
    try {
      final savedIds = await _writeActions(envelopes);
      await _record(
        WorkflowEvaluationRun(
          ruleId: rule.id,
          workspaceId: _workspaceId,
          triggerEnvelopeId: envelope.id,
          nodeId: nodeId,
          actionsWritten: [
            for (final actionEnvelope in envelopes)
              if (savedIds.contains(actionEnvelope.id))
                {
                  'opType': actionEnvelope.opType,
                  'envelopeId': actionEnvelope.id,
                },
          ],
          outcome: 'actions_written',
        ),
      );
      return true;
    } catch (error) {
      await _record(
        WorkflowEvaluationRun(
          ruleId: rule.id,
          workspaceId: _workspaceId,
          triggerEnvelopeId: envelope.id,
          nodeId: nodeId,
          actionsWritten: const [],
          outcome: 'actions_failed',
          detail: error.toString(),
        ),
      );
      return false;
    }
  }

  Future<void> _record(WorkflowEvaluationRun run) async {
    _runs.add(run);
    if (_runs.length > 200) _runs.removeRange(0, _runs.length - 200);
    try {
      await Future<void>.sync(() => _recordRun(run));
    } catch (_) {}
  }
}
