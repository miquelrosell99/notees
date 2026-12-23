import 'package:flutter/services.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../../../domain/services/workflow_service.dart';
import '../../../shared/widgets/fleet_card.dart';
import '../../../shared/widgets/section_title.dart';
import '../../auth/providers/auth_provider.dart';

typedef WorkflowStateLoader = Future<WorkflowState> Function();
typedef WorkflowMaterializer = Future<void> Function(String target);
typedef WorkflowInstanceCountLoader = Future<int> Function();

class WorkflowsSettingsSection extends StatefulWidget {
  const WorkflowsSettingsSection({
    super.key,
    this.service,
    this.stateLoader,
    this.materialize,
    this.instanceCount,
  });

  final WorkflowService? service;
  final WorkflowStateLoader? stateLoader;
  final WorkflowMaterializer? materialize;
  final WorkflowInstanceCountLoader? instanceCount;

  @override
  State<WorkflowsSettingsSection> createState() =>
      _WorkflowsSettingsSectionState();
}

class _WorkflowsSettingsSectionState extends State<WorkflowsSettingsSection> {
  late final WorkflowStateLoader _readState;
  late final WorkflowMaterializer _materializeWorkflow;
  late final WorkflowInstanceCountLoader _readInstanceCount;
  WorkflowState _state = WorkflowState.available;
  bool _loading = true;
  bool _busy = false;
  String? _error;

  static const _powers = [
    'Synthesis, comparison, and per-project source-instance classes',
    'Question status + source definition fields',
    'The writing-plan and comparison templates',
  ];

  @override
  void initState() {
    super.initState();
    final service =
        widget.service ??
        (widget.stateLoader == null ||
                widget.materialize == null ||
                widget.instanceCount == null
            ? WorkflowService(context.read<AuthProvider>().syncService!)
            : null);
    _readState = widget.stateLoader ?? () => service!.state();
    _materializeWorkflow = widget.materialize ?? service!.materialize;
    _readInstanceCount = widget.instanceCount ?? service!.instanceCount;
    _load();
  }

  Future<void> _load() async {
    try {
      final state = await _readState();
      if (!mounted) return;
      setState(() {
        _state = state;
        _loading = false;
        _error = null;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = error.toString();
      });
    }
  }

  Future<void> _materialize(String target) async {
    if (_busy) return;
    HapticFeedback.lightImpact();
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await _materializeWorkflow(target);
      final state = await _readState();
      if (!mounted) return;
      setState(() => _state = state);
    } catch (error) {
      if (mounted) setState(() => _error = error.toString());
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _requestDisable() async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    int instances;
    try {
      instances = await _readInstanceCount();
    } catch (error) {
      if (mounted) {
        setState(() {
          _busy = false;
          _error = error.toString();
        });
      }
      return;
    }
    if (!mounted) return;
    setState(() => _busy = false);
    if (instances == 0) {
      await _materialize('disabled');
      return;
    }
    final confirmed = await showModalBottomSheet<bool>(
      context: context,
      showDragHandle: true,
      isScrollControlled: true,
      builder: (sheetContext) {
        final noun = instances == 1 ? 'node carries' : 'nodes carry';
        return SafeArea(
          child: SingleChildScrollView(
            padding: EdgeInsets.fromLTRB(
              24,
              0,
              24,
              24 + MediaQuery.viewInsetsOf(sheetContext).bottom,
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Text(
                  'Disable Research?',
                  style: Theme.of(sheetContext).textTheme.headlineSmall,
                ),
                const SizedBox(height: 12),
                Text(
                  '$instances $noun this vocabulary; they keep it — the vocabulary hides from pickers.',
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
                      key: const ValueKey('research-disable-confirm'),
                      onPressed: () => Navigator.of(sheetContext).pop(true),
                      child: const Text('Disable'),
                    ),
                  ],
                ),
              ],
            ),
          ),
        );
      },
    );
    if (confirmed == true) await _materialize('disabled');
  }

  String get _stateLabel => switch (_state) {
    WorkflowState.available => 'Available',
    WorkflowState.installed => 'Installed',
    WorkflowState.disabled => 'Disabled',
  };

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        SectionTitle(icon: MdiIcons.sitemapOutline, label: 'Workflows'),
        const SizedBox(height: 8),
        Text(
          'Workflows install a documented vocabulary — classes, property schemas, and starter templates — as ordinary user-space nodes. Everything they install stays yours to rename and edit; disabling hides the vocabulary from pickers and hubs without touching your data.',
          style: Theme.of(context).textTheme.bodySmall?.copyWith(
            color: Theme.of(context).colorScheme.onSurfaceVariant,
          ),
        ),
        const SizedBox(height: 12),
        FleetCard(
          child: Padding(
            padding: const EdgeInsets.all(16),
            child: _loading
                ? const Center(
                    child: Padding(
                      padding: EdgeInsets.all(16),
                      child: CircularProgressIndicator(),
                    ),
                  )
                : Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Row(
                        children: [
                          Expanded(
                            child: Text(
                              'Research',
                              style: Theme.of(context).textTheme.titleMedium,
                            ),
                          ),
                          Chip(
                            key: const ValueKey('research-workflow-state'),
                            label: Text(_stateLabel),
                            visualDensity: VisualDensity.compact,
                          ),
                        ],
                      ),
                      const SizedBox(height: 12),
                      for (final power in _powers)
                        Padding(
                          padding: const EdgeInsets.only(bottom: 6),
                          child: Row(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              const Text('•  '),
                              Expanded(child: Text(power)),
                            ],
                          ),
                        ),
                      if (_error != null)
                        Padding(
                          padding: const EdgeInsets.only(top: 8),
                          child: Row(
                            children: [
                              Expanded(
                                child: Text(
                                  _error!,
                                  style: TextStyle(
                                    color: Theme.of(context).colorScheme.error,
                                  ),
                                ),
                              ),
                              TextButton(
                                onPressed: _busy ? null : _load,
                                child: const Text('Retry'),
                              ),
                            ],
                          ),
                        ),
                      const SizedBox(height: 8),
                      Align(
                        alignment: Alignment.centerRight,
                        child: _busy
                            ? const SizedBox(
                                width: 24,
                                height: 24,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                ),
                              )
                            : _state == WorkflowState.installed
                            ? OutlinedButton.icon(
                                key: const ValueKey('research-workflow-toggle'),
                                onPressed: _requestDisable,
                                icon: Icon(MdiIcons.archiveOutline, size: 18),
                                label: const Text('Disable'),
                              )
                            : FilledButton.icon(
                                key: const ValueKey('research-workflow-toggle'),
                                onPressed: () => _materialize('enabled'),
                                icon: Icon(MdiIcons.check, size: 18),
                                label: Text(
                                  _state == WorkflowState.disabled
                                      ? 'Re-enable'
                                      : 'Enable',
                                ),
                              ),
                      ),
                    ],
                  ),
          ),
        ),
      ],
    );
  }
}
