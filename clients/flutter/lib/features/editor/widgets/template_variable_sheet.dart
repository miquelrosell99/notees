import 'package:material_ui/material_ui.dart';

import '../../../domain/services/template_service.dart';
import '../../home/providers/open_nodes_provider.dart';

class TemplateVariableSheet extends StatefulWidget {
  const TemplateVariableSheet({
    super.key,
    required this.templateName,
    required this.variableNames,
    required this.dynamicValues,
  });

  final String templateName;
  final List<String> variableNames;
  final Map<String, String> dynamicValues;

  static Future<Map<String, String>?> show(
    BuildContext context, {
    required String templateName,
    required List<String> variableNames,
    required Map<String, String> dynamicValues,
  }) => showModalBottomSheet<Map<String, String>>(
    context: context,
    isScrollControlled: true,
    showDragHandle: true,
    builder: (_) => TemplateVariableSheet(
      templateName: templateName,
      variableNames: variableNames,
      dynamicValues: dynamicValues,
    ),
  );

  @override
  State<TemplateVariableSheet> createState() => _TemplateVariableSheetState();
}

class _TemplateVariableSheetState extends State<TemplateVariableSheet> {
  late final Map<String, TextEditingController> _controllers = {
    for (final name in widget.variableNames)
      if (!dynamicTemplateVariables.contains(name))
        name: TextEditingController(),
  };

  @override
  void dispose() {
    for (final controller in _controllers.values) {
      controller.dispose();
    }
    super.dispose();
  }

  void _confirm() {
    final values = <String, String>{...widget.dynamicValues};
    for (final entry in _controllers.entries) {
      values[entry.key] = entry.value.text;
    }
    Navigator.of(context).pop(values);
  }

  @override
  Widget build(BuildContext context) {
    final openNodes = maybeOpenNodes(context);
    final clearance = openNodes == null || openNodes.entries.isEmpty
        ? 0.0
        : openNodes.expanded
        ? 112.0
        : 40.0;
    final dynamicNames = widget.variableNames
        .where(dynamicTemplateVariables.contains)
        .toList();
    return SafeArea(
      child: Padding(
        padding: EdgeInsets.only(bottom: clearance),
        child: FractionallySizedBox(
          heightFactor: 0.72,
          child: SingleChildScrollView(
            keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
            padding: EdgeInsets.fromLTRB(
              16,
              0,
              16,
              16 + MediaQuery.viewInsetsOf(context).bottom,
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  'Use "${widget.templateName}"',
                  style: Theme.of(context).textTheme.titleLarge,
                ),
                const SizedBox(height: 8),
                Text(
                  'Fill the {{name}} placeholders for this application.',
                  style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                    color: Theme.of(context).colorScheme.onSurfaceVariant,
                  ),
                ),
                if (_controllers.isNotEmpty) ...[
                  const SizedBox(height: 20),
                  Text(
                    'Template variables',
                    style: Theme.of(context).textTheme.titleSmall,
                  ),
                  const SizedBox(height: 8),
                  for (final entry in _controllers.entries)
                    Padding(
                      padding: const EdgeInsets.only(bottom: 12),
                      child: TextField(
                        key: ValueKey('template-variable-${entry.key}'),
                        controller: entry.value,
                        decoration: InputDecoration(
                          labelText: entry.key,
                          hintText: 'Value for {{${entry.key}}}',
                        ),
                      ),
                    ),
                ],
                if (dynamicNames.isNotEmpty) ...[
                  const SizedBox(height: 12),
                  Text(
                    'Dynamic variables',
                    style: Theme.of(context).textTheme.titleSmall,
                  ),
                  const SizedBox(height: 8),
                  for (final name in dynamicNames)
                    Padding(
                      padding: const EdgeInsets.only(bottom: 12),
                      child: TextFormField(
                        key: ValueKey('template-dynamic-$name'),
                        initialValue: widget.dynamicValues[name] ?? '',
                        readOnly: true,
                        decoration: InputDecoration(labelText: name),
                      ),
                    ),
                ],
                const SizedBox(height: 12),
                Wrap(
                  alignment: WrapAlignment.end,
                  spacing: 8,
                  runSpacing: 8,
                  children: [
                    TextButton(
                      onPressed: () => Navigator.of(context).pop(),
                      child: const Text('Cancel'),
                    ),
                    FilledButton(
                      key: const ValueKey('apply-template-variables'),
                      onPressed: _confirm,
                      child: const Text('Apply template'),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
