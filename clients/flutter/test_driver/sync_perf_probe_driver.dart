import 'dart:convert';
import 'dart:io';

import 'package:integration_test/integration_test_driver.dart';

Future<void> main() {
  return integrationDriver(
    responseDataCallback: (Map<String, dynamic>? data) async {
      if (data == null || data.isEmpty) {
        throw StateError('Sync perf probe returned empty reportData');
      }
      final failures = <String>[];
      double asDouble(Object? v) => (v as num).toDouble();

      void check(bool ok, String label, Object? detail) {
        final status = ok ? 'PASS' : 'FAIL';
        stdout.writeln('SYNC-PERF-CHECK $status $label ($detail)');
        if (!ok) failures.add('$label ($detail)');
      }

      if (data.containsKey('cold-1000-no-checkpoint')) {
        final cold1000 = (data['cold-1000-no-checkpoint'] as Map)
            .cast<String, dynamic>();
        final coldWall = asDouble(cold1000['wallMs']);
        check(
          coldWall < 21748.0 / 5,
          '1,000-envelope cold replay >= 5x faster than 21,748 ms audit baseline',
          'wallMs=$coldWall target<${21748.0 / 5}',
        );
        check(
          (cold1000['nodesRestored'] as num) == 1000,
          'cold replay restored all 1,000 nodes',
          cold1000['nodesRestored'],
        );
      }

      if (data.containsKey('cold-1000-with-checkpoint')) {
        final coldCkpt = (data['cold-1000-with-checkpoint'] as Map)
            .cast<String, dynamic>();
        check(
          (coldCkpt['checkpointUploads'] as num) >= 1,
          'cold checkpoint published after pull when relay had none',
          'pullWallMs=${coldCkpt['wallMs']} checkpointMs=${coldCkpt['checkpointMs']} uploads=${coldCkpt['checkpointUploads']}',
        );
      }

      if (data.containsKey('decrypt-64mib-off-isolate')) {
        final dec = (data['decrypt-64mib-off-isolate'] as Map)
            .cast<String, dynamic>();
        check(
          asDouble(dec['maxEventLoopLagMs']) < 100,
          '64 MiB decrypt max event-loop lag < 100 ms',
          'maxEventLoopLagMs=${dec['maxEventLoopLagMs']} decryptWallMs=${dec['decryptWallMs']}',
        );
        check(
          dec['roundTripOk'] == true,
          '64 MiB decrypt byte-identical round trip',
          dec['roundTripOk'],
        );
      }

      if (data.containsKey('snapshot-restore-1000-plus-50-tail')) {
        final restore = (data['snapshot-restore-1000-plus-50-tail'] as Map)
            .cast<String, dynamic>();
        check(
          (restore['nodesRestored'] as num) == 1050 &&
              (restore['cursorSeq'] as num) == 1050,
          'snapshot restore + tail converges at cursor 1050 with 1,050 nodes',
          'nodes=${restore['nodesRestored']} cursor=${restore['cursorSeq']} wallMs=${restore['wallMs']}',
        );
      }

      if (data.containsKey('dependency-heavy')) {
        final dep = (data['dependency-heavy'] as Map).cast<String, dynamic>();
        check(
          asDouble(dep['attemptsRatio100to50']) <= 2.5,
          'dependency-heavy drain attempts grow linearly (ratio <= 2.5)',
          dep['attemptsRatio100to50'],
        );
      }

      if (data.containsKey('workflow-enabled')) {
        final wf = (data['workflow-enabled'] as Map).cast<String, dynamic>();
        check(
          (wf['historicalRuleBatchPushes'] as num) == 0 &&
              (wf['historicalWorkflowEvalCalls'] as num) == 0,
          'fresh bootstrap authors zero historical workflow actions',
          'histPushes=${wf['historicalRuleBatchPushes']} histEvalCalls=${wf['historicalWorkflowEvalCalls']} livePushes=${wf['liveRuleBatchPushes']}',
        );
      }

      if (data.containsKey('outbox-heavy-300')) {
        final outbox = (data['outbox-heavy-300'] as Map)
            .cast<String, dynamic>();
        check(
          (outbox['postAckDerivedReapplies'] as num) == 0 &&
              (outbox['pendingAfter'] as num) == 0 &&
              (outbox['acknowledged'] as num) == 300,
          'outbox-heavy 300 acks apply zero derived reapplications after ack',
          'flushWallMs=${outbox['flushWallMs']} reapplies=${outbox['postAckDerivedReapplies']}',
        );
      }

      if (data.containsKey('steady-state-20-edits-checkpoint-throttle')) {
        final steady =
            (data['steady-state-20-edits-checkpoint-throttle'] as Map)
                .cast<String, dynamic>();
        check(
          (steady['putsAfter20Edits'] as num) ==
                  (steady['firstCheckpointPuts'] as num) &&
              (steady['firstCheckpointPuts'] as num) == 1,
          'steady-state 20 edits publish at most one checkpoint inside 6h interval',
          'firstPuts=${steady['firstCheckpointPuts']} endPuts=${steady['putsAfter20Edits']} avgCycleMs=${steady['avgCycleMs']} maxLagMs=${steady['maxEventLoopLagMs']}',
        );
      }

      for (final key in data.keys) {
        if (key.startsWith('cold-') &&
            key != 'cold-1000-no-checkpoint' &&
            key != 'cold-1000-with-checkpoint') {
          final row = (data[key] as Map).cast<String, dynamic>();
          stdout.writeln(
            'SYNC-PERF-INFO large cold replay $key wallMs=${row['wallMs']} maxLagMs=${row['maxEventLoopLagMs']} sql=${row['sqlStatements']}',
          );
        }
      }

      stdout.writeln('SYNC-PERF-ALL-RESULTS');
      stdout.writeln(const JsonEncoder.withIndent('  ').convert(data));

      if (failures.isNotEmpty) {
        throw StateError(
          'Sync performance acceptance failures: ${failures.join('; ')}',
        );
      }
    },
  );
}
