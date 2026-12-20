import 'dart:io';

import 'package:file_selector/file_selector.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';
import 'package:path/path.dart' as p;
import 'package:provider/provider.dart';

import '../../../data/repositories/node_repository.dart';
import '../../../domain/services/source_import_parser.dart';
import '../../../domain/services/source_import_service.dart';
import '../../auth/providers/auth_provider.dart';

typedef SourceImportLoader = Future<SourceImportPlan?> Function();
typedef SourceImportApply = Future<void> Function(SourceImportPlan plan);

Future<bool> showSourceImportSheet(BuildContext context) async {
  final auth = context.read<AuthProvider>();
  if (auth.dio == null || auth.syncService == null) return false;
  final service = SourceImportService(
    NodeRepository(dio: auth.dio!, syncService: auth.syncService),
  );
  Future<SourceImportPlan?> load() async {
    final file = await openFile(
      acceptedTypeGroups: const [
        XTypeGroup(
          label: 'Bibliography',
          extensions: ['bib', 'bibtex', 'json'],
        ),
      ],
    );
    if (file == null) return null;
    final text = await File(file.path).readAsString();
    final specs = p.extension(file.path).toLowerCase() == '.json'
        ? parseCslJsonSources(text)
        : parseBibtexSources(text);
    if (specs.isEmpty) {
      throw const FormatException('No importable entries found in this file.');
    }
    return service.plan(specs);
  }

  return await showModalBottomSheet<bool>(
        context: context,
        isScrollControlled: true,
        showDragHandle: true,
        builder: (sheetContext) => FractionallySizedBox(
          heightFactor: 0.85,
          child: SourceImportSheet(
            loader: load,
            apply: service.apply,
          ),
        ),
      ) ??
      false;
}

class SourceImportSheet extends StatefulWidget {
  const SourceImportSheet({
    super.key,
    required this.loader,
    required this.apply,
  });

  final SourceImportLoader loader;
  final SourceImportApply apply;

  @override
  State<SourceImportSheet> createState() => _SourceImportSheetState();
}

class _SourceImportSheetState extends State<SourceImportSheet> {
  SourceImportPlan? _plan;
  Object? _error;
  bool _loading = true;
  bool _applying = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
      _plan = null;
    });
    try {
      final plan = await widget.loader();
      if (mounted) setState(() => _plan = plan);
    } catch (error) {
      if (mounted) setState(() => _error = error);
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _apply() async {
    final plan = _plan;
    if (plan == null || _applying) return;
    setState(() => _applying = true);
    try {
      await widget.apply(plan);
      if (mounted) Navigator.of(context).pop(true);
    } catch (error) {
      if (mounted) {
        setState(() {
          _error = error;
          _applying = false;
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final plan = _plan;
    return SafeArea(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(20, 0, 20, 12),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  'Import bibliography',
                  style: Theme.of(context).textTheme.titleLarge,
                ),
                if (plan != null) ...[
                  const SizedBox(height: 4),
                  Text(
                    '${plan.created} create · ${plan.updated} update · '
                    '${plan.adopted} adopt'
                    '${plan.ambiguous == 0 ? '' : ' · ${plan.ambiguous} ambiguous'}',
                    style: Theme.of(context).textTheme.bodySmall,
                  ),
                ],
              ],
            ),
          ),
          if (_error != null)
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 0, 20, 12),
              child: Text(
                '$_error',
                style: TextStyle(color: Theme.of(context).colorScheme.error),
              ),
            ),
          Expanded(
            child: _loading
                ? const Center(child: CircularProgressIndicator())
                : plan == null
                ? Center(
                    child: OutlinedButton.icon(
                      key: const ValueKey('source-import-retry'),
                      onPressed: _load,
                      icon: Icon(MdiIcons.fileUploadOutline),
                      label: const Text('Choose bibliography'),
                    ),
                  )
                : ListView.builder(
                    key: const ValueKey('source-import-plan'),
                    padding: const EdgeInsets.fromLTRB(20, 0, 20, 16),
                    itemCount: plan.entries.length,
                    itemBuilder: (context, index) {
                      final entry = plan.entries[index];
                      return Card(
                        margin: const EdgeInsets.only(bottom: 10),
                        child: Padding(
                          padding: const EdgeInsets.all(12),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Wrap(
                                spacing: 8,
                                runSpacing: 4,
                                crossAxisAlignment: WrapCrossAlignment.center,
                                children: [
                                  Chip(
                                    label: Text(entry.action.name),
                                    visualDensity: VisualDensity.compact,
                                  ),
                                  if (entry.classAssign)
                                    const Chip(
                                      label: Text('class repair'),
                                      visualDensity: VisualDensity.compact,
                                    ),
                                  Text(
                                    entry.spec.citekey,
                                    style: Theme.of(context).textTheme.labelSmall,
                                  ),
                                ],
                              ),
                              const SizedBox(height: 6),
                              Text(
                                entry.title,
                                style: Theme.of(context).textTheme.bodyLarge,
                              ),
                              if (entry.fills.isNotEmpty) ...[
                                const SizedBox(height: 4),
                                Text(
                                  entry.fills.join(' · '),
                                  style: Theme.of(context).textTheme.bodySmall,
                                ),
                              ],
                            ],
                          ),
                        ),
                      );
                    },
                  ),
          ),
          if (plan != null)
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 8, 20, 16),
              child: Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  TextButton(
                    onPressed: _applying
                        ? null
                        : () => Navigator.of(context).pop(false),
                    child: const Text('Cancel'),
                  ),
                  const SizedBox(width: 8),
                  FilledButton.icon(
                    key: const ValueKey('source-import-apply'),
                    onPressed: _applying ? null : _apply,
                    icon: _applying
                        ? const SizedBox(
                            width: 18,
                            height: 18,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : Icon(MdiIcons.check),
                    label: const Text('Apply import'),
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }
}
