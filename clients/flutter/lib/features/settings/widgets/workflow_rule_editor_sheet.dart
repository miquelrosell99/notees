import 'dart:convert';

import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../../data/models/workflow_rule.dart';
import '../../../domain/services/workflow_rule_validation.dart';

typedef WorkflowRuleSubmit = Future<void> Function(Map<String, dynamic> body);

class WorkflowRuleEditorSheet extends StatefulWidget {
  const WorkflowRuleEditorSheet({super.key, this.rule, required this.onSubmit});

  final WorkflowRule? rule;
  final WorkflowRuleSubmit onSubmit;

  @override
  State<WorkflowRuleEditorSheet> createState() =>
      _WorkflowRuleEditorSheetState();
}

class _ActionDraft {
  _ActionDraft({
    required this.type,
    String propertySchemaId = '',
    String value = '',
    String idx = '0',
    String classId = '',
  }) : propertySchemaId = TextEditingController(text: propertySchemaId),
       value = TextEditingController(text: value),
       idx = TextEditingController(text: idx),
       classId = TextEditingController(text: classId);

  String type;
  final TextEditingController propertySchemaId;
  final TextEditingController value;
  final TextEditingController idx;
  final TextEditingController classId;

  void dispose() {
    propertySchemaId.dispose();
    value.dispose();
    idx.dispose();
    classId.dispose();
  }

  Map<String, dynamic> toJson() => type == 'property.set'
      ? {
          'type': type,
          'propertySchemaId': propertySchemaId.text.trim(),
          'value': parseWorkflowActionValue(value.text),
          'idx': int.tryParse(idx.text) ?? -1,
        }
      : {'type': type, 'classId': classId.text.trim()};
}

class _WorkflowRuleEditorSheetState extends State<WorkflowRuleEditorSheet> {
  late final TextEditingController _name;
  late final TextEditingController _criteria;
  late String _trigger;
  late final List<_ActionDraft> _actions;
  String? _error;
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    final rule = widget.rule;
    _name = TextEditingController(text: rule?.name ?? '');
    _criteria = TextEditingController(
      text: rule == null
          ? emptyWorkflowCriteria
          : const JsonEncoder.withIndent('  ').convert(rule.criteria),
    );
    _trigger = rule?.triggerOpType ?? 'object.create';
    _actions = [
      if (rule == null)
        _ActionDraft(type: 'property.set')
      else
        for (final action in rule.actions)
          _ActionDraft(
            type: action.type,
            propertySchemaId: action.data['propertySchemaId'] as String? ?? '',
            value: action.data['value'] == null
                ? ''
                : jsonEncode(action.data['value']),
            idx: '${action.data['idx'] ?? 0}',
            classId: action.data['classId'] as String? ?? '',
          ),
    ];
  }

  @override
  void dispose() {
    _name.dispose();
    _criteria.dispose();
    for (final action in _actions) {
      action.dispose();
    }
    super.dispose();
  }

  Future<void> _save() async {
    final body = <String, dynamic>{
      'name': _name.text.trim(),
      'enabled': widget.rule?.enabled ?? true,
      'trigger': {'opType': _trigger},
      'criteria': _criteria.text,
      'actions': [for (final action in _actions) action.toJson()],
    };
    final error = validateWorkflowRule(
      name: body['name'] as String,
      criteriaText: body['criteria'] as String,
      actions: body['actions'] as List<Map<String, dynamic>>,
    );
    if (error != null) {
      setState(() => _error = error);
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      body['criteria'] = jsonDecode(body['criteria'] as String);
      await widget.onSubmit(body);
    } catch (error) {
      if (mounted) setState(() => _error = error.toString());
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return SafeArea(
      child: SingleChildScrollView(
        padding: EdgeInsets.fromLTRB(
          24,
          0,
          24,
          24 + MediaQuery.viewInsetsOf(context).bottom,
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              widget.rule == null
                  ? 'New workflow rule'
                  : 'Edit rule — ${widget.rule!.name}',
              style: Theme.of(context).textTheme.headlineSmall,
            ),
            const SizedBox(height: 20),
            TextField(
              key: const ValueKey('workflow-rule-name'),
              controller: _name,
              enabled: !_busy,
              decoration: const InputDecoration(
                labelText: 'Name',
                hintText: 'Flag new papers for review',
              ),
            ),
            const SizedBox(height: 12),
            DropdownButtonFormField<String>(
              key: const ValueKey('workflow-rule-trigger'),
              initialValue: _trigger,
              decoration: const InputDecoration(labelText: 'Trigger'),
              items: const [
                DropdownMenuItem(
                  value: 'object.create',
                  child: Text('Node created'),
                ),
                DropdownMenuItem(
                  value: 'property.set',
                  child: Text('Property set'),
                ),
                DropdownMenuItem(
                  value: 'class.assign',
                  child: Text('Class assigned'),
                ),
              ],
              onChanged: _busy
                  ? null
                  : (value) => setState(() => _trigger = value!),
            ),
            const SizedBox(height: 12),
            TextField(
              key: const ValueKey('workflow-rule-criteria'),
              controller: _criteria,
              enabled: !_busy,
              minLines: 7,
              maxLines: 12,
              decoration: const InputDecoration(
                labelText: 'Criteria (QueryAST v2 JSON — no aggregation)',
              ),
            ),
            const SizedBox(height: 20),
            Text(
              'Actions (1–$maxWorkflowActions)',
              style: Theme.of(context).textTheme.titleSmall,
            ),
            const SizedBox(height: 8),
            for (var index = 0; index < _actions.length; index++)
              _buildAction(index, colors),
            Align(
              alignment: Alignment.centerLeft,
              child: TextButton.icon(
                key: const ValueKey('workflow-action-add'),
                onPressed: _busy || _actions.length >= maxWorkflowActions
                    ? null
                    : () => setState(
                        () => _actions.add(_ActionDraft(type: 'property.set')),
                      ),
                icon: Icon(MdiIcons.plus, size: 18),
                label: const Text('Add action'),
              ),
            ),
            if (_error != null)
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Text(_error!, style: TextStyle(color: colors.error)),
              ),
            const SizedBox(height: 16),
            Row(
              mainAxisAlignment: MainAxisAlignment.end,
              children: [
                TextButton(
                  onPressed: _busy ? null : () => Navigator.of(context).pop(),
                  child: const Text('Cancel'),
                ),
                const SizedBox(width: 8),
                FilledButton(
                  key: const ValueKey('workflow-rule-save'),
                  onPressed: _busy ? null : _save,
                  child: Text(_busy ? 'Saving…' : 'Save rule'),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildAction(int index, ColorScheme colors) {
    final action = _actions[index];
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Expanded(
                child: DropdownButtonFormField<String>(
                  key: ValueKey('workflow-action-type-$index'),
                  initialValue: action.type,
                  decoration: InputDecoration(labelText: 'Action ${index + 1}'),
                  items: const [
                    DropdownMenuItem(
                      value: 'property.set',
                      child: Text('Set a property'),
                    ),
                    DropdownMenuItem(
                      value: 'class.assign',
                      child: Text('Assign a class'),
                    ),
                  ],
                  onChanged: _busy
                      ? null
                      : (value) => setState(() => action.type = value!),
                ),
              ),
              IconButton(
                key: ValueKey('workflow-action-remove-$index'),
                tooltip: 'Remove action ${index + 1}',
                onPressed: _busy || _actions.length <= 1
                    ? null
                    : () => setState(() {
                        _actions.removeAt(index).dispose();
                      }),
                icon: Icon(MdiIcons.close, color: colors.onSurfaceVariant),
              ),
            ],
          ),
          if (action.type == 'property.set') ...[
            TextField(
              key: ValueKey('workflow-action-property-$index'),
              controller: action.propertySchemaId,
              enabled: !_busy,
              decoration: const InputDecoration(
                labelText: 'Property schema uuid',
              ),
            ),
            TextField(
              key: ValueKey('workflow-action-value-$index'),
              controller: action.value,
              enabled: !_busy,
              decoration: const InputDecoration(
                labelText: 'Value (JSON, or text)',
                hintText: '"review"',
              ),
            ),
            TextField(
              key: ValueKey('workflow-action-idx-$index'),
              controller: action.idx,
              enabled: !_busy,
              keyboardType: TextInputType.number,
              decoration: const InputDecoration(labelText: 'Slot idx'),
            ),
          ] else
            TextField(
              key: ValueKey('workflow-action-class-$index'),
              controller: action.classId,
              enabled: !_busy,
              decoration: const InputDecoration(labelText: 'Class uuid'),
            ),
        ],
      ),
    );
  }
}
