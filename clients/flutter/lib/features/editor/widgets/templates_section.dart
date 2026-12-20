import 'package:flutter/services.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../../core/utils/node_icon.dart';
import '../../../data/models/node.dart';
import '../../../domain/services/template_service.dart';
import '../../../shared/widgets/fleet_card.dart';
import '../../../shared/widgets/node_picker.dart';
import 'page_context_section.dart';

class TemplatesSection extends StatefulWidget {
  const TemplatesSection({
    super.key,
    required this.bindings,
    required this.onSearchTemplates,
    required this.onBind,
    required this.onUnbind,
    required this.onApply,
    required this.onOpen,
  });

  final List<TemplateBinding> bindings;
  final Future<List<Node>> Function(String query) onSearchTemplates;
  final Future<void> Function(Node template) onBind;
  final Future<void> Function(TemplateBinding binding) onUnbind;
  final Future<void> Function(TemplateBinding binding, Node target) onApply;
  final ValueChanged<String> onOpen;

  @override
  State<TemplatesSection> createState() => _TemplatesSectionState();
}

class _TemplatesSectionState extends State<TemplatesSection> {
  bool _busy = false;

  Future<void> _run(Future<void> Function() action) async {
    if (_busy) return;
    HapticFeedback.lightImpact();
    setState(() => _busy = true);
    try {
      await action();
    } catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text('Template action failed: $error')));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _pickBinding() async {
    final template = await showModalBottomSheet<Node>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (_) => FractionallySizedBox(
        heightFactor: 0.7,
        child: _TemplatePickerSheet(onSearch: widget.onSearchTemplates),
      ),
    );
    if (template != null && mounted) {
      await _run(() => widget.onBind(template));
    }
  }

  Future<void> _pickApplyTarget(TemplateBinding binding) async {
    final target = await NodePicker.show(context);
    if (target == null || !mounted) return;
    if (target.uuid == binding.node.uuid) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Choose a node other than the template')),
      );
      return;
    }
    await _run(() => widget.onApply(binding, target));
  }

  @override
  Widget build(BuildContext context) {
    return PageContextSection(
      title: 'Templates',
      icon: MdiIcons.clipboardTextOutline,
      count: widget.bindings.length,
      initiallyExpanded: widget.bindings.isEmpty,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          for (final binding in widget.bindings)
            Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: FleetCard(
                padding: EdgeInsets.zero,
                child: ListTile(
                  key: ValueKey('template-card-${binding.node.uuid}'),
                  leading: NodeIcon(
                    iconField: binding.node.icon,
                    fallbackIcon: MdiIcons.clipboardTextOutline,
                  ),
                  title: Text(
                    binding.node.displayName,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                  ),
                  onTap: () => widget.onOpen(binding.node.uuid),
                  trailing: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      IconButton(
                        key: ValueKey('apply-template-${binding.node.uuid}'),
                        onPressed: _busy
                            ? null
                            : () => _pickApplyTarget(binding),
                        tooltip: 'Apply ${binding.node.displayName} to a node',
                        icon: Icon(MdiIcons.clipboardArrowDownOutline),
                      ),
                      IconButton(
                        key: ValueKey('unbind-template-${binding.node.uuid}'),
                        onPressed: _busy
                            ? null
                            : () => _run(() => widget.onUnbind(binding)),
                        tooltip: 'Unbind ${binding.node.displayName}',
                        icon: Icon(MdiIcons.close),
                      ),
                    ],
                  ),
                ),
              ),
            ),
          if (_busy)
            const Padding(
              padding: EdgeInsets.only(bottom: 8),
              child: LinearProgressIndicator(minHeight: 2),
            ),
          Align(
            alignment: Alignment.centerLeft,
            child: ActionChip(
              avatar: Icon(MdiIcons.plus, size: 18),
              label: const Text('Bind template'),
              onPressed: _busy ? null : _pickBinding,
            ),
          ),
        ],
      ),
    );
  }
}

class _TemplatePickerSheet extends StatefulWidget {
  const _TemplatePickerSheet({required this.onSearch});

  final Future<List<Node>> Function(String query) onSearch;

  @override
  State<_TemplatePickerSheet> createState() => _TemplatePickerSheetState();
}

class _TemplatePickerSheetState extends State<_TemplatePickerSheet> {
  final _controller = TextEditingController();
  List<Node> _results = const [];
  bool _loading = true;
  int _request = 0;

  @override
  void initState() {
    super.initState();
    _search();
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  Future<void> _search() async {
    final request = ++_request;
    setState(() => _loading = true);
    final results = await widget.onSearch(_controller.text);
    if (!mounted || request != _request) return;
    setState(() {
      _results = results;
      _loading = false;
    });
  }

  @override
  Widget build(BuildContext context) {
    return SafeArea(
      child: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  'Bind template',
                  style: Theme.of(context).textTheme.titleLarge,
                ),
                const SizedBox(height: 12),
                TextField(
                  controller: _controller,
                  autofocus: true,
                  decoration: const InputDecoration(
                    hintText: 'Search templates',
                    prefixIcon: Icon(Icons.search),
                  ),
                  onChanged: (_) => _search(),
                ),
              ],
            ),
          ),
          Expanded(
            child: _loading
                ? const Center(child: CircularProgressIndicator())
                : _results.isEmpty
                ? const Center(child: Text('No templates found'))
                : ListView.builder(
                    itemCount: _results.length,
                    itemBuilder: (context, index) {
                      final template = _results[index];
                      return ListTile(
                        key: ValueKey('template-pick-${template.uuid}'),
                        leading: NodeIcon(
                          iconField: template.icon,
                          fallbackIcon: MdiIcons.clipboardTextOutline,
                        ),
                        title: Text(template.displayName),
                        onTap: () => Navigator.of(context).pop(template),
                      );
                    },
                  ),
          ),
        ],
      ),
    );
  }
}
