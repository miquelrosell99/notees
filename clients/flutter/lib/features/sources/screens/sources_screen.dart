import 'dart:async';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:go_router/go_router.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';
import 'package:provider/provider.dart';
import 'package:share_plus/share_plus.dart' as share_plus;

import '../../../core/routing/router.dart';
import '../../../core/utils/uuid7.dart';
import '../../../data/repositories/node_repository.dart';
import '../../../domain/models/relay/operation_payloads.dart';
import '../../../domain/models/source_entry.dart';
import '../../../domain/services/node_merge_service.dart';
import '../../../domain/services/source_bibliography.dart';
import '../../../domain/services/source_duplicates.dart';
import '../../../domain/services/source_matrix.dart';
import '../../../domain/services/source_resolver_service.dart';
import '../../../domain/services/source_service.dart';
import '../../../domain/services/source_settings_service.dart';
import '../../../domain/services/workflow_service.dart';
import '../../../shared/widgets/empty_state.dart';
import '../../../shared/widgets/fleet_card.dart';
import '../../../shared/widgets/skeletons.dart';
import '../../auth/providers/auth_provider.dart';
import '../../library/widgets/add_source_sheet.dart';
import '../widgets/source_duplicates_view.dart';
import '../widgets/source_detail_sheet.dart';
import '../widgets/source_import_sheet.dart';
import '../widgets/source_matrix_view.dart';

typedef SourcesLoader = Future<SourceLibrary> Function();
typedef SourceOpener = Future<void> Function(SourceEntry source);
typedef SourceDetailLauncher = Future<void> Function(SourceEntry source);
typedef SourceAdder = Future<void> Function();
typedef SourceTypeEnabler = Future<void> Function(String classKey);
typedef SourcesQueryChanged = void Function(Uri uri);
typedef SourceMatrixLoader =
    Future<SourceMatrixData> Function(List<String> ids);
typedef MatrixShareHandler = Future<void> Function(String csv);
typedef ComparisonLauncher = Future<void> Function();

class SourcesScreen extends StatefulWidget {
  const SourcesScreen({
    super.key,
    this.initialQuery = '',
    this.initialType,
    this.initialSort,
    this.initialMatrixIds,
    this.loader,
    this.opener,
    this.detailLauncher,
    this.adder,
    this.typeEnabler,
    this.onQueryChanged,
    this.mergeLauncher,
    this.matrixLoader,
    this.matrixShareHandler,
    this.comparisonLauncher,
  });

  @visibleForTesting
  static share_plus.SharePlus? debugShareClient;

  final String initialQuery;
  final String? initialType;
  final SourceSort? initialSort;
  final List<String>? initialMatrixIds;
  final SourcesLoader? loader;
  final SourceOpener? opener;
  final SourceDetailLauncher? detailLauncher;
  final SourceAdder? adder;
  final SourceTypeEnabler? typeEnabler;
  final SourcesQueryChanged? onQueryChanged;
  final SourceMergeLauncher? mergeLauncher;
  final SourceMatrixLoader? matrixLoader;
  final MatrixShareHandler? matrixShareHandler;
  final ComparisonLauncher? comparisonLauncher;

  @override
  State<SourcesScreen> createState() => _SourcesScreenState();
}

class _SourcesScreenState extends State<SourcesScreen> {
  late final _searchController = TextEditingController(
    text: widget.initialQuery,
  );
  Timer? _queryDebounce;
  SourceLibrary _library = const SourceLibrary(entries: [], facets: []);
  late String _query = widget.initialQuery;
  late String? _type = widget.initialType?.isEmpty == true
      ? null
      : widget.initialType;
  late SourceSort? _sort = widget.initialSort;
  late List<String>? _matrixIds = widget.initialMatrixIds;
  SourceMatrixData _matrix = const SourceMatrixData([], []);
  final _selectedMatrixFields = <String>{};
  bool _matrixLoading = false;
  bool _comparisonBusy = false;
  WorkflowState _workflowState = WorkflowState.available;
  bool _loading = true;
  bool _hiddenOpen = false;
  bool _duplicates = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _queryDebounce?.cancel();
    _searchController.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    if (mounted) setState(() => _loading = true);
    try {
      final loader = widget.loader ?? _loadProduction;
      final library = await loader();
      if (!mounted) return;
      setState(() {
        _library = library;
        if (_type != null &&
            library.facets.every((facet) => facet.classKey != _type)) {
          _type = null;
        }
        _error = null;
      });
      if (_matrixIds != null) await _loadMatrix();
    } catch (error) {
      if (mounted) setState(() => _error = error.toString());
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<SourceLibrary> _loadProduction() {
    final auth = context.read<AuthProvider>();
    return SourceService(
      NodeRepository(dio: auth.dio!, syncService: auth.syncService),
    ).load();
  }

  Future<void> _loadMatrix() async {
    final ids = _matrixIds;
    if (ids == null) return;
    if (mounted) setState(() => _matrixLoading = true);
    try {
      final loader = widget.matrixLoader ?? _loadProductionMatrix;
      final matrix = await loader(ids);
      if (widget.comparisonLauncher == null && mounted) {
        final auth = context.read<AuthProvider>();
        final state = await WorkflowService(auth.syncService!).state();
        if (mounted) {
          setState(() {
            _matrix = matrix;
            _workflowState = state;
          });
        }
      } else if (mounted) {
        setState(() => _matrix = matrix);
      }
    } finally {
      if (mounted) setState(() => _matrixLoading = false);
    }
  }

  Future<SourceMatrixData> _loadProductionMatrix(List<String> ids) {
    final auth = context.read<AuthProvider>();
    return SourceMatrixService(
      NodeRepository(dio: auth.dio!, syncService: auth.syncService),
    ).load(ids);
  }

  List<SourceEntry> get _visible => sortSourceEntries([
    for (final source in _library.entries)
      if (source.matches(_query, _type)) source,
  ], _sort);

  void _syncQuery() {
    final uri = Uri(
      path: Routes.sources,
      queryParameters: <String, String>{
        'type': ?_type,
        if (_query.isNotEmpty) 'q': _query,
        if (_sort != null) 'sort': _sort!.queryValue,
        if (_matrixIds != null) 'mode': 'matrix',
        if (_matrixIds?.isNotEmpty == true) 'ids': _matrixIds!.join(','),
      },
    );
    final callback = widget.onQueryChanged;
    if (callback != null) {
      callback(uri);
    } else {
      unawaited(SystemNavigator.routeInformationUpdated(uri: uri));
    }
  }

  void _search(String value) {
    setState(() => _query = value);
    _queryDebounce?.cancel();
    _queryDebounce = Timer(const Duration(milliseconds: 250), _syncQuery);
  }

  void _pickType(String? type) {
    HapticFeedback.lightImpact();
    setState(() => _type = _type == type ? null : type);
    _syncQuery();
  }

  void _sortBy(SourceSortField field) {
    HapticFeedback.lightImpact();
    setState(() {
      _sort = SourceSort(
        field,
        _sort?.field == field && _sort?.direction == SourceSortDirection.asc
            ? SourceSortDirection.desc
            : SourceSortDirection.asc,
      );
    });
    _syncQuery();
  }

  Future<void> _open(SourceEntry source) async {
    final detailLauncher = widget.detailLauncher;
    if (detailLauncher != null) {
      await detailLauncher(source);
      return;
    }
    final auth = context.read<AuthProvider>();
    final repo = NodeRepository(dio: auth.dio!, syncService: auth.syncService);
    final resolver = SourceResolverService(sync: auth.syncService!);
    final sourceSettings = SourceSettingsService(auth.syncService!);
    final readingEnabled =
        (await sourceSettings.read())['readingTracker'] == true;
    if (!mounted) return;
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (sheetContext) => FractionallySizedBox(
        heightFactor: 0.85,
        child: SourceDetailSheet(
          source: source,
          loader: repo.fetchNodeProperties,
          onTitle: (source, title) => repo.updateNode(source.id, name: title),
          onProperty: (source, schemaId, value) =>
              repo.setNodeProperty(source.id, schemaId, value),
          onFetch: (source) async {
            final record = await resolver.resolveIdentifier(
              repo.dio,
              source.doi.isNotEmpty ? source.doi : source.pmid,
            );
            return resolver.updateExisting(source.id, record);
          },
          onDelete: (source) => repo.deleteNode(source.id),
          readingEnabled: readingEnabled,
          onReadingState: (source, state) =>
              sourceSettings.setReadingState(source, state),
          onAbandonReason: (source, reason) => auth.syncService!.emitLocal(
            opType: 'object.create',
            payload: OperationPayloads.objectCreate(
              objectId: Uuid7.generate(),
              parentId: source.id,
              isEmbedded: true,
              contentAst: [
                {'type': 'text', 'text': 'Abandonado: $reason'},
              ],
            ),
            affectedNodeIds: [source.id],
          ),
          onOpen: (source) async {
            Navigator.of(sheetContext).pop();
            await _openPage(source);
          },
        ),
      ),
    );
    if (mounted) await _load();
  }

  Future<void> _openPage(SourceEntry source) async {
    final opener = widget.opener;
    if (opener != null) {
      await opener(source);
      return;
    }
    await context.push('${Routes.editor}/${source.id}');
    if (mounted) await _load();
  }

  Future<void> _addSource() async {
    final adder = widget.adder;
    if (adder != null) {
      await adder();
      await _load();
      return;
    }
    if (!mounted) return;
    await showAddSourceSheet(
      context,
      onOpenNode: (nodeId) async {
        await context.push('${Routes.editor}/$nodeId');
        if (mounted) await _load();
      },
    );
    if (mounted) await _load();
  }

  Future<void> _enableType(String classKey) async {
    try {
      final enabler = widget.typeEnabler ?? _enableProductionType;
      await enabler(classKey);
      await _load();
    } catch (error) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Could not enable source type: $error')),
        );
      }
    }
  }

  Future<void> _enableProductionType(String classKey) {
    final auth = context.read<AuthProvider>();
    return SourceService(
      NodeRepository(dio: auth.dio!, syncService: auth.syncService),
    ).enableType(classKey);
  }

  Future<void> _addMatrixSource() async {
    final picked = await showModalBottomSheet<SourceEntry>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (_) => FractionallySizedBox(
        heightFactor: 0.7,
        child: SourcePickerSheet(
          sources: [
            for (final source in _library.entries)
              if (_matrixIds?.contains(source.id) != true) source,
          ],
        ),
      ),
    );
    if (picked == null || !mounted) return;
    setState(() => _matrixIds = [...?_matrixIds, picked.id]);
    _syncQuery();
    await _loadMatrix();
  }

  Future<void> _removeMatrixSource(String id) async {
    setState(
      () => _matrixIds = [
        for (final current in _matrixIds ?? const <String>[])
          if (current != id) current,
      ],
    );
    _syncQuery();
    await _loadMatrix();
  }

  Future<void> _newComparison() async {
    if (_comparisonBusy) return;
    setState(() => _comparisonBusy = true);
    try {
      final launcher = widget.comparisonLauncher;
      if (launcher != null) {
        await launcher();
        return;
      }
      final auth = context.read<AuthProvider>();
      final workflows = WorkflowService(auth.syncService!);
      if (_workflowState != WorkflowState.installed) {
        await workflows.materialize('enabled');
      }
      final id = await workflows.createComparison(_matrixIds ?? const []);
      if (mounted) await context.push('${Routes.editor}/$id');
      if (mounted) await _loadMatrix();
    } catch (error) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Could not create comparison: $error')),
        );
      }
    } finally {
      if (mounted) setState(() => _comparisonBusy = false);
    }
  }

  Future<void> _exportMatrix() async {
    final fields = [
      for (final field in _matrix.fields)
        if (_selectedMatrixFields.contains(field.schemaId)) field,
    ];
    final csv = matrixCsv(fields, _matrix.rows);
    final handler = widget.matrixShareHandler ?? _shareProductionMatrix;
    await handler(csv);
  }

  Future<void> _shareProductionMatrix(String csv) async {
    final directory = await getTemporaryDirectory();
    final file = await File(
      p.join(directory.path, 'sources-matrix.csv'),
    ).writeAsString(csv, flush: true);
    await (SourcesScreen.debugShareClient ?? share_plus.SharePlus.instance)
        .share(
          share_plus.ShareParams(
            files: [share_plus.XFile(file.path, mimeType: 'text/csv')],
            subject: 'Notees literature matrix',
            fileNameOverrides: const ['sources-matrix.csv'],
          ),
        );
  }

  Future<void> _merge(SourceDuplicateGroup group) async {
    final launcher = widget.mergeLauncher;
    if (launcher != null) {
      await launcher(group);
      await _load();
      return;
    }
    final auth = context.read<AuthProvider>();
    final merges = NodeMergeService(auth.syncService!);
    final merged = await showModalBottomSheet<bool>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (_) => SourceMergeSheet(
        group: group,
        preview: merges.preview,
        apply: merges.apply,
      ),
    );
    if (merged == true && mounted) await _load();
  }

  void _toggleMatrixView() {
    setState(() => _matrixIds = _matrixIds == null ? [] : null);
    _syncQuery();
  }

  void _toggleDuplicatesView() {
    setState(() => _duplicates = !_duplicates);
  }

  Future<void> _importBibliography() async {
    final applied = await showSourceImportSheet(context);
    if (!mounted || !applied) return;
    await _load();
    if (mounted) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Bibliography imported.')),
      );
    }
  }

  Future<void> _exportBibliography() async {
    final entries = _visible;
    if (entries.isEmpty) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('No sources match the current filters.')),
      );
      return;
    }
    final format = await showModalBottomSheet<String>(
      context: context,
      showDragHandle: true,
      builder: (sheetContext) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            ListTile(
              key: const ValueKey('source-export-bibtex'),
              leading: Icon(MdiIcons.fileDelimitedOutline),
              title: const Text('BibTeX (.bib)'),
              subtitle: Text('${entries.length} sources'),
              onTap: () => Navigator.of(sheetContext).pop('bibtex'),
            ),
            ListTile(
              key: const ValueKey('source-export-csl'),
              leading: Icon(MdiIcons.codeJson),
              title: const Text('CSL JSON'),
              subtitle: Text('${entries.length} sources'),
              onTap: () => Navigator.of(sheetContext).pop('csl'),
            ),
          ],
        ),
      ),
    );
    if (format == null || !mounted) return;
    try {
      final bibtex = format == 'bibtex';
      final content = bibtex
          ? sourcesToBibtex(entries)
          : sourcesToCslJson(entries);
      final directory = await getTemporaryDirectory();
      final filename = bibtex ? 'sources.bib' : 'sources.json';
      final file = await File(
        p.join(directory.path, filename),
      ).writeAsString(content, flush: true);
      await (SourcesScreen.debugShareClient ?? share_plus.SharePlus.instance)
          .share(
            share_plus.ShareParams(
              files: [
                share_plus.XFile(
                  file.path,
                  mimeType: bibtex ? 'application/x-bibtex' : 'application/json',
                ),
              ],
              subject: 'Notees bibliography',
              fileNameOverrides: [filename],
            ),
          );
    } catch (error) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Could not export bibliography: $error')),
        );
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final visible = _visible;
    final compact = MediaQuery.of(context).size.width < 600;
    return Scaffold(
      appBar: AppBar(
        title: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            const Text('Sources'),
            const SizedBox(width: 8),
            _CountBadge(count: visible.length),
          ],
        ),
        actions: [
          if (compact)
            PopupMenuButton<String>(
              key: const ValueKey('source-view-options'),
              tooltip: 'Source views',
              icon: Icon(MdiIcons.dotsVertical),
              onSelected: (value) {
                if (value == 'import') _importBibliography();
                if (value == 'export') _exportBibliography();
                if (value == 'matrix') _toggleMatrixView();
                if (value == 'duplicates') _toggleDuplicatesView();
              },
              itemBuilder: (_) => [
                const PopupMenuItem(
                  key: ValueKey('source-import'),
                  value: 'import',
                  child: Text('Import bibliography'),
                ),
                const PopupMenuItem(
                  key: ValueKey('source-export'),
                  value: 'export',
                  child: Text('Export bibliography'),
                ),
                PopupMenuItem(
                  key: const ValueKey('source-matrix'),
                  value: 'matrix',
                  child: Text(
                    _matrixIds == null
                        ? 'Show comparison matrix'
                        : 'Show source library',
                  ),
                ),
                PopupMenuItem(
                  key: const ValueKey('source-duplicates'),
                  value: 'duplicates',
                  child: Text(
                    _duplicates ? 'Show source library' : 'Show duplicates',
                  ),
                ),
              ],
            )
          else ...[
            IconButton(
              key: const ValueKey('source-matrix'),
              tooltip: _matrixIds == null
                  ? 'Show comparison matrix'
                  : 'Show source library',
              isSelected: _matrixIds != null,
              onPressed: _toggleMatrixView,
              icon: Icon(MdiIcons.compare),
            ),
            IconButton(
              key: const ValueKey('source-duplicates'),
              tooltip: _duplicates ? 'Show source library' : 'Show duplicates',
              isSelected: _duplicates,
              onPressed: _toggleDuplicatesView,
              icon: Icon(MdiIcons.contentDuplicate),
            ),
          ],
          if (!compact) ...[
            IconButton(
              key: const ValueKey('source-import'),
              tooltip: 'Import bibliography',
              onPressed: _importBibliography,
              icon: Icon(MdiIcons.fileUploadOutline),
            ),
            IconButton(
              key: const ValueKey('source-export'),
              tooltip: 'Export bibliography',
              onPressed: _exportBibliography,
              icon: Icon(MdiIcons.exportVariant),
            ),
          ],
          IconButton(
            key: const ValueKey('source-add'),
            tooltip: 'Add source',
            onPressed: _addSource,
            icon: Icon(MdiIcons.bookPlusOutline),
          ),
        ],
      ),
      body: RefreshIndicator(
        onRefresh: _load,
        child: _loading
            ? const CardListSkeleton(key: ValueKey('sources-loading'))
            : _error != null
            ? ListView(
                children: [
                  EmptyState(
                    icon: MdiIcons.alertCircleOutline,
                    title: 'Could not load sources',
                    subtitle: _error,
                  ),
                  Center(
                    child: FilledButton.tonalIcon(
                      onPressed: _load,
                      icon: Icon(MdiIcons.refresh),
                      label: const Text('Retry'),
                    ),
                  ),
                ],
              )
            : LayoutBuilder(
                builder: (context, constraints) {
                  final wide = constraints.maxWidth >= 900;
                  if (!wide) return _buildCompact(visible);
                  return Row(
                    children: [
                      SizedBox(
                        width: 264,
                        child: _FacetPanel(
                          facets: _library.facets,
                          total: _library.entries.length,
                          selected: _type,
                          hiddenOpen: _hiddenOpen,
                          onHiddenToggle: () =>
                              setState(() => _hiddenOpen = !_hiddenOpen),
                          onPick: _pickType,
                          onEnable: _enableType,
                        ),
                      ),
                      const VerticalDivider(width: 1),
                      Expanded(child: _buildTable(visible)),
                    ],
                  );
                },
              ),
      ),
    );
  }

  Widget _searchField() => TextField(
    key: const ValueKey('source-search'),
    controller: _searchController,
    onChanged: _search,
    decoration: InputDecoration(
      hintText: 'Search titles, authors, or citekeys',
      prefixIcon: Icon(MdiIcons.magnify),
      suffixIcon: _query.isEmpty
          ? null
          : IconButton(
              tooltip: 'Clear source search',
              onPressed: () {
                _searchController.clear();
                _search('');
              },
              icon: const Icon(Icons.close),
            ),
    ),
  );

  Widget _buildCompact(List<SourceEntry> visible) {
    final enabled = _library.facets.where((facet) => !facet.archived).toList()
      ..sort((a, b) => a.label.compareTo(b.label));
    return ListView(
      padding: const EdgeInsets.fromLTRB(16, 8, 16, 32),
      children: [
        _searchField(),
        const SizedBox(height: 12),
        SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          child: Row(
            children: [
              Padding(
                padding: const EdgeInsets.only(right: 8),
                child: FilterChip(
                  key: const ValueKey('source-type-all'),
                  selected: _type == null,
                  label: Text('All · ${_library.entries.length}'),
                  onSelected: (_) => _pickType(null),
                ),
              ),
              for (final facet in enabled)
                Padding(
                  padding: const EdgeInsets.only(right: 8),
                  child: FilterChip(
                    key: ValueKey('source-type-${facet.classKey}'),
                    selected: _type == facet.classKey,
                    label: Text('${facet.label} · ${facet.count}'),
                    onSelected: (_) => _pickType(facet.classKey),
                  ),
                ),
            ],
          ),
        ),
        const SizedBox(height: 8),
        Row(
          children: [
            Expanded(
              child: Text(
                '${visible.length} of ${_library.entries.length}',
                style: Theme.of(context).textTheme.labelMedium,
              ),
            ),
            if (!_duplicates)
              PopupMenuButton<SourceSortField>(
                key: const ValueKey('source-sort'),
                tooltip: 'Sort sources',
                icon: Icon(MdiIcons.sort),
                onSelected: _sortBy,
                itemBuilder: (_) => [
                  for (final field in SourceSortField.values)
                    PopupMenuItem(
                      value: field,
                      child: Row(
                        children: [
                          Expanded(child: Text(_sortLabel(field))),
                          if (_sort?.field == field)
                            Icon(
                              _sort?.direction == SourceSortDirection.asc
                                  ? MdiIcons.arrowUp
                                  : MdiIcons.arrowDown,
                              size: 18,
                            ),
                        ],
                      ),
                    ),
                ],
              ),
          ],
        ),
        if (_matrixIds != null)
          _matrixLoading
              ? const Center(child: CircularProgressIndicator())
              : SourceMatrixView(
                  fields: _matrix.fields,
                  rows: _matrix.rows,
                  selectedFields: _selectedMatrixFields,
                  onAdd: _addMatrixSource,
                  onRemove: _removeMatrixSource,
                  onToggleField: (schemaId) => setState(() {
                    if (!_selectedMatrixFields.add(schemaId)) {
                      _selectedMatrixFields.remove(schemaId);
                    }
                  }),
                  onExport: _exportMatrix,
                  onNewComparison: _newComparison,
                  researchInstalled: _workflowState == WorkflowState.installed,
                  comparisonBusy: _comparisonBusy,
                )
        else if (_duplicates)
          SourceDuplicatesView(
            groups: groupSourceDuplicates(visible),
            onMerge: _merge,
          )
        else if (visible.isEmpty)
          _emptyState()
        else
          for (final source in visible)
            Padding(
              padding: const EdgeInsets.only(bottom: 10),
              child: _SourceCard(source: source, onOpen: () => _open(source)),
            ),
      ],
    );
  }

  Widget _buildTable(List<SourceEntry> visible) {
    if (_matrixIds != null) {
      return Padding(
        padding: const EdgeInsets.all(16),
        child: _matrixLoading
            ? const Center(child: CircularProgressIndicator())
            : SourceMatrixView(
                fields: _matrix.fields,
                rows: _matrix.rows,
                selectedFields: _selectedMatrixFields,
                onAdd: _addMatrixSource,
                onRemove: _removeMatrixSource,
                onToggleField: (schemaId) => setState(() {
                  if (!_selectedMatrixFields.add(schemaId)) {
                    _selectedMatrixFields.remove(schemaId);
                  }
                }),
                onExport: _exportMatrix,
                onNewComparison: _newComparison,
                researchInstalled: _workflowState == WorkflowState.installed,
                comparisonBusy: _comparisonBusy,
              ),
      );
    }
    if (_duplicates) {
      return ListView(
        padding: const EdgeInsets.all(16),
        children: [
          _searchField(),
          const SizedBox(height: 16),
          SourceDuplicatesView(
            groups: groupSourceDuplicates(visible),
            onMerge: _merge,
          ),
        ],
      );
    }
    if (_library.entries.isEmpty || visible.isEmpty) {
      return ListView(
        padding: const EdgeInsets.all(16),
        children: [_searchField(), const SizedBox(height: 16), _emptyState()],
      );
    }
    final sortIndex = _sort == null
        ? null
        : SourceSortField.values.indexOf(_sort!.field) + 1;
    return LayoutBuilder(
      builder: (context, constraints) => SingleChildScrollView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.all(16),
        child: Column(
          children: [
            _searchField(),
            const SizedBox(height: 16),
            SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              child: SizedBox(
                width: constraints.maxWidth < 932
                    ? 900
                    : constraints.maxWidth - 32,
                child: DataTable(
                  key: const ValueKey('source-table'),
                  showCheckboxColumn: false,
                  sortColumnIndex: sortIndex,
                  sortAscending: _sort?.direction != SourceSortDirection.desc,
                  columns: [
                    const DataColumn(label: Text('Type')),
                    DataColumn(
                      label: const Text('Title'),
                      onSort: (_, _) => _sortBy(SourceSortField.title),
                    ),
                    DataColumn(
                      label: const Text('Authors'),
                      onSort: (_, _) => _sortBy(SourceSortField.authors),
                    ),
                    DataColumn(
                      label: const Text('Year'),
                      numeric: true,
                      onSort: (_, _) => _sortBy(SourceSortField.year),
                    ),
                    DataColumn(
                      label: const Text('Venue'),
                      onSort: (_, _) => _sortBy(SourceSortField.venue),
                    ),
                    DataColumn(
                      label: const Text('Citekey'),
                      onSort: (_, _) => _sortBy(SourceSortField.citekey),
                    ),
                    const DataColumn(label: Text('Attachments')),
                  ],
                  rows: [
                    for (final source in visible)
                      DataRow(
                        key: ValueKey('source-row-${source.id}'),
                        onSelectChanged: (_) => _open(source),
                        cells: [
                          DataCell(Text(source.typeLabel)),
                          DataCell(Text(source.title)),
                          DataCell(Text(source.authorsText)),
                          DataCell(Text(source.year?.toString() ?? '')),
                          DataCell(Text(source.venue)),
                          DataCell(Text(source.citekey)),
                          DataCell(
                            source.attachmentCount == 0
                                ? const SizedBox.shrink()
                                : _AttachmentBadge(
                                    count: source.attachmentCount,
                                  ),
                          ),
                        ],
                      ),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _emptyState() => EmptyState(
    icon: _library.entries.isEmpty
        ? MdiIcons.bookshelf
        : MdiIcons.textBoxSearchOutline,
    title: _library.entries.isEmpty ? 'No sources yet' : 'No sources match',
    subtitle: _library.entries.isEmpty
        ? 'Add a source by DOI to start your bibliography.'
        : 'Try another type, title, author, or citekey.',
  );

  static String _sortLabel(SourceSortField field) => switch (field) {
    SourceSortField.title => 'Title',
    SourceSortField.authors => 'Authors',
    SourceSortField.year => 'Year',
    SourceSortField.venue => 'Venue',
    SourceSortField.citekey => 'Citekey',
  };
}

class _FacetPanel extends StatelessWidget {
  const _FacetPanel({
    required this.facets,
    required this.total,
    required this.selected,
    required this.hiddenOpen,
    required this.onHiddenToggle,
    required this.onPick,
    required this.onEnable,
  });

  final List<SourceFacet> facets;
  final int total;
  final String? selected;
  final bool hiddenOpen;
  final VoidCallback onHiddenToggle;
  final void Function(String? type) onPick;
  final void Function(String type) onEnable;

  @override
  Widget build(BuildContext context) {
    final enabled = facets.where((facet) => !facet.archived).toList()
      ..sort((a, b) => a.label.compareTo(b.label));
    final hidden = facets.where((facet) => facet.archived).toList()
      ..sort((a, b) => a.label.compareTo(b.label));
    return ListView(
      key: const ValueKey('source-facet-list'),
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 16),
      children: [
        ListTile(
          key: const ValueKey('source-facet-all'),
          selected: selected == null,
          title: const Text('All sources'),
          trailing: Text('$total'),
          onTap: () => onPick(null),
        ),
        for (final facet in enabled)
          ListTile(
            key: ValueKey('source-facet-${facet.classKey}'),
            selected: selected == facet.classKey,
            title: Text(facet.label),
            trailing: Text('${facet.count}'),
            onTap: () => onPick(facet.classKey),
          ),
        if (hidden.isNotEmpty) ...[
          const Divider(),
          ListTile(
            title: const Text('Hidden types'),
            trailing: Icon(
              hiddenOpen ? MdiIcons.chevronDown : MdiIcons.chevronRight,
            ),
            onTap: onHiddenToggle,
          ),
          if (hiddenOpen)
            for (final facet in hidden)
              ListTile(
                contentPadding: const EdgeInsets.symmetric(horizontal: 8),
                horizontalTitleGap: 8,
                title: Text('${facet.label} · ${facet.count}'),
                trailing: OutlinedButton(
                  key: ValueKey('source-enable-${facet.classKey}'),
                  style: OutlinedButton.styleFrom(
                    minimumSize: const Size(64, 48),
                  ),
                  onPressed: () => onEnable(facet.classKey),
                  child: const Text('Enable'),
                ),
              ),
        ],
      ],
    );
  }
}

class _SourceCard extends StatelessWidget {
  const _SourceCard({required this.source, required this.onOpen});

  final SourceEntry source;
  final VoidCallback onOpen;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final metadata = [
      if (source.year != null) '${source.year}',
      if (source.venue.isNotEmpty) source.venue,
    ];
    return FleetCard(
      key: ValueKey('source-card-${source.id}'),
      onTap: onOpen,
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Wrap(
              spacing: 8,
              runSpacing: 6,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                _TypeBadge(label: source.typeLabel),
                if (source.citekey.isNotEmpty)
                  Text(
                    source.citekey,
                    style: Theme.of(context).textTheme.labelSmall?.copyWith(
                      color: colors.onSurfaceVariant,
                    ),
                  ),
                if (source.attachmentCount > 0)
                  _AttachmentBadge(count: source.attachmentCount),
              ],
            ),
            const SizedBox(height: 8),
            Text(source.title, style: Theme.of(context).textTheme.titleMedium),
            if (source.authorsText.isNotEmpty) ...[
              const SizedBox(height: 4),
              Text(
                source.authorsText,
                style: Theme.of(context).textTheme.bodySmall,
              ),
            ],
            if (metadata.isNotEmpty) ...[
              const SizedBox(height: 4),
              Text(
                metadata.join(' · '),
                style: Theme.of(
                  context,
                ).textTheme.bodySmall?.copyWith(color: colors.onSurfaceVariant),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

class _TypeBadge extends StatelessWidget {
  const _TypeBadge({required this.label});

  final String label;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
      decoration: BoxDecoration(
        color: colors.surfaceContainerHighest,
        borderRadius: BorderRadius.circular(8),
      ),
      child: Text(label, style: Theme.of(context).textTheme.labelSmall),
    );
  }
}

class _CountBadge extends StatelessWidget {
  const _CountBadge({required this.count});

  final int count;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Semantics(
      liveRegion: true,
      label: '$count sources',
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
        decoration: BoxDecoration(
          color: colors.surfaceContainerHighest,
          borderRadius: BorderRadius.circular(9),
        ),
        child: Text('$count', style: Theme.of(context).textTheme.labelSmall),
      ),
    );
  }
}

class _AttachmentBadge extends StatelessWidget {
  const _AttachmentBadge({required this.count});

  final int count;

  @override
  Widget build(BuildContext context) {
    return Semantics(
      label: '$count attachments',
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(MdiIcons.paperclip, size: 16),
          const SizedBox(width: 2),
          Text('$count', style: Theme.of(context).textTheme.labelSmall),
        ],
      ),
    );
  }
}
