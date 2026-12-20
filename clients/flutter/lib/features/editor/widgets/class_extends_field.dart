import 'package:material_ui/material_ui.dart';

import '../../../data/models/node.dart';
import '../../../domain/models/relay/workspace_features.dart';
import 'class_multi_pick_field.dart';

class ClassExtendsField extends StatefulWidget {
  const ClassExtendsField({
    super.key,
    required this.currentClass,
    required this.classes,
    required this.onSave,
    this.onOpenClass,
  });

  final Node currentClass;
  final List<Node> classes;
  final Future<void> Function(List<String> parentClassIds) onSave;
  final ValueChanged<String>? onOpenClass;

  @override
  State<ClassExtendsField> createState() => _ClassExtendsFieldState();
}

class _ClassExtendsFieldState extends State<ClassExtendsField> {
  late List<String> _selected = List.of(widget.currentClass.extendsUuid);
  bool _saving = false;
  String? _error;

  @override
  void didUpdateWidget(covariant ClassExtendsField oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.currentClass.uuid != widget.currentClass.uuid) {
      _selected = List.of(widget.currentClass.extendsUuid);
    }
  }

  Future<void> _save(List<String> parentClassIds) async {
    if (_saving) return;
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      await widget.onSave(parentClassIds);
      if (!mounted) return;
      setState(() => _selected = parentClassIds);
    } catch (error) {
      if (!mounted) return;
      setState(() => _error = error.toString());
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final locked = isSystemClassId(widget.currentClass.uuid);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        const SizedBox(height: 16),
        Text('Extends', style: Theme.of(context).textTheme.titleSmall),
        const SizedBox(height: 4),
        Text(
          locked
              ? 'Seeded inheritance is locked'
              : 'Parent classes contribute their properties and presentation',
          style: Theme.of(context).textTheme.bodySmall?.copyWith(
            color: Theme.of(context).colorScheme.onSurfaceVariant,
          ),
        ),
        const SizedBox(height: 8),
        ClassMultiPickField(
          classes: [
            for (final cls in widget.classes)
              if (cls.uuid != widget.currentClass.uuid) cls,
          ],
          selectedClassIds: _selected,
          onChanged: _save,
          addLabel: 'Add parent class',
          readOnly: locked || _saving,
          onOpenClass: widget.onOpenClass,
        ),
        if (_saving)
          const Padding(
            padding: EdgeInsets.only(top: 8),
            child: LinearProgressIndicator(minHeight: 2),
          ),
        if (_error != null)
          Padding(
            padding: const EdgeInsets.only(top: 8),
            child: Text(
              _error!,
              style: TextStyle(color: Theme.of(context).colorScheme.error),
            ),
          ),
      ],
    );
  }
}
