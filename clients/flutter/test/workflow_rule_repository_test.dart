import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/repositories/workflow_rule_repository.dart';

void main() {
  test('rule CRUD and newest-run reads use the coordination API', () async {
    final rule = {
      'id': 'rule-1',
      'workspaceId': 'workspace-1',
      'name': 'Review papers',
      'enabled': true,
      'trigger': {'opType': 'object.create'},
      'criteria': {
        'version': 2,
        'scope': {'type': 'entire_workspace'},
        'root': {'type': 'group', 'logic': 'and', 'children': []},
      },
      'actions': [
        {
          'type': 'class.assign',
          'classId': '00000000-0000-7000-8000-000000000002',
        },
      ],
      'createdAt': 1000,
      'updatedAt': 1000,
    };
    final requests = <RequestOptions>[];
    final dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) {
          requests.add(options);
          handler.resolve(
            Response(
              requestOptions: options,
              data: switch ((options.method, options.path)) {
                ('GET', '/workflows') => {
                  'rules': [rule],
                },
                ('POST', '/workflows') => {'rule': rule},
                ('PATCH', '/workflows/rule-1') => {
                  'rule': {...rule, 'enabled': false},
                },
                ('DELETE', '/workflows/rule-1') => {'ok': true},
                ('POST', '/workflows/rule-1/runs') => {'ok': true, 'count': 1},
                ('GET', '/workflows/rule-1/runs') => {
                  'runs': [
                    {
                      'id': 'run-1',
                      'ruleId': 'rule-1',
                      'triggerEnvelopeId': 'envelope-1',
                      'nodeId': 'node-1',
                      'actionsWritten': [
                        {'opType': 'object.create', 'envelopeId': 'action-1'},
                      ],
                      'outcome': 'actions_written',
                      'detail': null,
                      'createdAt': 2000,
                    },
                  ],
                },
                _ => throw StateError(
                  'Unexpected ${options.method} ${options.path}',
                ),
              },
            ),
          );
        },
      ),
    );
    final repository = WorkflowRuleRepository(dio: dio);
    final body = {
      'name': 'Review papers',
      'enabled': true,
      'trigger': {'opType': 'object.create'},
      'criteria': rule['criteria'],
      'actions': rule['actions'],
    };

    expect((await repository.list()).single.name, 'Review papers');
    expect((await repository.create(body)).id, 'rule-1');
    expect(
      (await repository.patch('rule-1', {'enabled': false})).enabled,
      isFalse,
    );
    await repository.delete('rule-1');
    final uploadedRun = {
      'triggerEnvelopeId': 'envelope-1',
      'nodeId': 'node-1',
      'actionsWritten': [
        {'opType': 'object.create', 'envelopeId': 'action-1'},
      ],
      'outcome': 'actions_written',
      'detail': null,
    };
    await repository.recordRuns('rule-1', [uploadedRun]);
    final runs = await repository.runs('rule-1');
    expect(runs.single.outcome, 'actions_written');
    expect(runs.single.actionsWritten.single['envelopeId'], 'action-1');

    expect(requests.map((request) => request.method), [
      'GET',
      'POST',
      'PATCH',
      'DELETE',
      'POST',
      'GET',
    ]);
    expect(requests[1].data, body);
    expect(requests[2].data, {'enabled': false});
    expect(requests[4].data, {
      'runs': [uploadedRun],
    });
  });
}
