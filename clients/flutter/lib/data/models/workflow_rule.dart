class WorkflowAction {
  const WorkflowAction(this.data);

  final Map<String, dynamic> data;

  String get type => data['type'] as String;

  factory WorkflowAction.fromJson(Map<String, dynamic> json) =>
      WorkflowAction(Map<String, dynamic>.from(json));
}

class WorkflowRule {
  const WorkflowRule({
    required this.id,
    required this.workspaceId,
    required this.name,
    required this.enabled,
    required this.triggerOpType,
    required this.criteria,
    required this.actions,
    required this.createdAt,
    required this.updatedAt,
  });

  final String id;
  final String workspaceId;
  final String name;
  final bool enabled;
  final String triggerOpType;
  final dynamic criteria;
  final List<WorkflowAction> actions;
  final int createdAt;
  final int updatedAt;

  factory WorkflowRule.fromJson(Map<String, dynamic> json) => WorkflowRule(
    id: json['id'] as String,
    workspaceId: json['workspaceId'] as String,
    name: json['name'] as String,
    enabled: json['enabled'] as bool,
    triggerOpType: (json['trigger'] as Map)['opType'] as String,
    criteria: json['criteria'],
    actions: [
      for (final action in json['actions'] as List)
        WorkflowAction.fromJson((action as Map).cast<String, dynamic>()),
    ],
    createdAt: (json['createdAt'] as num).toInt(),
    updatedAt: (json['updatedAt'] as num).toInt(),
  );
}

class WorkflowRun {
  const WorkflowRun({
    required this.id,
    required this.ruleId,
    required this.triggerEnvelopeId,
    required this.nodeId,
    required this.actionsWritten,
    required this.outcome,
    required this.createdAt,
    this.detail,
  });

  final String id;
  final String ruleId;
  final String triggerEnvelopeId;
  final String nodeId;
  final List<Map<String, dynamic>> actionsWritten;
  final String outcome;
  final int createdAt;
  final String? detail;

  factory WorkflowRun.fromJson(Map<String, dynamic> json) => WorkflowRun(
    id: json['id'] as String,
    ruleId: json['ruleId'] as String,
    triggerEnvelopeId: json['triggerEnvelopeId'] as String,
    nodeId: json['nodeId'] as String,
    actionsWritten: [
      for (final action in json['actionsWritten'] as List)
        (action as Map).cast<String, dynamic>(),
    ],
    outcome: json['outcome'] as String,
    createdAt: (json['createdAt'] as num).toInt(),
    detail: json['detail'] as String?,
  );
}
