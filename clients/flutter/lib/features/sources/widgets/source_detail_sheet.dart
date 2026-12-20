import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../../data/models/property.dart';
import '../../../domain/models/source_entry.dart';
import '../../editor/widgets/property_value_cell.dart';

typedef SourceDetailLoader =
    Future<List<NodePropertyValue>> Function(String nodeId);
typedef SourceTitleSaver =
    Future<void> Function(SourceEntry source, String title);
typedef SourcePropertySaver =
    Future<void> Function(SourceEntry source, String schemaId, dynamic value);
typedef SourceMetadataFetcher =
    Future<List<String>> Function(SourceEntry source);
typedef SourceDeleteHandler = Future<void> Function(SourceEntry source);
typedef SourcePageOpener = Future<void> Function(SourceEntry source);
typedef SourceReadingStateHandler =
    Future<void> Function(SourceEntry source, String state);
typedef SourceAbandonReasonHandler =
    Future<void> Function(SourceEntry source, String reason);

class SourceDetailSheet extends StatefulWidget {
  const SourceDetailSheet({
    super.key,
    required this.source,
    required this.loader,
    required this.onTitle,
    required this.onProperty,
    required this.onFetch,
    required this.onDelete,
    required this.onOpen,
    this.readingEnabled = false,
    this.onReadingState,
    this.onAbandonReason,
  });

  final SourceEntry source;
  final SourceDetailLoader loader;
  final SourceTitleSaver onTitle;
  final SourcePropertySaver onProperty;
  final SourceMetadataFetcher onFetch;
  final SourceDeleteHandler onDelete;
  final SourcePageOpener onOpen;
  final bool readingEnabled;
  final SourceReadingStateHandler? onReadingState;
  final SourceAbandonReasonHandler? onAbandonReason;

  @override
  State<SourceDetailSheet> createState() => _SourceDetailSheetState();
}

class _SourceDetailSheetState extends State<SourceDetailSheet> {
  late final _title = TextEditingController(text: widget.source.title);
  late String? _readingState = widget.source.readingState;
  List<NodePropertyValue> _properties = const [];
  bool _loading = true;
  bool _fetching = false;
  String? _error;
  String? _note;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _title.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final properties = await widget.loader(widget.source.id);
      if (mounted) {
        setState(() {
          _properties = properties;
          _loading = false;
          _error = null;
        });
      }
    } catch (error) {
      if (mounted) {
        setState(() {
          _error = error.toString();
          _loading = false;
        });
      }
    }
  }

  Future<void> _saveTitle() async {
    final title = _title.text.trim();
    try {
      await widget.onTitle(widget.source, title);
      if (mounted) FocusScope.of(context).unfocus();
    } catch (error) {
      if (mounted) setState(() => _error = error.toString());
    }
  }

  Future<void> _fetch() async {
    if (_fetching) return;
    setState(() {
      _fetching = true;
      _note = null;
      _error = null;
    });
    try {
      final filled = await widget.onFetch(widget.source);
      await _load();
      if (mounted) {
        setState(() {
          _note = filled.isEmpty
              ? 'Everything the resolver knows is already filled.'
              : 'Filled ${filled.length} (${filled.join(', ')}).';
        });
      }
    } catch (error) {
      if (mounted) setState(() => _error = error.toString());
    } finally {
      if (mounted) setState(() => _fetching = false);
    }
  }

  Future<void> _setReadingState(String state) async {
    final handler = widget.onReadingState;
    if (handler == null) return;
    try {
      await handler(widget.source, state);
      await _load();
      if (mounted) setState(() => _readingState = state);
    } catch (error) {
      if (mounted) setState(() => _error = error.toString());
    }
  }

  Future<void> _abandon() async {
    final reason = await showDialog<String>(
      context: context,
      builder: (dialogContext) {
        final controller = TextEditingController();
        return AlertDialog(
          title: const Text('Abandon source?'),
          content: TextField(
            key: const ValueKey('source-abandon-reason'),
            controller: controller,
            autofocus: true,
            decoration: const InputDecoration(labelText: 'Reason (optional)'),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(dialogContext).pop(),
              child: const Text('Cancel'),
            ),
            FilledButton(
              key: const ValueKey('source-abandon-confirm'),
              onPressed: () =>
                  Navigator.of(dialogContext).pop(controller.text.trim()),
              child: const Text('Abandon'),
            ),
          ],
        );
      },
    );
    if (reason == null || !mounted) return;
    await _setReadingState('abandonado');
    if (reason.isNotEmpty) {
      await widget.onAbandonReason?.call(widget.source, reason);
    }
  }

  Future<void> _delete() async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: Text('Delete ${widget.source.title}?'),
        content: const Text(
          'The source and everything it contains will move to the trash.',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text('Cancel'),
          ),
          FilledButton(
            key: const ValueKey('source-delete-confirm'),
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: const Text('Delete'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    try {
      await widget.onDelete(widget.source);
      if (mounted) Navigator.of(context).pop(true);
    } catch (error) {
      if (mounted) setState(() => _error = error.toString());
    }
  }

  @override
  Widget build(BuildContext context) {
    final canFetch =
        widget.source.doi.isNotEmpty || widget.source.pmid.isNotEmpty;
    return SafeArea(
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(20, 8, 20, 24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    widget.source.typeLabel,
                    style: Theme.of(context).textTheme.labelLarge,
                  ),
                ),
                IconButton(
                  key: const ValueKey('source-fetch'),
                  tooltip: canFetch
                      ? 'Fetch metadata — fill empty fields'
                      : 'Set a DOI or PMID first',
                  onPressed: canFetch && !_fetching ? _fetch : null,
                  icon: _fetching
                      ? const SizedBox(
                          width: 18,
                          height: 18,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        )
                      : Icon(MdiIcons.cloudSyncOutline),
                ),
                IconButton(
                  key: const ValueKey('source-open'),
                  tooltip: 'Open page',
                  onPressed: () => widget.onOpen(widget.source),
                  icon: Icon(MdiIcons.openInApp),
                ),
                IconButton(
                  key: const ValueKey('source-delete'),
                  tooltip: 'Delete source',
                  onPressed: _delete,
                  icon: Icon(MdiIcons.deleteOutline),
                ),
              ],
            ),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Expanded(
                  child: TextField(
                    key: const ValueKey('source-title'),
                    controller: _title,
                    style: Theme.of(context).textTheme.titleLarge,
                    decoration: const InputDecoration(
                      labelText: 'Title',
                      border: InputBorder.none,
                    ),
                    onSubmitted: (_) => _saveTitle(),
                  ),
                ),
                IconButton(
                  key: const ValueKey('source-title-save'),
                  tooltip: 'Save title',
                  onPressed: _saveTitle,
                  icon: Icon(MdiIcons.check),
                ),
              ],
            ),
            if (_note != null)
              Padding(
                padding: const EdgeInsets.only(bottom: 8),
                child: Text(_note!, key: const ValueKey('source-fetch-note')),
              ),
            if (_error != null)
              Padding(
                padding: const EdgeInsets.only(bottom: 8),
                child: Text(
                  _error!,
                  style: TextStyle(color: Theme.of(context).colorScheme.error),
                ),
              ),
            if (widget.readingEnabled) ...[
              Wrap(
                spacing: 8,
                runSpacing: 8,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  Text(
                    _readingState == null ? 'Sin estado' : _readingState!,
                    style: Theme.of(context).textTheme.labelLarge,
                  ),
                  if (_readingState != 'consumido')
                    TextButton(
                      key: const ValueKey('reading-consumido'),
                      onPressed: () => _setReadingState('consumido'),
                      child: const Text('Mark read'),
                    ),
                  if (_readingState != 'leyendo')
                    TextButton(
                      key: const ValueKey('reading-leyendo'),
                      onPressed: () => _setReadingState('leyendo'),
                      child: const Text('Reading'),
                    ),
                  TextButton(
                    key: const ValueKey('reading-abandonado'),
                    onPressed: _abandon,
                    child: const Text('Abandon'),
                  ),
                ],
              ),
              const SizedBox(height: 8),
            ],
            const Divider(),
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 8),
              child: Text(
                'Metadata · ${_properties.length}',
                style: Theme.of(context).textTheme.titleSmall,
              ),
            ),
            if (_loading)
              const Center(child: CircularProgressIndicator())
            else
              for (final property in _properties)
                Padding(
                  padding: const EdgeInsets.only(bottom: 12),
                  child: PropertyValueCell(
                    key: ValueKey('source-property-${property.property.uuid}'),
                    property: property.property,
                    values: property.values,
                    fromClass: property.boundBy != null,
                    onChanged: (value) async {
                      try {
                        await widget.onProperty(
                          widget.source,
                          property.property.uuid,
                          value,
                        );
                        await _load();
                      } catch (error) {
                        if (mounted) setState(() => _error = error.toString());
                      }
                    },
                  ),
                ),
          ],
        ),
      ),
    );
  }
}
