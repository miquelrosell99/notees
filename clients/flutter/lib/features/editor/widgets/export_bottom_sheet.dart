import 'dart:async';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';
import 'package:provider/provider.dart';
import 'package:share_plus/share_plus.dart' as share_plus;

import '../../../data/repositories/asset_repository.dart';
import '../../../data/repositories/node_cache_repository.dart';
import '../../../domain/services/export_document.dart';
import '../../../domain/services/export_service.dart';
import '../../../shared/widgets/bottom_sheet_drag_handle.dart';
import '../../../shared/widgets/fleet_card.dart';
import '../../auth/providers/auth_provider.dart';
import 'pdf_document_preview.dart';

class ExportBottomSheet extends StatefulWidget {
  const ExportBottomSheet({
    super.key,
    required this.nodeUuid,
    this.nodeName,
    this.service,
    this.onShare,
  });

  final String nodeUuid;
  final String? nodeName;
  final ExportService? service;
  final Future<void> Function(ExportedDocument document)? onShare;

  static Future<void> show(
    BuildContext context, {
    required String nodeUuid,
    String? nodeName,
  }) {
    HapticFeedback.lightImpact();
    return showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(28)),
      ),
      builder: (_) => ChangeNotifierProvider<AuthProvider>.value(
        value: context.read<AuthProvider>(),
        child: ExportBottomSheet(nodeUuid: nodeUuid, nodeName: nodeName),
      ),
    );
  }

  @override
  State<ExportBottomSheet> createState() => _ExportBottomSheetState();
}

class _ExportBottomSheetState extends State<ExportBottomSheet> {
  final _previewController = TextEditingController();
  late final ExportService _service = widget.service ?? _createService();

  ExportService _createService() {
    final sync = context.read<AuthProvider>().syncService!;
    final assets = AssetRepository(dio: sync.dio, syncService: sync);
    return ExportService(
      NodeCacheRepository(sync.database),
      assetBytes: assets.downloadBytes,
      assetName: (id) async => (await assets.fetchAssetInfo(id)).filename,
    );
  }

  Timer? _previewTimer;
  Uint8List? _previewBytes;
  var _format = 'markdown';
  var _includeChildPages = true;
  var _includeEmbedded = false;
  var _hideEmptyProperties = true;
  var _showTypeLabels = false;
  var _layout = 'notes';
  var _pageFormat = 'a4';
  var _includeAssets = false;
  var _loading = true;
  var _exporting = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    _schedulePreview();
  }

  @override
  void dispose() {
    _previewTimer?.cancel();
    _previewController.dispose();
    super.dispose();
  }

  ExportOptions get _options => ExportOptions(
    includeEmbedded: _includeEmbedded,
    hideEmptyProperties: _hideEmptyProperties,
    showTypeLabels: _showTypeLabels,
    layout: _layout,
    pageFormat: _pageFormat,
    includeAssets: _format == 'zip' && _includeAssets,
  );

  Future<ExportedDocument> _exportSelected() => switch (_format) {
    'zip' => _service.exportMarkdownBundle(
      widget.nodeUuid,
      options: _options,
      includeChildPages: _includeChildPages,
      includeAssets: _includeAssets,
    ),
    'pdf' => _service.exportPdf(
      widget.nodeUuid,
      options: _options,
      includeChildPages: _includeChildPages,
    ),
    'docx' => _service.exportDocx(
      widget.nodeUuid,
      options: _options,
      includeChildPages: _includeChildPages,
    ),
    'html' => _service.exportHtml(
      widget.nodeUuid,
      options: _options,
      includeChildPages: _includeChildPages,
    ),
    'latex' => _service.exportLatex(
      widget.nodeUuid,
      options: _options,
      includeChildPages: _includeChildPages,
    ),
    'json' => _service.exportJsonArchive(
      widget.nodeUuid,
      includeChildPages: _includeChildPages,
    ),
    _ => _service.exportMarkdown(
      widget.nodeUuid,
      options: _options,
      includeChildPages: _includeChildPages,
    ),
  };

  void _schedulePreview() {
    _previewTimer?.cancel();
    setState(() => _loading = true);
    _previewTimer = Timer(const Duration(milliseconds: 300), _loadPreview);
  }

  Future<void> _loadPreview() async {
    final format = _format;
    try {
      final exported = await _exportSelected();
      if (!mounted || format != _format) return;
      _previewController.text = exported.text;
      setState(() {
        if (format == 'pdf') _previewBytes = exported.binaryBytes;
        _loading = false;
        _error = null;
      });
    } catch (error) {
      if (mounted) {
        setState(() {
          _loading = false;
          _error = '$error';
        });
      }
    }
  }

  Future<void> _copy() async {
    await Clipboard.setData(ClipboardData(text: _previewController.text));
    if (mounted) {
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(const SnackBar(content: Text('Preview copied')));
    }
  }

  Future<void> _share() async {
    setState(() {
      _exporting = true;
      _error = null;
    });
    try {
      final exported = await _exportSelected();
      final custom = widget.onShare;
      if (custom != null) {
        await custom(exported);
      } else {
        final directory = await getTemporaryDirectory();
        final file = await File(
          p.join(directory.path, exported.filename),
        ).writeAsBytes(exported.bytes, flush: true);
        await share_plus.SharePlus.instance.share(
          share_plus.ShareParams(
            files: [share_plus.XFile(file.path, mimeType: exported.mimeType)],
            subject: widget.nodeName ?? 'Notees export',
            fileNameOverrides: [exported.filename],
          ),
        );
      }
    } catch (error) {
      if (mounted) setState(() => _error = '$error');
    } finally {
      if (mounted) setState(() => _exporting = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return SafeArea(
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(20, 8, 20, 24),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            const BottomSheetDragHandle(),
            Row(
              children: [
                Expanded(
                  child: Text(
                    widget.nodeName?.isNotEmpty == true
                        ? 'Export: ${widget.nodeName}'
                        : 'Export',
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
            DropdownButtonFormField<String>(
              key: const ValueKey('export-format'),
              initialValue: _format,
              decoration: const InputDecoration(labelText: 'Format'),
              items: const [
                DropdownMenuItem(value: 'markdown', child: Text('Markdown')),
                DropdownMenuItem(
                  value: 'zip',
                  child: Text('Markdown bundle (.zip)'),
                ),
                DropdownMenuItem(value: 'html', child: Text('HTML')),
                DropdownMenuItem(value: 'pdf', child: Text('PDF')),
                DropdownMenuItem(value: 'docx', child: Text('Word (.docx)')),
                DropdownMenuItem(value: 'latex', child: Text('LaTeX')),
                DropdownMenuItem(value: 'json', child: Text('JSON archive')),
              ],
              onChanged: _exporting
                  ? null
                  : (value) {
                      setState(() => _format = value ?? 'markdown');
                      _schedulePreview();
                    },
            ),
            if (_format == 'pdf' ||
                _format == 'latex' ||
                _format == 'docx') ...[
              const SizedBox(height: 12),
              DropdownButtonFormField<String>(
                key: const ValueKey('export-layout'),
                initialValue: _layout,
                decoration: const InputDecoration(labelText: 'Layout'),
                items: [
                  const DropdownMenuItem(value: 'notes', child: Text('Notes')),
                  const DropdownMenuItem(value: 'essay', child: Text('Essay')),
                  DropdownMenuItem(
                    value: 'academic',
                    child: Text(
                      _format == 'docx' ? 'Academic' : 'Academic (two columns)',
                    ),
                  ),
                ],
                onChanged: _exporting
                    ? null
                    : (value) {
                        setState(() => _layout = value ?? 'notes');
                        _schedulePreview();
                      },
              ),
            ],
            if (_format == 'pdf') ...[
              const SizedBox(height: 12),
              DropdownButtonFormField<String>(
                key: const ValueKey('export-page-format'),
                initialValue: _pageFormat,
                decoration: const InputDecoration(labelText: 'Page size'),
                items: const [
                  DropdownMenuItem(value: 'a4', child: Text('A4')),
                  DropdownMenuItem(value: 'letter', child: Text('Letter')),
                ],
                onChanged: _exporting
                    ? null
                    : (value) {
                        setState(() => _pageFormat = value ?? 'a4');
                        _schedulePreview();
                      },
              ),
            ],
            const SizedBox(height: 12),
            FleetCard(
              child: ExpansionTile(
                title: const Text('Options'),
                initiallyExpanded: true,
                children: [
                  SwitchListTile(
                    title: const Text('Include child pages'),
                    value: _includeChildPages,
                    onChanged: _exporting
                        ? null
                        : (value) {
                            setState(() => _includeChildPages = value);
                            _schedulePreview();
                          },
                  ),
                  if (_format == 'zip')
                    SwitchListTile(
                      title: const Text('Include asset files'),
                      value: _includeAssets,
                      onChanged: _exporting
                          ? null
                          : (value) {
                              setState(() => _includeAssets = value);
                              _schedulePreview();
                            },
                    ),
                  if (_format != 'json')
                    SwitchListTile(
                      title: const Text('Expand embedded pages inline'),
                      value: _includeEmbedded,
                      onChanged: _exporting
                          ? null
                          : (value) {
                              setState(() => _includeEmbedded = value);
                              _schedulePreview();
                            },
                    ),
                  if (_format != 'json')
                    SwitchListTile(
                      title: const Text('Hide empty properties'),
                      value: _hideEmptyProperties,
                      onChanged: _exporting
                          ? null
                          : (value) {
                              setState(() => _hideEmptyProperties = value);
                              _schedulePreview();
                            },
                    ),
                  if (_format != 'json')
                    SwitchListTile(
                      title: const Text('Show classes'),
                      value: _showTypeLabels,
                      onChanged: _exporting
                          ? null
                          : (value) {
                              setState(() => _showTypeLabels = value);
                              _schedulePreview();
                            },
                    ),
                ],
              ),
            ),
            const SizedBox(height: 16),
            Row(
              children: [
                Text(switch (_format) {
                  'docx' => 'Word document',
                  'pdf' => 'PDF preview',
                  _ => 'Preview',
                }, style: Theme.of(context).textTheme.titleSmall),
                const Spacer(),
                if (_loading)
                  const SizedBox(
                    width: 18,
                    height: 18,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  ),
              ],
            ),
            const SizedBox(height: 8),
            if (_format == 'docx')
              const FleetCard(
                child: Padding(
                  padding: EdgeInsets.all(16),
                  child: Text(
                    'Word documents are binary packages, so a text preview is not available. Share the file to open it in a compatible editor.',
                  ),
                ),
              )
            else if (_format == 'pdf')
              SizedBox(
                height: 420,
                child: ClipRRect(
                  borderRadius: BorderRadius.circular(12),
                  child: PdfDocumentPreview(
                    key: const ValueKey('export-pdf-preview'),
                    bytes: _previewBytes,
                  ),
                ),
              )
            else
              SizedBox(
                height: 260,
                child: TextField(
                  key: const ValueKey('export-preview'),
                  controller: _previewController,
                  readOnly: true,
                  maxLines: null,
                  expands: true,
                  textAlignVertical: TextAlignVertical.top,
                  decoration: const InputDecoration(
                    border: OutlineInputBorder(),
                    contentPadding: EdgeInsets.all(12),
                  ),
                  style: Theme.of(
                    context,
                  ).textTheme.bodySmall?.copyWith(fontFamily: 'monospace'),
                ),
              ),
            if (_error != null)
              Padding(
                padding: const EdgeInsets.only(top: 12),
                child: Semantics(
                  liveRegion: true,
                  child: Text(
                    _error!,
                    style: TextStyle(
                      color: Theme.of(context).colorScheme.error,
                    ),
                  ),
                ),
              ),
            const SizedBox(height: 16),
            Row(
              children: [
                if (_format != 'docx' && _format != 'pdf') ...[
                  Expanded(
                    child: OutlinedButton.icon(
                      onPressed: _previewController.text.isEmpty ? null : _copy,
                      icon: Icon(MdiIcons.contentCopy),
                      label: const Text('Copy'),
                    ),
                  ),
                  const SizedBox(width: 12),
                ],
                Expanded(
                  child: FilledButton.icon(
                    key: const ValueKey('export-share'),
                    onPressed: _exporting || _loading ? null : _share,
                    icon: _exporting
                        ? const SizedBox(
                            width: 18,
                            height: 18,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : Icon(MdiIcons.shareVariant),
                    label: Text(_exporting ? 'Exporting…' : 'Share file'),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}
