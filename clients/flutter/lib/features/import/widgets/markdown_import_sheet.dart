import 'package:file_selector/file_selector.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../../../data/repositories/node_cache_repository.dart';
import '../../../domain/services/markdown_ast.dart';
import '../../../domain/services/markdown_import.dart';
import '../../../shared/widgets/bottom_sheet_drag_handle.dart';
import '../../../shared/widgets/fleet_card.dart';
import '../../auth/providers/auth_provider.dart';

Future<ImportedMarkdownNode?> showMarkdownImportSheet(BuildContext context) {
  final auth = context.read<AuthProvider>();
  final sync = auth.syncService;
  if (sync == null) return Future.value();
  return showModalBottomSheet<ImportedMarkdownNode>(
    context: context,
    isScrollControlled: true,
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(top: Radius.circular(28)),
    ),
    builder: (_) => ChangeNotifierProvider<AuthProvider>.value(
      value: auth,
      child: MarkdownImportSheet(
        service: MarkdownImportService(
          sync,
          NodeCacheRepository(sync.database),
        ),
      ),
    ),
  );
}

class MarkdownImportSheet extends StatefulWidget {
  const MarkdownImportSheet({super.key, required this.service});

  final MarkdownImportService service;

  @override
  State<MarkdownImportSheet> createState() => _MarkdownImportSheetState();
}

class _MarkdownImportSheetState extends State<MarkdownImportSheet> {
  String? _fileName;
  String? _content;
  String? _title;
  String? _error;
  ImportedMarkdownNode? _created;
  List<String> _warnings = const [];
  var _busy = false;

  Future<void> _pick() async {
    setState(() => _error = null);
    try {
      final file = await openFile(
        acceptedTypeGroups: const [
          XTypeGroup(label: 'Markdown', extensions: ['md']),
        ],
      );
      if (file == null) return;
      final content = await file.readAsString();
      final parsed = parseMarkdownFrontmatter(content);
      if (!mounted) return;
      setState(() {
        _fileName = file.name;
        _content = content;
        _title = extractMarkdownTitle(parsed.metadata, parsed.body);
        _created = null;
        _warnings = const [];
      });
    } catch (error) {
      if (mounted) setState(() => _error = '$error');
    }
  }

  Future<void> _import() async {
    final content = _content;
    if (content == null || _busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final report = await widget.service.importFile(content);
      if (!mounted) return;
      setState(() {
        _created = report.created.single;
        _warnings = report.warnings;
        _busy = false;
      });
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
    final created = _created;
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
                    'Import Markdown file',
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
            Text(
              'Import one .md file into this workspace. Frontmatter sets the title, identity, classes, tags, icon, color, and typed properties; the body becomes one rich child block.',
              style: Theme.of(context).textTheme.bodyMedium,
            ),
            const SizedBox(height: 16),
            if (_fileName != null && created == null)
              FleetCard(
                child: ListTile(
                  contentPadding: const EdgeInsets.symmetric(
                    horizontal: 16,
                    vertical: 4,
                  ),
                  leading: Icon(MdiIcons.fileDocumentOutline),
                  title: Text(_title ?? _fileName!),
                  subtitle: Text(_fileName!),
                ),
              ),
            if (_error != null) ...[
              const SizedBox(height: 12),
              Text(
                _error!,
                key: const ValueKey('markdown-import-error'),
                style: TextStyle(color: Theme.of(context).colorScheme.error),
              ),
            ],
            if (created != null) ...[
              Text(
                'Created “${created.title}” with one undoable import.',
                key: const ValueKey('markdown-import-report'),
              ),
              if (_warnings.isNotEmpty) ...[
                const SizedBox(height: 12),
                Text(
                  '${_warnings.length} values were skipped:',
                  style: Theme.of(context).textTheme.labelLarge,
                ),
                const SizedBox(height: 8),
                for (final warning in _warnings)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 8),
                    child: Text(warning),
                  ),
              ],
            ],
            const SizedBox(height: 16),
            if (created == null) ...[
              Row(
                children: [
                  Expanded(
                    child: OutlinedButton.icon(
                      key: const ValueKey('markdown-import-pick'),
                      onPressed: _busy ? null : _pick,
                      icon: Icon(MdiIcons.fileUploadOutline),
                      label: Text(
                        _fileName == null
                            ? 'Choose Markdown file'
                            : 'Choose another file',
                      ),
                    ),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: FilledButton(
                      key: const ValueKey('markdown-import-apply'),
                      onPressed: _content == null || _busy ? null : _import,
                      child: Text(_busy ? 'Importing…' : 'Import'),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 8),
              TextButton(
                onPressed: _busy ? null : () => Navigator.of(context).pop(),
                child: const Text('Cancel'),
              ),
            ] else ...[
              FilledButton.icon(
                key: const ValueKey('markdown-import-open'),
                onPressed: () => Navigator.of(context).pop(created),
                icon: Icon(MdiIcons.arrowRight),
                label: const Text('Open imported page'),
              ),
              const SizedBox(height: 8),
              TextButton(
                onPressed: () => Navigator.of(context).pop(),
                child: const Text('Done'),
              ),
            ],
          ],
        ),
      ),
    );
  }
}
