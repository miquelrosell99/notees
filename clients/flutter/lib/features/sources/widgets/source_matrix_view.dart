import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../../domain/models/source_entry.dart';
import '../../../domain/services/source_matrix.dart';
import '../../../shared/widgets/empty_state.dart';

class SourceMatrixView extends StatelessWidget {
  const SourceMatrixView({
    super.key,
    required this.fields,
    required this.rows,
    required this.selectedFields,
    required this.onAdd,
    required this.onRemove,
    required this.onToggleField,
    required this.onExport,
    required this.onNewComparison,
    this.researchInstalled = false,
    this.comparisonBusy = false,
  });

  final List<SourceMatrixField> fields;
  final List<SourceMatrixRow> rows;
  final Set<String> selectedFields;
  final VoidCallback onAdd;
  final void Function(String id) onRemove;
  final void Function(String schemaId) onToggleField;
  final VoidCallback onExport;
  final VoidCallback onNewComparison;
  final bool researchInstalled;
  final bool comparisonBusy;

  @override
  Widget build(BuildContext context) {
    final picked = fields
        .where((field) => selectedFields.contains(field.schemaId))
        .toList();
    return ListView(
      shrinkWrap: true,
      physics: const NeverScrollableScrollPhysics(),
      children: [
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: [
            FilledButton.tonalIcon(
              key: const ValueKey('matrix-add'),
              onPressed: onAdd,
              icon: Icon(MdiIcons.plus),
              label: const Text('Add source'),
            ),
            OutlinedButton.icon(
              key: const ValueKey('matrix-export'),
              onPressed: rows.isEmpty ? null : onExport,
              icon: Icon(MdiIcons.fileDelimitedOutline),
              label: const Text('Export CSV'),
            ),
            FilledButton.icon(
              key: const ValueKey('matrix-new-comparison'),
              onPressed: rows.isEmpty || comparisonBusy
                  ? null
                  : onNewComparison,
              icon: comparisonBusy
                  ? const SizedBox(
                      width: 16,
                      height: 16,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : Icon(MdiIcons.compare),
              label: Text(
                researchInstalled
                    ? 'New comparison'
                    : 'Enable research workflow',
              ),
            ),
          ],
        ),
        if (!researchInstalled)
          const Padding(
            padding: EdgeInsets.only(top: 8),
            child: Text(
              'A comparison needs the Research workflow’s comparison class.',
            ),
          ),
        const SizedBox(height: 16),
        if (rows.isEmpty)
          EmptyState(
            icon: MdiIcons.grid,
            title: 'No sources picked yet',
            subtitle: 'Add sources above to build the comparison grid.',
          )
        else ...[
          if (fields.isNotEmpty)
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                for (final field in fields)
                  FilterChip(
                    key: ValueKey('matrix-field-${field.schemaId}'),
                    selected: selectedFields.contains(field.schemaId),
                    label: Text(field.name),
                    onSelected: (_) => onToggleField(field.schemaId),
                  ),
              ],
            ),
          if (picked.isEmpty)
            const Padding(
              padding: EdgeInsets.symmetric(vertical: 16),
              child: Text('Pick fields above to compare them across sources.'),
            ),
          const SizedBox(height: 12),
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: DataTable(
              key: const ValueKey('matrix-grid'),
              showCheckboxColumn: false,
              columns: [
                const DataColumn(label: Text('Title')),
                for (final field in picked) DataColumn(label: Text(field.name)),
              ],
              rows: [
                for (final row in rows)
                  DataRow(
                    key: ValueKey('matrix-row-${row.id}'),
                    cells: [
                      DataCell(
                        Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Flexible(child: Text(row.title)),
                            IconButton(
                              key: ValueKey('matrix-remove-${row.id}'),
                              tooltip: 'Remove ${row.title}',
                              onPressed: () => onRemove(row.id),
                              icon: Icon(MdiIcons.close, size: 18),
                            ),
                          ],
                        ),
                      ),
                      for (final field in picked)
                        DataCell(Text(row.cells[field.schemaId] ?? '')),
                    ],
                  ),
              ],
            ),
          ),
        ],
      ],
    );
  }
}

class SourcePickerSheet extends StatefulWidget {
  const SourcePickerSheet({super.key, required this.sources});

  final List<SourceEntry> sources;

  @override
  State<SourcePickerSheet> createState() => _SourcePickerSheetState();
}

class _SourcePickerSheetState extends State<SourcePickerSheet> {
  final _search = TextEditingController();
  String _query = '';

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final sources = widget.sources
        .where((source) => source.matches(_query, null))
        .toList();
    return SafeArea(
      child: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(20, 8, 20, 12),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  'Add a source',
                  style: Theme.of(context).textTheme.titleLarge,
                ),
                const SizedBox(height: 12),
                TextField(
                  key: const ValueKey('matrix-picker-search'),
                  controller: _search,
                  autofocus: true,
                  onChanged: (value) => setState(() => _query = value),
                  decoration: InputDecoration(
                    hintText: 'Search sources',
                    prefixIcon: Icon(MdiIcons.magnify),
                  ),
                ),
              ],
            ),
          ),
          Expanded(
            child: sources.isEmpty
                ? const Center(child: Text('No sources match'))
                : ListView.builder(
                    itemCount: sources.length,
                    itemBuilder: (context, index) {
                      final source = sources[index];
                      return ListTile(
                        key: ValueKey('matrix-pick-${source.id}'),
                        title: Text(source.title),
                        subtitle: Text(source.authorsText),
                        onTap: () => Navigator.of(context).pop(source),
                      );
                    },
                  ),
          ),
        ],
      ),
    );
  }
}
