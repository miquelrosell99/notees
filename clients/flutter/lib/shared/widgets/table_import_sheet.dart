import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../../data/repositories/node_cache_repository.dart';
import '../../domain/services/table_import_service.dart';
import '../../features/auth/providers/auth_provider.dart';
import 'bottom_sheet_drag_handle.dart';
import 'fleet_card.dart';

class TableImportSheet extends StatefulWidget {
  const TableImportSheet({super.key, required this.matrix, this.service});

  final List<List<String>> matrix;
  final TableImportService? service;

  static Future<void> show(
    BuildContext context, {
    required List<List<String>> matrix,
  }) {
    return showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(28)),
      ),
      builder: (_) => ChangeNotifierProvider<AuthProvider>.value(
        value: context.read<AuthProvider>(),
        child: TableImportSheet(matrix: matrix),
      ),
    );
  }

  @override
  State<TableImportSheet> createState() => _TableImportSheetState();
}

class _TableImportSheetState extends State<TableImportSheet> {
  late final TableImportService _service =
      widget.service ??
      TableImportService(
        context.read<AuthProvider>().syncService!,
        NodeCacheRepository(context.read<AuthProvider>().syncService!.database),
      );
  TableImportPreview? _preview;
  TableImportReport? _report;
  var _busy = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    _plan();
  }

  Future<void> _plan() async {
    try {
      final preview = await _service.planImport(widget.matrix);
      if (mounted) {
        setState(() {
          _preview = preview;
          _busy = false;
        });
      }
    } catch (error) {
      if (mounted) {
        setState(() {
          _error = '$error';
          _busy = false;
        });
      }
    }
  }

  Future<void> _apply() async {
    final preview = _preview;
    if (preview == null) return;
    setState(() => _busy = true);
    try {
      final report = await _service.applyImport(preview);
      if (mounted) {
        setState(() {
          _report = report;
          _busy = false;
        });
      }
    } catch (error) {
      if (mounted) {
        setState(() {
          _error = '$error';
          _busy = false;
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final preview = _preview;
    final report = _report;
    return SafeArea(
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(20, 8, 20, 24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            const BottomSheetDragHandle(),
            Row(
              children: [
                Expanded(
                  child: Text(
                    'Import table',
                    style: Theme.of(context).textTheme.titleMedium?.copyWith(
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
                IconButton(
                  icon: Icon(MdiIcons.close),
                  tooltip: 'Close',
                  onPressed: () => Navigator.of(context).pop(),
                ),
              ],
            ),
            const SizedBox(height: 12),
            if (_error != null)
              Padding(
                padding: const EdgeInsets.only(bottom: 12),
                child: Text(
                  _error!,
                  style: TextStyle(color: Theme.of(context).colorScheme.error),
                ),
              ),
            if (_busy && preview == null && report == null)
              const Center(
                child: Padding(
                  padding: EdgeInsets.all(32),
                  child: CircularProgressIndicator(),
                ),
              )
            else if (report != null)
              _ReportView(report: report)
            else if (preview != null)
              _PreviewView(preview: preview),
            const SizedBox(height: 16),
            Row(
              children: [
                if (report == null)
                  Expanded(
                    child: OutlinedButton(
                      onPressed: _busy
                          ? null
                          : () => Navigator.of(context).pop(),
                      child: const Text('Cancel'),
                    ),
                  )
                else
                  Expanded(
                    child: FilledButton(
                      onPressed: () => Navigator.of(context).pop(),
                      child: const Text('Done'),
                    ),
                  ),
                if (preview != null && report == null) ...[
                  const SizedBox(width: 12),
                  Expanded(
                    child: FilledButton(
                      key: const ValueKey('table-import-apply'),
                      onPressed: _busy ? null : _apply,
                      child: Text(_busy ? 'Importing…' : 'Import'),
                    ),
                  ),
                ],
              ],
            ),
          ],
        ),
      ),
    );
  }
}

class _PreviewView extends StatelessWidget {
  const _PreviewView({required this.preview});

  final TableImportPreview preview;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text(
          '${preview.updateCount} rows will update existing nodes, ${preview.createCount} will create new nodes, and ${preview.skipCount} empty rows will be skipped.',
          key: const ValueKey('table-import-preview'),
        ),
        const SizedBox(height: 12),
        FleetCard(
          child: Padding(
            padding: const EdgeInsets.all(12),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                for (final mapping in preview.mappings)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 6),
                    child: Text(
                      '${mapping.header} → ${_mappingLabel(mapping)}',
                      style: Theme.of(context).textTheme.bodySmall,
                    ),
                  ),
              ],
            ),
          ),
        ),
        const SizedBox(height: 12),
        SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          child: DataTable(
            columns: [
              for (final header in preview.headers)
                DataColumn(label: Text(header)),
            ],
            rows: [
              for (final row in preview.rows.take(8))
                DataRow(
                  cells: [for (final value in row) DataCell(Text(value))],
                ),
            ],
          ),
        ),
      ],
    );
  }
}

String _mappingLabel(TableColumnMapping mapping) {
  if (mapping.kind == 'uuid') return 'node id (update)';
  if (mapping.kind == 'title') return 'title (new nodes)';
  if (mapping.kind == 'class') return 'classes (assign)';
  if (mapping.kind == 'ignored') return 'ignored';
  final schema = mapping.schema!;
  return '${schema.name} (${schema.type}${schema.multi ? ', multi' : ''})';
}

class _ReportView extends StatelessWidget {
  const _ReportView({required this.report});

  final TableImportReport report;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text(
          '${report.created} created, ${report.updated} updated, ${report.skipped} skipped, ${report.failures.length} cell failures.',
          key: const ValueKey('table-import-report'),
        ),
        if (report.ignoredHeaders.isNotEmpty) ...[
          const SizedBox(height: 12),
          Text('Ignored columns: ${report.ignoredHeaders.join(', ')}'),
        ],
        if (report.failures.isNotEmpty) ...[
          const SizedBox(height: 12),
          for (final failure in report.failures)
            Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: Text(
                'Row ${failure.row}, ${failure.column}: “${failure.value}” — ${failure.error}',
                style: TextStyle(color: Theme.of(context).colorScheme.error),
              ),
            ),
        ],
      ],
    );
  }
}
