import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../../data/models/node.dart';

class ClassMultiPickField extends StatelessWidget {
  const ClassMultiPickField({
    super.key,
    required this.classes,
    required this.selectedClassIds,
    required this.onChanged,
    required this.addLabel,
    this.readOnly = false,
    this.onOpenClass,
  });

  final List<Node> classes;
  final List<String> selectedClassIds;
  final ValueChanged<List<String>> onChanged;
  final String addLabel;
  final bool readOnly;
  final ValueChanged<String>? onOpenClass;

  @override
  Widget build(BuildContext context) {
    final byId = {for (final cls in classes) cls.uuid: cls};
    return Wrap(
      spacing: 8,
      runSpacing: 8,
      children: [
        for (final classId in selectedClassIds)
          InputChip(
            label: Text(byId[classId]?.displayName ?? classId),
            onPressed: onOpenClass == null
                ? null
                : () => onOpenClass!(classId),
            onDeleted: readOnly
                ? null
                : () => onChanged(
                    selectedClassIds.where((id) => id != classId).toList(),
                  ),
          ),
        if (!readOnly)
          ActionChip(
            avatar: Icon(MdiIcons.plus, size: 18),
            label: Text(addLabel),
            onPressed: () async {
            final next = await showModalBottomSheet<List<String>>(
              context: context,
              showDragHandle: true,
              builder: (sheetContext) {
                final selected = selectedClassIds.toSet();
                return StatefulBuilder(
                  builder: (context, setSheetState) => SafeArea(
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        ListTile(
                          title: Text(addLabel),
                          trailing: FilledButton(
                            onPressed: () => Navigator.of(
                              sheetContext,
                            ).pop(selected.toList()),
                            child: const Text('Done'),
                          ),
                        ),
                        Flexible(
                          child: ListView(
                            key: ValueKey('class-pick-list-$addLabel'),
                            shrinkWrap: true,
                            children: [
                              for (final cls in classes)
                                CheckboxListTile(
                                  key: ValueKey('class-pick-${cls.uuid}'),
                                  value: selected.contains(cls.uuid),
                                  title: Text(cls.displayName),
                                  onChanged: (checked) => setSheetState(() {
                                    if (checked ?? false) {
                                      selected.add(cls.uuid);
                                    } else {
                                      selected.remove(cls.uuid);
                                    }
                                  }),
                                ),
                            ],
                          ),
                        ),
                      ],
                    ),
                  ),
                );
              },
            );
            if (next != null) onChanged(next);
          },
        ),
      ],
    );
  }
}
