import 'package:material_ui/material_ui.dart';

import '../../../domain/services/table_grid.dart';

class TableColumnCountSheet extends StatefulWidget {
  const TableColumnCountSheet({super.key});

  static Future<int?> show(BuildContext context) => showModalBottomSheet<int>(
    context: context,
    isScrollControlled: true,
    showDragHandle: true,
    builder: (_) => const TableColumnCountSheet(),
  );

  @override
  State<TableColumnCountSheet> createState() => _TableColumnCountSheetState();
}

class _TableColumnCountSheetState extends State<TableColumnCountSheet> {
  final _controller = TextEditingController(text: '$defaultTableColumns');

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  void _create() {
    final count =
        parseTableColumnCount(_controller.text) ?? defaultTableColumns;
    Navigator.of(context).pop(count);
  }

  @override
  Widget build(BuildContext context) {
    return SafeArea(
      child: Padding(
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
            Text('Create table', style: Theme.of(context).textTheme.titleLarge),
            const SizedBox(height: 8),
            Text(
              'Start with one row. You can add rows and columns in the editor.',
              style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                color: Theme.of(context).colorScheme.onSurfaceVariant,
              ),
            ),
            const SizedBox(height: 20),
            TextField(
              key: const ValueKey('table-column-count'),
              controller: _controller,
              autofocus: true,
              keyboardType: TextInputType.number,
              textInputAction: TextInputAction.done,
              decoration: const InputDecoration(
                labelText: 'Columns',
                helperText: '1–20 columns',
              ),
              onSubmitted: (_) => _create(),
            ),
            const SizedBox(height: 20),
            FilledButton.icon(
              key: const ValueKey('create-table'),
              onPressed: _create,
              icon: const Icon(Icons.table_chart_outlined),
              label: const Text('Create table'),
            ),
          ],
        ),
      ),
    );
  }
}
