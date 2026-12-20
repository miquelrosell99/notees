/// The add-source sheet — the mobile twin of the web Add Source dialog:
/// paste an identifier or PDF link → Fetch resolves → preview → Create.
/// A resolved DOI, ISBN, or PMID already on a source offers Cancel / Open
/// existing / Update existing / Create anyway, never a silent duplicate.
library;

import 'dart:io';

import 'package:dio/dio.dart';
import 'package:file_selector/file_selector.dart';
import 'package:material_ui/material_ui.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:path/path.dart' as p;
import 'package:provider/provider.dart';

import '../../../data/repositories/asset_repository.dart';
import '../../../domain/services/source_resolver_service.dart';
import '../../auth/providers/auth_provider.dart';

typedef SourcePdfPicker = Future<XFile?> Function();
typedef SourcePdfUploader = Future<Asset> Function(Dio dio, File file);

/// Open the sheet; [onOpenNode] receives the created/existing source's uuid
/// (the caller navigates + reloads).
Future<void> showAddSourceSheet(
  BuildContext context, {
  required void Function(String nodeUuid) onOpenNode,
}) async {
  final auth = context.read<AuthProvider>();
  final dio = auth.dio;
  final syncService = auth.syncService;
  if (dio == null || syncService == null) return;
  await showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    showDragHandle: true,
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(top: Radius.circular(28)),
    ),
    builder: (sheetContext) => Padding(
      padding: EdgeInsets.only(
        bottom: MediaQuery.of(sheetContext).viewInsets.bottom,
      ),
      child: AddSourceSheet(
        dio: dio,
        service: SourceResolverService(sync: syncService),
        uploadPdf: (_, file) => AssetRepository(
          dio: dio,
          syncService: syncService,
        ).uploadFile(
          file,
          mimeType: 'application/pdf',
          originalName: p.basename(file.path),
        ),
        onOpenNode: onOpenNode,
      ),
    ),
  );
}

class AddSourceSheet extends StatefulWidget {
  const AddSourceSheet({
    super.key,
    required this.dio,
    required this.service,
    required this.onOpenNode,
    this.pickPdf,
    this.uploadPdf,
  });

  final Dio dio;
  final SourceResolverApi service;
  final void Function(String nodeUuid) onOpenNode;
  final SourcePdfPicker? pickPdf;
  final SourcePdfUploader? uploadPdf;

  @override
  State<AddSourceSheet> createState() => _AddSourceSheetState();
}

class _AddSourceSheetState extends State<AddSourceSheet> {
  final TextEditingController _input = TextEditingController();
  bool _busy = false;
  String? _error;
  ResolvedSourceRecord? _record;
  String? _duplicateUuid;
  File? _pdfFile;

  @override
  void dispose() {
    _input.dispose();
    super.dispose();
  }

  Future<void> _resolve() async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
      _record = null;
      _duplicateUuid = null;
    });
    try {
      final pdf = _pdfFile;
      final record = pdf == null
          ? await widget.service.resolve(widget.dio, _input.text)
          : await widget.service.resolvePdf(widget.dio, pdf);
      final duplicate = await widget.service.findExisting(record);
      if (!mounted) return;
      setState(() {
        _record = record;
        _duplicateUuid = duplicate;
        _busy = false;
      });
    } on SourceResolveException catch (error) {
      if (!mounted) return;
      setState(() {
        _error = error.message;
        _busy = false;
      });
    } on FormatException catch (error) {
      if (!mounted) return;
      setState(() {
        _error = error.message;
        _busy = false;
      });
    }
  }

  Future<void> _pickPdf() async {
    if (_busy) return;
    final picked = await (widget.pickPdf ??
        () => openFile(
          acceptedTypeGroups: const [
            XTypeGroup(
              label: 'PDF',
              extensions: ['pdf'],
              mimeTypes: ['application/pdf'],
            ),
          ],
        ))();
    if (picked == null || !mounted) return;
    setState(() => _pdfFile = File(picked.path));
    await _resolve();
  }

  void _removePdf() {
    setState(() {
      _pdfFile = null;
      _record = null;
      _duplicateUuid = null;
      _error = null;
    });
  }

  Future<void> _run(Future<String> Function() action) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final nodeUuid = await action();
      if (!mounted) return;
      Navigator.of(context).pop();
      widget.onOpenNode(nodeUuid);
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _error = error is SourceResolveException
            ? error.message
            : 'Failed to write the source. Please try again.';
        _busy = false;
      });
    }
  }

  void _create() {
    final record = _record;
    if (record == null) return;
    _run(() async {
      final pdf = _pdfFile;
      final uploader = widget.uploadPdf;
      if (pdf != null && uploader == null) {
        throw StateError('PDF attachment is unavailable');
      }
      final asset = pdf == null ? null : await uploader!(widget.dio, pdf);
      return (await widget.service.create(
        record: record,
        attachment: asset,
      )).nodeUuid;
    });
  }

  void _updateExisting() {
    final record = _record;
    final duplicate = _duplicateUuid;
    if (record == null || duplicate == null) return;
    _run(() => widget.service.updateExisting(duplicate, record).then((_) => duplicate));
  }

  void _openExisting() {
    final duplicate = _duplicateUuid;
    if (duplicate == null) return;
    Navigator.of(context).pop();
    widget.onOpenNode(duplicate);
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final record = _record;
    final duplicate = _duplicateUuid;
    return SafeArea(
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(20, 0, 20, 20),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text('Add source', style: Theme.of(context).textTheme.titleMedium),
            const SizedBox(height: 8),
            Text(
              'Paste a DOI, ISBN, PMID, ADS bibcode, arXiv id, or PDF link.',
              style: Theme.of(context).textTheme.bodySmall?.copyWith(
                    color: colors.onSurfaceVariant,
                  ),
            ),
            const SizedBox(height: 12),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Expanded(
                  child: TextField(
                    key: const ValueKey('source-add-input'),
                    controller: _input,
                    autofocus: true,
                    autocorrect: false,
                    enableSuggestions: false,
                    decoration: const InputDecoration(
                      hintText: 'Identifier, arXiv, or https://…',
                      isDense: true,
                    ),
                    onChanged: (_) => setState(() {
                      _error = null;
                      _record = null;
                      _duplicateUuid = null;
                    }),
                    onSubmitted: (_) => _resolve(),
                    textInputAction: TextInputAction.done,
                  ),
                ),
                const SizedBox(width: 8),
                FilledButton.tonalIcon(
                  onPressed: _busy ? null : _resolve,
                  icon: _busy
                      ? const SizedBox(
                          width: 16,
                          height: 16,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        )
                      : Icon(MdiIcons.magnify, size: 18),
                  label: const Text('Fetch'),
                ),
              ],
            ),
            const SizedBox(height: 12),
            if (_pdfFile == null)
              OutlinedButton.icon(
                key: const ValueKey('source-pdf-pick'),
                onPressed: _busy ? null : _pickPdf,
                icon: Icon(MdiIcons.filePdfBox, size: 18),
                label: const Text('Choose PDF'),
              )
            else
              Card(
                key: const ValueKey('source-pdf-file'),
                margin: EdgeInsets.zero,
                child: ListTile(
                  leading: Icon(MdiIcons.filePdfBox),
                  title: Text(p.basename(_pdfFile!.path)),
                  subtitle: const Text('PDF · resolved on selection'),
                  trailing: IconButton(
                    key: const ValueKey('source-pdf-remove'),
                    tooltip: 'Remove PDF',
                    onPressed: _busy ? null : _removePdf,
                    icon: Icon(MdiIcons.close),
                  ),
                ),
              ),
            if (_error != null) ...[
              const SizedBox(height: 12),
              Text(
                _error!,
                style: Theme.of(context)
                    .textTheme
                    .bodySmall
                    ?.copyWith(color: colors.error),
              ),
            ],
            if (record != null) ...[
              const SizedBox(height: 16),
              _PreviewCard(record: record),
              if (duplicate != null) ...[
                const SizedBox(height: 12),
                _DuplicateWarning(
                  busy: _busy,
                  onCancel: () => Navigator.of(context).pop(),
                  onOpenExisting: _openExisting,
                  onUpdateExisting: _updateExisting,
                  onCreateAnyway: _create,
                ),
              ] else ...[
                const SizedBox(height: 12),
                FilledButton.icon(
                  onPressed: _busy ? null : _create,
                  icon: _busy
                      ? _BusySpinner(
                          color: Theme.of(context).colorScheme.onPrimary,
                        )
                      : Icon(MdiIcons.plus, size: 18),
                  label: const Text('Create'),
                ),
              ],
            ],
          ],
        ),
      ),
    );
  }
}

class _PreviewCard extends StatelessWidget {
  const _PreviewCard({required this.record});

  final ResolvedSourceRecord record;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final meta = [
      record.authors.take(3).join(', '),
      if (record.authors.length > 3) 'et al',
      if (record.year != null) '${record.year}',
      record.fields['publicationTitle'],
    ].whereType<String>().where((part) => part.isNotEmpty).join(' · ');
    return Card(
      margin: EdgeInsets.zero,
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(record.title, style: Theme.of(context).textTheme.bodyLarge),
            if (meta.isNotEmpty) ...[
              const SizedBox(height: 4),
              Text(
                meta,
                style: Theme.of(context)
                    .textTheme
                    .bodySmall
                    ?.copyWith(color: colors.onSurfaceVariant),
              ),
            ],
            for (final identifier in [
              if (record.doi != null) 'DOI ${record.doi}',
              if (record.isbn != null) 'ISBN ${record.isbn}',
              if (record.pmid != null) 'PMID ${record.pmid}',
            ]) ...[
              const SizedBox(height: 4),
              Text(
                identifier,
                style: Theme.of(context)
                    .textTheme
                    .bodySmall
                    ?.copyWith(color: colors.onSurfaceVariant),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

/// The duplicate pause: Already in your library — Cancel / Open existing /
/// Update existing / Create anyway, never a silent duplicate.
class _DuplicateWarning extends StatelessWidget {
  const _DuplicateWarning({
    required this.busy,
    required this.onCancel,
    required this.onOpenExisting,
    required this.onUpdateExisting,
    required this.onCreateAnyway,
  });

  final bool busy;
  final VoidCallback onCancel;
  final VoidCallback onOpenExisting;
  final VoidCallback onUpdateExisting;
  final VoidCallback onCreateAnyway;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: colors.surfaceContainerLow,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: colors.outlineVariant),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Icon(MdiIcons.informationOutline,
                  size: 18, color: colors.onSurfaceVariant),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  'Already in your library — update it with the fetched metadata, or create it again anyway?',
                  style: Theme.of(context)
                      .textTheme
                      .bodySmall
                      ?.copyWith(color: colors.onSurfaceVariant),
                ),
              ),
            ],
          ),
          const SizedBox(height: 12),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            alignment: WrapAlignment.end,
            children: [
              OutlinedButton(
                onPressed: busy ? null : onCancel,
                child: const Text('Cancel'),
              ),
              OutlinedButton(
                onPressed: busy ? null : onOpenExisting,
                child: const Text('Open existing'),
              ),
              OutlinedButton(
                onPressed: busy ? null : onUpdateExisting,
                child: busy
                    ? Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          _BusySpinner(color: Theme.of(context).colorScheme.primary),
                          const SizedBox(width: 8),
                          const Text('Update existing'),
                        ],
                      )
                    : const Text('Update existing'),
              ),
              FilledButton(
                onPressed: busy ? null : onCreateAnyway,
                child: busy
                    ? Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          _BusySpinner(
                            color: Theme.of(context).colorScheme.onPrimary,
                          ),
                          const SizedBox(width: 8),
                          const Text('Create anyway'),
                        ],
                      )
                    : const Text('Create anyway'),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

/// The in-button busy spinner (the fleet loading contract: a button that
/// launches a long process blocks AND shows a spinner inside — never a
/// silent disable). Sized for the button's icon slot.
class _BusySpinner extends StatelessWidget {
  const _BusySpinner({required this.color});

  final Color color;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: 16,
      height: 16,
      child: CircularProgressIndicator(strokeWidth: 2, color: color),
    );
  }
}
