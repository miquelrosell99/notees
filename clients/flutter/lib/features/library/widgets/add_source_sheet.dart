/// The add-source-by-DOI sheet — the mobile twin of the web Add Source
/// dialog and the CLI's `notees source create --doi`, on the shared
/// contract: paste a DOI → Fetch resolves it through the server's resolver
/// → the preview reviews → Create writes the source through the op log.
/// The resolved DOI already on a source NEVER silently duplicates: the
/// duplicate state offers Cancel / Open existing / Update existing (the
/// Notees-wins fill — only the properties the node does not already hold) /
/// Create anyway, the dialog's four answers in sheet form.
library;

import 'package:dio/dio.dart';
import 'package:material_ui/material_ui.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:provider/provider.dart';

import '../../../domain/services/source_resolver_service.dart';
import '../../auth/providers/auth_provider.dart';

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
  });

  final Dio dio;
  final SourceResolverApi service;
  final void Function(String nodeUuid) onOpenNode;

  @override
  State<AddSourceSheet> createState() => _AddSourceSheetState();
}

class _AddSourceSheetState extends State<AddSourceSheet> {
  final TextEditingController _input = TextEditingController();
  bool _busy = false;
  String? _error;
  ResolvedSourceRecord? _record;
  String? _duplicateUuid;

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
      final record = await widget.service.resolve(widget.dio, _input.text);
      // Match the resolved DOI against the library (the record's own doi,
      // else the normalized input — a content-negotiation edge may answer
      // without one).
      var doi = record.doi;
      doi ??= () {
        try {
          return SourceResolverService.normalizeDoi(_input.text);
        } on FormatException {
          return null;
        }
      }();
      final duplicate =
          doi != null ? await widget.service.findExistingByDoi(doi) : null;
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
    _run(() async =>
        (await widget.service.create(record: record)).nodeUuid);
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
              'Paste a DOI — Fetch resolves the metadata from the sync server.',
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
                    controller: _input,
                    autofocus: true,
                    autocorrect: false,
                    enableSuggestions: false,
                    decoration: const InputDecoration(
                      hintText: '10.…/… or https://doi.org/…',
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
            if (record.doi != null) ...[
              const SizedBox(height: 4),
              Text(
                'DOI ${record.doi}',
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
