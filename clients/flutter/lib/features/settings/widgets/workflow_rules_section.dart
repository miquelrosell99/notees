import 'package:flutter/services.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../../../data/models/workflow_rule.dart';
import '../../../data/repositories/workflow_rule_repository.dart';
import '../../../shared/widgets/fleet_card.dart';
import '../../../shared/widgets/section_title.dart';
import '../../auth/providers/auth_provider.dart';
import 'workflow_rule_editor_sheet.dart';

typedef WorkflowRulesLoader = Future<List<WorkflowRule>> Function();
typedef WorkflowRuleCreator =
    Future<WorkflowRule> Function(Map<String, dynamic> body);
typedef WorkflowRulePatcher =
    Future<WorkflowRule> Function(String id, Map<String, dynamic> body);
typedef WorkflowRuleDeleter = Future<void> Function(String id);
typedef WorkflowRunsLoader = Future<List<WorkflowRun>> Function(String id);

class WorkflowRulesSection extends StatefulWidget {
  const WorkflowRulesSection({
    super.key,
    this.repository,
    this.rulesLoader,
    this.creator,
    this.patcher,
    this.deleter,
    this.runsLoader,
  });

  final WorkflowRuleRepository? repository;
  final WorkflowRulesLoader? rulesLoader;
  final WorkflowRuleCreator? creator;
  final WorkflowRulePatcher? patcher;
  final WorkflowRuleDeleter? deleter;
  final WorkflowRunsLoader? runsLoader;

  @override
  State<WorkflowRulesSection> createState() => _WorkflowRulesSectionState();
}

class _WorkflowRulesSectionState extends State<WorkflowRulesSection> {
  late final WorkflowRulesLoader _list;
  late final WorkflowRuleCreator _create;
  late final WorkflowRulePatcher _patch;
  late final WorkflowRuleDeleter _delete;
  late final WorkflowRunsLoader _runs;
  List<WorkflowRule>? _rules;
  final _lastRuns = <String, WorkflowRun>{};
  bool _online = true;
  String? _busyId;

  @override
  void initState() {
    super.initState();
    final repository =
        widget.repository ??
        (widget.rulesLoader == null ||
                widget.creator == null ||
                widget.patcher == null ||
                widget.deleter == null ||
                widget.runsLoader == null
            ? WorkflowRuleRepository(dio: context.read<AuthProvider>().dio!)
            : null);
    _list = widget.rulesLoader ?? repository!.list;
    _create = widget.creator ?? repository!.create;
    _patch = widget.patcher ?? repository!.patch;
    _delete = widget.deleter ?? repository!.delete;
    _runs = widget.runsLoader ?? repository!.runs;
    _refresh();
  }

  Future<void> _refresh() async {
    try {
      final rules = await _list();
      final newest = <String, WorkflowRun>{};
      await Future.wait(
        rules.map((rule) async {
          try {
            final runs = await _runs(rule.id);
            if (runs.isNotEmpty) newest[rule.id] = runs.first;
          } catch (_) {}
        }),
      );
      if (!mounted) return;
      setState(() {
        _rules = rules;
        _lastRuns
          ..clear()
          ..addAll(newest);
        _online = true;
      });
    } catch (_) {
      if (mounted) setState(() => _online = false);
    }
  }

  Future<void> _toggle(WorkflowRule rule) async {
    if (_busyId != null) return;
    HapticFeedback.selectionClick();
    setState(() => _busyId = rule.id);
    try {
      final patched = await _patch(rule.id, {'enabled': !rule.enabled});
      if (!mounted) return;
      setState(() {
        _rules = [
          for (final current in _rules ?? const <WorkflowRule>[])
            current.id == rule.id ? patched : current,
        ];
      });
    } catch (_) {
      if (mounted) setState(() => _online = false);
    } finally {
      if (mounted) setState(() => _busyId = null);
    }
  }

  Future<void> _openEditor([WorkflowRule? rule]) async {
    HapticFeedback.lightImpact();
    await showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      isScrollControlled: true,
      builder: (sheetContext) => WorkflowRuleEditorSheet(
        rule: rule,
        onSubmit: (body) async {
          if (rule == null) {
            await _create(body);
          } else {
            await _patch(rule.id, body);
          }
          if (sheetContext.mounted) Navigator.of(sheetContext).pop();
          await _refresh();
        },
      ),
    );
  }

  Future<void> _confirmDelete(WorkflowRule rule) async {
    final confirmed = await showModalBottomSheet<bool>(
      context: context,
      showDragHandle: true,
      builder: (sheetContext) => SafeArea(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(24, 0, 24, 24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text(
                'Delete ${rule.name}?',
                style: Theme.of(sheetContext).textTheme.headlineSmall,
              ),
              const SizedBox(height: 12),
              const Text(
                'The rule stops running on every device; its run audit stays on the server.',
              ),
              const SizedBox(height: 24),
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  TextButton(
                    onPressed: () => Navigator.of(sheetContext).pop(false),
                    child: const Text('Cancel'),
                  ),
                  const SizedBox(width: 8),
                  FilledButton(
                    key: const ValueKey('workflow-delete-confirm'),
                    onPressed: () => Navigator.of(sheetContext).pop(true),
                    child: const Text('Delete'),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
    if (confirmed != true || !mounted) return;
    HapticFeedback.lightImpact();
    setState(() => _busyId = rule.id);
    try {
      await _delete(rule.id);
      await _refresh();
    } catch (_) {
      if (mounted) setState(() => _online = false);
    } finally {
      if (mounted) setState(() => _busyId = null);
    }
  }

  String _actionSummary(WorkflowAction action) {
    final data = action.data;
    if (action.type == 'property.set') {
      return 'Set property ${(data['propertySchemaId'] as String).substring(0, 8)}';
    }
    return 'Assign class ${(data['classId'] as String).substring(0, 8)}';
  }

  String _runLabel(WorkflowRun run) {
    final outcome = switch (run.outcome) {
      'actions_written' => 'actions written',
      'actions_failed' => 'failed',
      'skipped_loop' => 'skipped (loop)',
      'skipped_depth_cap' => 'skipped (depth)',
      _ => run.outcome,
    };
    final created = DateTime.fromMillisecondsSinceEpoch(run.createdAt);
    return '$outcome · ${created.toString().substring(0, 16)}';
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            Expanded(
              child: SectionTitle(
                icon: MdiIcons.lightningBoltOutline,
                label: 'Automation',
              ),
            ),
            IconButton(
              key: const ValueKey('workflow-refresh'),
              tooltip: 'Refresh rules',
              onPressed: _refresh,
              icon: Icon(MdiIcons.refresh),
            ),
          ],
        ),
        const SizedBox(height: 8),
        Text(
          'Rules run on evaluation clients as envelopes apply. This surface manages their shared definitions and run audit.',
          style: Theme.of(
            context,
          ).textTheme.bodySmall?.copyWith(color: colors.onSurfaceVariant),
        ),
        if (!_online)
          Padding(
            padding: const EdgeInsets.only(top: 8),
            child: Text(
              "Couldn't reach the server${_rules == null ? '' : ' — showing the last synced rules'}. Rules sync when the server answers.",
              style: TextStyle(color: colors.error),
            ),
          ),
        const SizedBox(height: 12),
        if (_rules == null && _online)
          const FleetCard(
            child: Padding(
              padding: EdgeInsets.all(24),
              child: Center(child: CircularProgressIndicator()),
            ),
          )
        else if (_rules != null && _rules!.isEmpty)
          const FleetCard(child: ListTile(title: Text('No rules yet.')))
        else
          for (final rule in _rules ?? const <WorkflowRule>[]) _buildRule(rule),
        const SizedBox(height: 4),
        Align(
          alignment: Alignment.centerLeft,
          child: FilledButton.icon(
            key: const ValueKey('workflow-new-rule'),
            onPressed: _openEditor,
            icon: Icon(MdiIcons.plus, size: 18),
            label: const Text('New rule'),
          ),
        ),
      ],
    );
  }

  Widget _buildRule(WorkflowRule rule) {
    final lastRun = _lastRuns[rule.id];
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: FleetCard(
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Expanded(
                    child: Text(
                      rule.name,
                      style: Theme.of(context).textTheme.titleSmall,
                    ),
                  ),
                  Chip(
                    label: Text(rule.enabled ? 'Active' : 'Paused'),
                    visualDensity: VisualDensity.compact,
                  ),
                  Switch(
                    key: ValueKey('workflow-enabled-${rule.id}'),
                    value: rule.enabled,
                    onChanged: _busyId == null ? (_) => _toggle(rule) : null,
                  ),
                ],
              ),
              Text(
                '${_triggerLabel(rule.triggerOpType)} · ${rule.actions.map(_actionSummary).join('; ')}',
                style: Theme.of(context).textTheme.bodySmall,
              ),
              Text(
                lastRun == null
                    ? 'Never run'
                    : 'Last run: ${_runLabel(lastRun)}',
                style: Theme.of(context).textTheme.bodySmall,
              ),
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  TextButton(
                    key: ValueKey('workflow-edit-${rule.id}'),
                    onPressed: _busyId == null ? () => _openEditor(rule) : null,
                    child: const Text('Edit'),
                  ),
                  TextButton(
                    key: ValueKey('workflow-delete-${rule.id}'),
                    onPressed: _busyId == null
                        ? () => _confirmDelete(rule)
                        : null,
                    child: _busyId == rule.id
                        ? const SizedBox(
                            width: 18,
                            height: 18,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : const Text('Delete'),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }

  String _triggerLabel(String opType) => switch (opType) {
    'object.create' => 'Node created',
    'property.set' => 'Property set',
    'class.assign' => 'Class assigned',
    _ => opType,
  };
}
