import 'package:dio/dio.dart';

import '../models/workflow_rule.dart';

class WorkflowRuleRepository {
  const WorkflowRuleRepository({required this.dio});

  final Dio dio;

  Future<List<WorkflowRule>> list() async {
    final response = await dio.get<Map<String, dynamic>>('/workflows');
    final rows = response.data?['rules'] as List<dynamic>? ?? const [];
    return rows
        .map(
          (row) => WorkflowRule.fromJson((row as Map).cast<String, dynamic>()),
        )
        .toList();
  }

  Future<WorkflowRule> create(Map<String, dynamic> body) async {
    final response = await dio.post<Map<String, dynamic>>(
      '/workflows',
      data: body,
    );
    return WorkflowRule.fromJson(
      (response.data!['rule'] as Map).cast<String, dynamic>(),
    );
  }

  Future<WorkflowRule> patch(String id, Map<String, dynamic> body) async {
    final response = await dio.patch<Map<String, dynamic>>(
      '/workflows/$id',
      data: body,
    );
    return WorkflowRule.fromJson(
      (response.data!['rule'] as Map).cast<String, dynamic>(),
    );
  }

  Future<void> delete(String id) async {
    await dio.delete<void>('/workflows/$id');
  }

  Future<void> recordRuns(
    String ruleId,
    List<Map<String, dynamic>> runs,
  ) async {
    await dio.post<void>('/workflows/$ruleId/runs', data: {'runs': runs});
  }

  Future<List<WorkflowRun>> runs(String ruleId) async {
    final response = await dio.get<Map<String, dynamic>>(
      '/workflows/$ruleId/runs',
    );
    final rows = response.data?['runs'] as List<dynamic>? ?? const [];
    return rows
        .map(
          (row) => WorkflowRun.fromJson((row as Map).cast<String, dynamic>()),
        )
        .toList();
  }
}
