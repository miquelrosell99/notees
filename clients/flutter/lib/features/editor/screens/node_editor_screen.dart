import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:dio/dio.dart';
import 'package:image_picker/image_picker.dart';
import 'package:material_ui/material_ui.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:flutter/services.dart';
import 'package:go_router/go_router.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:uuid/uuid.dart';

import '../../../core/constants/system.dart';
import '../../../core/routing/router.dart';
import '../../../core/utils/ast_builder.dart';
import '../../../core/utils/ast_stringifier.dart';
import '../../../core/utils/class_icon_resolver.dart';
import '../../../core/utils/class_links.dart';
import '../../../core/utils/color_presets.dart';
import '../../../core/utils/date_uuid.dart';
import '../../../core/utils/node_display_name.dart';
import '../../../core/utils/node_icon.dart';
import '../../../core/utils/query_tokens.dart';
import '../../../core/utils/sync_error_message.dart';
import '../../../data/local/app_database.dart';
import '../../../data/models/breadcrumb_item.dart';
import '../../../data/models/class_extender.dart';
import '../../../data/models/linked_reference.dart';
import '../../../data/models/node.dart';
import '../../../domain/query/query_ast.dart';
import '../../../domain/models/relay/operation_payloads.dart';
import '../../../domain/models/editor_block_snapshot.dart';
import '../../../domain/services/editor_save_service.dart';
import '../../../domain/services/sync_v2_service.dart';
import '../../../domain/services/pending_asset_service.dart';
import '../../../domain/services/quick_capture.dart';
import '../../../domain/services/template_service.dart';
import '../../../data/models/property.dart';
import '../../../data/repositories/graph_repository.dart';
import '../../../data/repositories/node_cache_repository.dart';
import '../../../data/repositories/node_repository.dart';
import '../../../data/repositories/section_views_repository.dart';
import '../../../domain/services/query_service.dart';
import '../../auth/providers/auth_provider.dart';
import '../../peek/services/peek_launcher.dart';
import '../../peek/widgets/peek_icon_button.dart';
import '../../settings/providers/settings_provider.dart';
import '../../../shared/views/node_list_view.dart';
import '../selection_utils.dart';
import '../widgets/aliased_node_row.dart';
import '../widgets/activity_section.dart';
import '../widgets/aliases_sheet.dart';
import '../widgets/alias_target_guard.dart';
import '../widgets/block_tree_editor.dart';
import '../widgets/class_pills.dart';
import '../widgets/comments_section.dart';
import '../widgets/cover_image_widget.dart';
import '../../record/recording_button.dart';
import '../editor_text_actions.dart';
import '../widgets/editor_inline_toolbar.dart';
import '../widgets/export_bottom_sheet.dart';
import '../widgets/extended_by_section.dart';
import '../../../shared/widgets/fleet_card.dart';
import '../widgets/local_graph_section.dart';
import '../widgets/page_reference_sections.dart';
import '../../../domain/services/unlinked_references.dart';
import '../widgets/mention_picker.dart';
import '../widgets/node_edit_modal.dart';
import '../../../shared/widgets/node_picker.dart';
import '../../../shared/widgets/templated_node_title.dart';
import '../../../shared/widgets/template_flow.dart';
import '../../../shared/widgets/template_picker_sheet.dart';
import '../widgets/presence_indicator.dart';
import '../widgets/property_value_cell.dart';
import '../../shares/widgets/shares_bottom_sheet.dart';
import '../widgets/slash_command_palette.dart';
import '../widgets/table_column_count_sheet.dart';
import '../widgets/table_grid_editor.dart';
import '../widgets/table_of_contents_section.dart';
import '../widgets/tag_pills.dart';
import '../widgets/templates_section.dart';
import '../widgets/add_property_row.dart';
import '../widgets/class_extends_field.dart';
import '../widgets/class_bindings_section.dart';
import '../widgets/property_create_sheet.dart';
import '../widgets/property_convert_sheet.dart';
import '../widgets/property_history_sheet.dart';
import '../widgets/property_settings_sheet.dart';
import '../widgets/undo_history_sheet.dart';
import '../widgets/version_history_section.dart';

/// Native page editor with a web-app-like bullet tree and breadcrumbs.
///
/// Child blocks are rendered as a nested, collapsible bullet list (via
/// [BlockTreeEditor]). The title sits above the tree, and breadcrumbs sit
/// below the app bar. Inline styles, node/class/tag links, slash commands and
/// @ mentions are supported.
class NodeEditorScreen extends StatefulWidget {
  const NodeEditorScreen({super.key, required this.nodeUuid});

  final String nodeUuid;

  @override
  State<NodeEditorScreen> createState() => _NodeEditorScreenState();
}

class _NodeEditorScreenState extends State<NodeEditorScreen>
    with WidgetsBindingObserver, SingleTickerProviderStateMixin {
  final _titleController = TextEditingController();
  final _scrollController = ScrollController();
  final _propertiesScrollController = ScrollController();
  final _relationsScrollController = ScrollController();
  late final TabController _pageTabController;
  final Set<int> _visitedPageTabs = {0};
  int _builtPageTabIndex = 0;
  final _shortcutFocusNode = FocusNode();
  final _blockTreeKey = GlobalKey<BlockTreeEditorState>();
  final List<BlockNode> _roots = [];
  List<Node> _comments = [];
  List<Node> _childPages = [];

  List<BreadcrumbItem> _breadcrumbs = [];
  List<NodePropertyValue> _properties = [];
  Map<String, ClassProperty> _classProperties = {};
  List<Property> _availableProperties = [];
  List<Property> _assignableProperties = [];
  List<ClassBinding> _directClassBindings = const [];
  List<ClassBinding> _inheritedClassBindings = const [];
  List<Property> _bindableProperties = const [];
  List<ClassExtender> _extendedBy = const [];
  List<TemplateBinding> _templateBindings = const [];
  List<Node> _classes = [];
  Map<String, String> _classNames = {};
  Map<String, Color> _linkColors = {};
  Map<String, ResolvedClassStyle> _classStyles = {};
  Map<dynamic, String> _propertyValueNames = {};

  /// Display-positioned property values per block uuid — the source
  /// of the block-bullet value buttons.
  Map<String, List<BulletPropertyValue>> _bulletProperties = {};
  String? _pageColor;
  String? _pageIcon;
  Node? _loadedPage;
  bool _pageIsPrivate = false;
  bool _isDaily = false;
  bool _isMonthly = false;
  bool _isYearly = false;
  List<String> _pageClassUuids = const [];

  /// Tag chrome (web TagsRow parity): the page's tag uuid set, and the
  /// resolved tag nodes for the page AND its blocks (any page can act as a
  /// tag, so the same map feeds the header row and the per-block rows).
  List<String> _pageTagUuids = const [];
  Map<String, Node> _tagNodes = const {};
  final Set<String> _deletedBlockUuids = {};
  bool _loading = true;
  bool _saving = false;
  String? _error;
  BlockNode? _focusedBlock;
  int _referenceRefreshKey = 0;
  bool _isFavorite = false;
  bool _propertiesExpanded = false;

  /// Asset node uuid from the page's `coverAssetId` wire node field,
  /// rendered as a header thumbnail instead of a property row (web parity
  /// with NodeView).
  String? _coverAssetUuid;

  /// Node-alias chrome (SCHEMA.md "Node aliases"): every page whose
  /// alias-terminal is this one (the title-row affordance lists them) and,
  /// when this page IS an alias, its main-page target (the pseudo-property
  /// row shows/changes/clears it).
  List<Node> _aliasNodes = const [];
  String? _aliasedTargetId;
  Node? _aliasedTargetNode;

  /// Block multi-select mode: long-press a block's content to enter, tap rows
  /// to toggle, batch actions run from the bottom selection bar.
  bool _selectionMode = false;
  final Set<BlockNode> _selectedBlocks = {};
  BlockNode? _selectionAnchor;
  EditorBodyMode _bodyMode = EditorBodyMode.outline;
  final Set<BlockNode> _stretchedBlocks = {};

  String get _bodyModeKey => 'editor_body_mode.${widget.nodeUuid}';
  String get _stretchedKey => 'editor_stretched.${widget.nodeUuid}';

  /// Autosave: edits mark the page dirty and debounce a local-first save.
  Timer? _autosaveTimer;
  Timer? _savedIndicatorTimer;
  List<EditorBlockSnapshot> _savedRoots = const [];
  bool _dirty = false;
  int _editRevision = 0;
  final _saveVisual = ValueNotifier<_SaveVisual>(_SaveVisual.idle);
  bool _poppingAfterSave = false;
  bool _allowPop = false;
  bool _applyingUndo = false;
  PresenceController? _presence;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _pageTabController = TabController(length: 3, vsync: this)
      ..addListener(_onPageTabControllerChanged);
    final sync = context.read<AuthProvider>().syncService;
    _syncForExit = sync;
    if (sync != null) _presence = PresenceController(sync);
    _titleController.addListener(_markDirty);
    _loadPage();
  }

  void _onPageTabControllerChanged() {
    final index = _pageTabController.index;
    if (!mounted || index == _builtPageTabIndex) return;
    if (index != 0 && _focusedBlock != null) {
      _exitBlockEdit();
    }
    if (!mounted) return;
    setState(() {
      _builtPageTabIndex = index;
      _visitedPageTabs.add(index);
    });
  }

  void _selectPageTab(int index, {bool animate = true}) {
    if (index != 0 && _focusedBlock != null) {
      _exitBlockEdit();
    }
    if (!mounted) return;
    setState(() {
      _builtPageTabIndex = index;
      _visitedPageTabs.add(index);
      if (animate) {
        _pageTabController.animateTo(index);
      } else {
        _pageTabController.index = index;
      }
    });
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.paused ||
        state == AppLifecycleState.inactive ||
        state == AppLifecycleState.hidden) {
      _presence?.setCaret(null, null, null);
    } else if (state == AppLifecycleState.resumed) {
      _publishCaret();
    }
    if ((state == AppLifecycleState.paused ||
            state == AppLifecycleState.inactive) &&
        _dirty &&
        !_loading) {
      unawaited(_save());
    }
  }

  @override
  void didUpdateWidget(covariant NodeEditorScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.nodeUuid != widget.nodeUuid) {
      _flushDirtyOnExit(oldWidget.nodeUuid);
      _loadPage();
    }
  }

  void _flushDirtyOnExit([String? explicitUuid]) {
    if (!_dirty || _loading) return;
    final service = _syncForExit;
    if (service == null) return;
    final pageUuid = explicitUuid ?? widget.nodeUuid;
    _dirty = false;
    _autosaveTimer?.cancel();
    _assignUuidsToNewBlocks(_roots);
    final roots = _snapshotBlocks(pageUuid);
    final previousRoots = _savedRoots;
    final deleted = _deletedBlockUuids.toList();
    _deletedBlockUuids.clear();
    _savedRoots = const [];
    unawaited(
      EditorSaveService(syncService: service)
          .savePage(
            pageUuid: pageUuid,
            title: '',
            roots: roots,
            previousRoots: previousRoots,
            deletedUuids: deleted,
            updateTitle: false,
            flush: false,
          )
          .then((_) => service.flush())
          .catchError((Object _) => const <String>[]),
    );
  }

  SyncV2Service? _syncForExit;

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _flushDirtyOnExit();
    _autosaveTimer?.cancel();
    _savedIndicatorTimer?.cancel();
    _focusedBlock?.controller.removeListener(_publishCaret);
    _presence?.dispose();
    _saveVisual.dispose();
    _titleController.dispose();
    _scrollController.dispose();
    _propertiesScrollController.dispose();
    _relationsScrollController.dispose();
    _pageTabController.dispose();
    _shortcutFocusNode.dispose();
    for (final block in _allBlocks()) {
      block.controller.dispose();
    }
    super.dispose();
  }

  /// Marks the page dirty and schedules a debounced autosave.
  void _markDirty() {
    if (_loading) return;
    _dirty = true;
    _editRevision++;
    _saveVisual.value = _SaveVisual.unsaved;
    _savedIndicatorTimer?.cancel();
    _autosaveTimer?.cancel();
    _autosaveTimer = Timer(const Duration(milliseconds: 800), _autosave);
    _publishCaret(typing: true);
  }

  void _publishCaret({bool typing = false}) {
    final block = _focusedBlock;
    if (block == null || block.node.uuid.isEmpty || _selectionMode) {
      _presence?.setCaret(null, null, null);
      return;
    }
    final selection = block.controller.selection;
    final length = block.controller.text.length;
    _presence?.setCaret(
      block.node.uuid,
      selection.isValid ? selection.start.clamp(0, length) : null,
      selection.isValid ? selection.end.clamp(0, length) : null,
      typing: typing,
    );
  }

  void _onPresenceBlur(BlockNode block) {
    if (_focusedBlock == block) _presence?.setCaret(null, null, null);
  }

  void _autosave() {
    if (!_dirty || !mounted) return;
    if (_saving) {
      // A save is already in flight; retry shortly.
      _autosaveTimer = Timer(const Duration(seconds: 2), _autosave);
      return;
    }
    _save();
  }

  /// The query builder's write-back (slice 4): splice the committed AST
  /// into the block's FIRST `query` token — appending the payload token
  /// when the class-marked block carries none yet (the web's
  /// `updateQueryTokenAst` / `appendQueryToken` seam) — and land it through
  /// the SAME content-update op path the autosave rides (`update_content` →
  /// `object.update {contentAst}`, applied locally, flushed, store-bus
  /// notified). The in-memory block updates in step: the section re-runs on
  /// the new AST, and the controller's `[query]` placeholder keeps the
  /// token anchored through later text edits (the parse-preserving save
  /// funnels re-attach the payloads).
  Future<void> _commitQueryAst(BlockNode block, QueryAst ast) async {
    final auth = context.read<AuthProvider>();
    final service = auth.syncService;
    if (service == null) return;

    final tokens = contentTokensFromSource(block.node.name);
    final index = firstQueryTokenIndex(tokens);
    final next = index >= 0
        ? withQueryTokenAst(tokens, index, ast.toJson())
        : appendQueryToken(tokens, ast.toJson());
    await service.enqueue(
      type: 'update_content',
      nodeUuid: block.node.uuid,
      contentAst: next,
    );
    await service.flush();
    if (!mounted) return;
    setState(() {
      block.node = _copyNodeWithName(block.node, jsonEncode(next));
      block.controller.text = AstBuilder.toMarkdown(next);
    });
  }

  Future<void> _commitCustomQueryAst(
    BlockNode block,
    String viewId,
    QueryAst ast,
  ) async {
    final auth = context.read<AuthProvider>();
    if (auth.dio == null) return;
    await SectionViewsRepository(
      dio: auth.dio!,
      prefs: context.read<SharedPreferences>(),
    ).patch(
      nodeId: block.node.uuid,
      sectionKey: '',
      viewId: viewId,
      queryAst: ast.toJson(),
    );
  }

  Future<void> _loadPage() async {
    _presence?.setCaret(null, null, null);
    final auth = context.read<AuthProvider>();
    if (auth.dio == null) return;
    final dateFormat = context.read<SettingsProvider>().dateFormat;

    setState(() => _loading = true);
    try {
      final repo = NodeRepository(
        dio: auth.dio!,
        syncService: auth.syncService,
      );
      final prefs = context.read<SharedPreferences>();
      final pageContent = await repo.fetchPageContent(widget.nodeUuid);
      final page = pageContent.node;
      final bodyMode = EditorBodyMode.values.firstWhere(
        (mode) => mode.name == prefs.getString(_bodyModeKey),
        orElse: () => EditorBodyMode.outline,
      );
      final stretched = (prefs.getStringList(_stretchedKey) ?? const [])
          .toSet();

      for (final block in _allBlocks()) {
        block.controller.dispose();
      }
      _roots.clear();
      // Revision-11 render cascade for the children of the opened node:
      // class children never exist (classes are always roots — they render
      // from class_cache, not here); a parented child renders in the
      // main-children ("Child pages") zone when its present_as_main bit is
      // set, inline in the body otherwise (the bit is the one partition bit
      // for every parent type).
      _comments = page.children.where((node) => node.isComment).toList();
      final bodyChildren = editorBodyChildren(page.children);
      _childPages = bodyChildren
          .where((b) => !b.isClass && b.isEmbedded == false)
          .toList();
      _roots.addAll(
        _nodesToBlockTree(
          bodyChildren
              .where((b) => b.isClass || b.isEmbedded != false)
              .toList(),
        ),
      );

      final propertiesFuture = repo.fetchNodeProperties(widget.nodeUuid);
      final classesFuture = repo.fetchClasses();
      final breadcrumbsFuture = repo.fetchBreadcrumbs(widget.nodeUuid);
      final properties = await propertiesFuture;
      final classes = await classesFuture;
      final breadcrumbs = await breadcrumbsFuture;

      // Class-level property bindings (hidden/required/default) for this node's classes.
      final classProps = <String, ClassProperty>{};
      for (final classUuid in page.classesUuid) {
        try {
          for (final cp in await repo.fetchClassProperties(classUuid)) {
            classProps.putIfAbsent(cp.propertyUuid, () => cp);
          }
        } catch (_) {
          // Ignore classes that fail to resolve; properties still render.
        }
      }
      // Full property defs so required/default class props without a value still render.
      List<Property> available = const [];
      if (classProps.isNotEmpty) {
        try {
          available = await repo.fetchAvailableProperties(widget.nodeUuid);
        } catch (_) {}
      }

      final assignable = await repo.fetchAssignableProperties(widget.nodeUuid);
      var classBindings = (
        direct: const <ClassBinding>[],
        inherited: const <ClassBinding>[],
      );
      var bindableProperties = const <Property>[];
      var extendedBy = const <ClassExtender>[];
      var templateBindings = const <TemplateBinding>[];
      if (page.isClass) {
        classBindings = await repo.fetchClassBindingDefinitions(
          widget.nodeUuid,
        );
        bindableProperties = await repo.fetchBindableProperties(
          widget.nodeUuid,
        );
        extendedBy = await repo.fetchClassExtenders(widget.nodeUuid);
        templateBindings = await repo.fetchTemplateBindings(widget.nodeUuid);
      }
      final propertyValueNames = await _buildPropertyValueNameMap(
        repo,
        properties,
        dateFormat,
      );

      // Bullet buttons load behind the first paint; their per-block reads must
      // not hold the page's text hostage.
      const bulletProperties = <String, List<BulletPropertyValue>>{};

      // Node-alias chrome: best-effort the same way (non-critical).
      List<Node> aliasNodes = const [];
      Node? aliasedTarget;
      String? aliasedTargetId;
      try {
        aliasNodes = await repo.fetchAliasNodesOf(widget.nodeUuid);
        aliasedTargetId = page.aliasedNodeId;
        if (aliasedTargetId != null) {
          final targets = await repo.fetchNodesByUuids([aliasedTargetId]);
          aliasedTarget = targets.firstOrNull;
        }
      } catch (_) {}

      // Tag chrome: best-effort the same way (non-critical). Collect the
      // tag uuids carried by the page and every block, then resolve the tag
      // nodes in one read (the pills need display names, icons and colors).
      Map<String, Node> tagNodes = const {};
      try {
        final tagUuids = <String>{...page.tagsUuid};
        void collectTags(List<Node> nodes) {
          for (final n in nodes) {
            tagUuids.addAll(n.tagsUuid);
            collectTags(n.children);
          }
        }

        collectTags(page.children);
        if (tagUuids.isNotEmpty) {
          final fetched = await repo.fetchNodesByUuids(tagUuids.toList());
          tagNodes = {for (final t in fetched) t.uuid: t};
        }
      } catch (_) {}

      final classNames = {
        for (final c in classes)
          if (c.uuid.isNotEmpty) c.uuid: c.displayName.toLowerCase(),
      };

      // Data colors for link chips: the page's own blocks plus all classes.
      final linkColors = <String, Color>{};
      void collectColors(List<Node> nodes, [Set<String>? visited]) {
        visited ??= <String>{};
        for (final n in nodes) {
          // Cyclic children graphs in corrupt data must not recurse forever.
          if (!visited.add(n.uuid)) continue;
          final color = ColorPresets.tryResolve(n.color);
          if (color != null) linkColors[n.uuid] = color;
          collectColors(n.children, visited);
        }
      }

      collectColors(page.children);
      for (final c in classes) {
        final color = ColorPresets.tryResolve(c.color);
        if (color != null) linkColors[c.uuid] = color;
      }

      if (mounted) {
        setState(() {
          _titleController.text = resolveNodeDisplayName(page);
          _classProperties = classProps;
          _availableProperties = available;
          _assignableProperties = assignable;
          _directClassBindings = classBindings.direct;
          _inheritedClassBindings = classBindings.inherited;
          _bindableProperties = bindableProperties;
          _extendedBy = extendedBy;
          _templateBindings = templateBindings;
          _properties = _buildDisplayProperties(
            properties,
            classProps,
            available,
          );
          _classes = classes;
          _classNames = classNames;
          _linkColors = linkColors;
          _classStyles = resolveClassStyles(classes);
          _propertyValueNames = propertyValueNames;
          _bulletProperties = bulletProperties;
          _aliasNodes = aliasNodes;
          _aliasedTargetId = aliasedTargetId;
          _aliasedTargetNode = aliasedTarget;
          _pageColor = page.color;
          _pageIcon = page.icon;
          _loadedPage = page;
          _pageIsPrivate = page.isPrivate;
          _isDaily = page.isDaily;
          _isMonthly = page.isMonthly;
          _isYearly = page.isYearly;
          _pageClassUuids = page.classesUuid;
          _pageTagUuids = page.tagsUuid;
          _tagNodes = tagNodes;
          _coverAssetUuid = page.coverAssetId;
          _breadcrumbs = breadcrumbs;
          _deletedBlockUuids.clear();
          _error = null;
          _focusedBlock = null;
          // The block tree is rebuilt from scratch, so any selection would
          // reference stale BlockNode identities — escape selection mode.
          _selectionMode = false;
          _selectedBlocks.clear();
          _bodyMode = bodyMode;
          _stretchedBlocks
            ..clear()
            ..addAll(
              _allBlocks().where(
                (block) => stretched.contains(block.node.uuid),
              ),
            );
          _savedRoots = _snapshotBlocks();
          _dirty = false;
          _saveVisual.value = _SaveVisual.idle;
        });
      }
      if (mounted) {
        unawaited(_refreshBulletProperties());
        unawaited(_loadFavoriteStatus());
        _loadLinkedReferences();
      }
    } on DioException catch (e) {
      final status = e.response?.statusCode;
      final body = e.response?.data;
      if (mounted) {
        setState(
          () => _error = 'Server error ${status ?? ""}\n$body\n${e.message}',
        );
      }
    } catch (e) {
      if (mounted) setState(() => _error = e.toString());
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  void _loadLinkedReferences() {
    if (!mounted) return;
    setState(() => _referenceRefreshKey++);
  }

  Future<bool> _promoteUnlinkedReference(LinkedReference reference) async {
    final auth = context.read<AuthProvider>();
    final targetName = _loadedPage?.displayName.trim() ?? '';
    if (auth.dio == null || targetName.isEmpty) return false;
    final ast = jsonDecode(reference.sourceNode.name) as List<dynamic>;
    final next = promoteMentionInAst(ast, targetName, widget.nodeUuid);
    if (next == null) return false;
    final repo = NodeRepository(dio: auth.dio!, syncService: auth.syncService);
    await repo.updateNode(reference.sourceNode.uuid, name: jsonEncode(next));
    _loadLinkedReferences();
    return true;
  }

  Future<List<LinkedReference>> _loadUnlinkedReferences() async {
    final auth = context.read<AuthProvider>();
    final repo = NodeRepository(dio: auth.dio!, syncService: auth.syncService);
    final ignored = context.read<SharedPreferences>().getStringList(
      'unlinked_ignored.${widget.nodeUuid}',
    );
    final dismissed = ignored?.toSet() ?? const <String>{};
    final rows = await repo.fetchUnlinkedReferences(widget.nodeUuid);
    return rows
        .where((reference) => !dismissed.contains(reference.sourceNode.uuid))
        .toList();
  }

  Future<int> _countUnlinkedReferences() async {
    return (await _loadUnlinkedReferences()).length;
  }

  Future<bool> _ignoreUnlinkedReference(LinkedReference reference) async {
    final prefs = context.read<SharedPreferences>();
    final key = 'unlinked_ignored.${widget.nodeUuid}';
    final ignored = <String>{
      ...prefs.getStringList(key) ?? const <String>[],
      reference.sourceNode.uuid,
    };
    await prefs.setStringList(key, ignored.toList()..sort());
    _loadLinkedReferences();
    return true;
  }

  Future<void> _loadFavoriteStatus() async {
    final auth = context.read<AuthProvider>();
    if (auth.dio == null) return;

    try {
      final repo = NodeRepository(
        dio: auth.dio!,
        syncService: auth.syncService,
      );
      final uuids = await repo.fetchFavoriteUuids();
      if (mounted) {
        setState(() => _isFavorite = uuids.contains(widget.nodeUuid));
      }
    } catch (_) {
      if (mounted) setState(() => _isFavorite = false);
    }
  }

  Future<void> _toggleFavorite() async {
    final auth = context.read<AuthProvider>();
    if (auth.dio == null) return;

    final repo = NodeRepository(dio: auth.dio!, syncService: auth.syncService);
    try {
      if (_isFavorite) {
        await repo.removeFavorite(widget.nodeUuid);
      } else {
        await repo.addFavorite(widget.nodeUuid);
      }
      if (mounted) setState(() => _isFavorite = !_isFavorite);
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Failed to update favorite: $e')),
        );
      }
    }
  }

  Future<void> _showRenameTitleDialog() async {
    final isJournalDatePage = _isDaily || _isMonthly || _isYearly;
    if (isJournalDatePage) return;

    final result = await NodeEditModal.show(
      context,
      title: 'Rename page',
      initialName: _titleController.text,
      initialIcon: _pageIcon,
      initialColor: _pageColor,
      allowIconColor: false,
      confirmLabel: 'Rename',
    );
    if (result == null) return;
    final name = result.name;
    if (name.isEmpty || name == _titleController.text) return;
    await _renamePage(name);
  }

  Future<void> _renamePage(String name) async {
    if (!mounted) return;
    final auth = context.read<AuthProvider>();
    if (auth.dio == null) return;

    setState(() => _saving = true);
    try {
      final repo = NodeRepository(
        dio: auth.dio!,
        syncService: auth.syncService,
      );
      final titleAst = AstBuilder.serialize(AstBuilder.parseInline(name));
      await repo.updateNode(widget.nodeUuid, name: titleAst);
      if (mounted) {
        setState(() => _titleController.text = name);
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(const SnackBar(content: Text('Page renamed')));
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text('Could not rename page: $e')));
      }
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  Future<void> _showBodyModePicker() async {
    HapticFeedback.lightImpact();
    final selected = await showModalBottomSheet<EditorBodyMode>(
      context: context,
      showDragHandle: true,
      builder: (sheetContext) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            for (final mode in EditorBodyMode.values)
              ListTile(
                leading: Icon(switch (mode) {
                  EditorBodyMode.outline => MdiIcons.viewListOutline,
                  EditorBodyMode.prose => MdiIcons.textLong,
                  EditorBodyMode.condensed => MdiIcons.textShort,
                }),
                title: Text(switch (mode) {
                  EditorBodyMode.outline => 'Outline',
                  EditorBodyMode.prose => 'Prose',
                  EditorBodyMode.condensed => 'Condensed',
                }),
                subtitle: Text(switch (mode) {
                  EditorBodyMode.outline => 'Nested blocks and full metadata',
                  EditorBodyMode.prose => 'Flat paragraphs with live editing',
                  EditorBodyMode.condensed =>
                    'One-line excerpts; tap to stretch',
                }),
                trailing: _bodyMode == mode ? Icon(MdiIcons.check) : null,
                onTap: () => Navigator.of(sheetContext).pop(mode),
              ),
          ],
        ),
      ),
    );
    if (selected != null) await _setBodyMode(selected);
  }

  Future<void> _setBodyMode(EditorBodyMode mode) async {
    final prefs = context.read<SharedPreferences>();
    await prefs.setString(_bodyModeKey, mode.name);
    if (mounted) setState(() => _bodyMode = mode);
  }

  Future<void> _toggleStretch(BlockNode block) async {
    final prefs = context.read<SharedPreferences>();
    final changed = _stretchedBlocks.contains(block)
        ? _stretchedBlocks.remove(block)
        : _stretchedBlocks.add(block);
    if (!changed) return;
    await prefs.setStringList(
      _stretchedKey,
      _stretchedBlocks.map((block) => block.node.uuid).toList(),
    );
    if (mounted) setState(() {});
  }

  bool get _textInputHasFocus {
    final focus = FocusManager.instance.primaryFocus;
    return focus?.context?.findAncestorWidgetOfExactType<EditableText>() !=
        null;
  }

  Future<void> _runUndo(bool redo) async {
    final service = context.read<AuthProvider>().syncService;
    if (service == null || _applyingUndo) return;
    if (_dirty && !await _save()) return;
    setState(() => _applyingUndo = true);
    try {
      final applied = redo
          ? await service.undoJournal.redo()
          : await service.undoJournal.undo();
      if (applied && mounted) {
        HapticFeedback.lightImpact();
        await _reloadPage();
      }
    } catch (error) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Could not apply the history step: $error')),
        );
      }
    } finally {
      if (mounted) setState(() => _applyingUndo = false);
    }
  }

  void _undoFromKeyboard() {
    if (!_textInputHasFocus) unawaited(_runUndo(false));
  }

  void _redoFromKeyboard() {
    if (!_textInputHasFocus) unawaited(_runUndo(true));
  }

  void _showUndoHistory() {
    final service = context.read<AuthProvider>().syncService;
    if (service == null) return;
    UndoHistorySheet.show(
      context,
      sync: service,
      onOpenNode: (uuid) => unawaited(_pushEditor(uuid)),
    );
  }

  void _historyFromKeyboard() {
    if (!_textInputHasFocus) _showUndoHistory();
  }

  void _onUndoShortcut(KeyEvent event) {
    if (event is! KeyDownEvent) return;
    if (event.logicalKey == LogicalKeyboardKey.escape && _selectionMode) {
      _exitSelection();
      return;
    }
    final keys = HardwareKeyboard.instance.logicalKeysPressed;
    final command =
        keys.contains(LogicalKeyboardKey.controlLeft) ||
        keys.contains(LogicalKeyboardKey.controlRight) ||
        keys.contains(LogicalKeyboardKey.metaLeft) ||
        keys.contains(LogicalKeyboardKey.metaRight);
    if (!command) return;
    final shift =
        keys.contains(LogicalKeyboardKey.shiftLeft) ||
        keys.contains(LogicalKeyboardKey.shiftRight);
    if (event.logicalKey == LogicalKeyboardKey.keyZ) {
      shift ? _redoFromKeyboard() : _undoFromKeyboard();
    } else if (event.logicalKey == LogicalKeyboardKey.keyY) {
      _redoFromKeyboard();
    } else if (event.logicalKey == LogicalKeyboardKey.keyH && shift) {
      _historyFromKeyboard();
    } else if (event.logicalKey == LogicalKeyboardKey.keyP && shift) {
      unawaited(PeekLauncher.open(context));
    }
  }

  void _showPageOptionsMenu() {
    HapticFeedback.lightImpact();
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(28)),
      ),
      builder: (ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            ListTile(
              leading: Icon(MdiIcons.dockRight),
              title: const Text('Open peek'),
              onTap: () {
                Navigator.of(ctx).pop();
                unawaited(PeekLauncher.open(context));
              },
            ),
            ListTile(
              leading: Icon(MdiIcons.history),
              title: const Text('Undo history'),
              onTap: () {
                Navigator.of(ctx).pop();
                _showUndoHistory();
              },
            ),
            ListTile(
              leading: Icon(_isFavorite ? MdiIcons.star : MdiIcons.starOutline),
              title: Text(_isFavorite ? 'Remove favorite' : 'Add favorite'),
              onTap: () {
                Navigator.of(ctx).pop();
                _toggleFavorite();
              },
            ),
            ListTile(
              leading: Icon(MdiIcons.fileExportOutline),
              title: const Text('Export'),
              onTap: () {
                Navigator.of(ctx).pop();
                _openExportSheet();
              },
            ),
            if (!context.read<AuthProvider>().isLocalMode)
              ListTile(
                leading: Icon(MdiIcons.shareOutline),
                title: const Text('Share'),
                onTap: () {
                  Navigator.of(ctx).pop();
                  _openShareSheet();
                },
              ),
            ListTile(
              leading: Icon(MdiIcons.tagOutline),
              title: const Text('Add tag'),
              onTap: () {
                Navigator.of(ctx).pop();
                _addPageTag();
              },
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _openShareSheet() async {
    if (_dirty && !await _save()) return;
    if (!mounted) return;
    await SharesBottomSheet.show(context, nodeUuid: widget.nodeUuid);
  }

  Future<void> _openExportSheet() async {
    if (_dirty && !await _save()) return;
    if (!mounted) return;
    await ExportBottomSheet.show(
      context,
      nodeUuid: widget.nodeUuid,
      nodeName: _loadedPage?.displayName,
    );
  }

  List<BlockNode> _nodesToBlockTree(
    List<Node> nodes, {
    BlockNode? parent,
    Set<String>? visited,
  }) {
    visited ??= <String>{};
    final sorted = editorBodyChildren(nodes)
      ..sort((a, b) => a.sequence.compareTo(b.sequence));
    return sorted.map((node) {
      final ast = _tryParseAst(node.name);
      final markdown = AstBuilder.toMarkdown(ast);
      final block = BlockNode(
        node: node,
        controller: TextEditingController(text: markdown),
        parent: parent,
        collapsed: false,
      );
      // Guard against cyclic children in corrupt server data.
      if (visited!.add(node.uuid)) {
        block.children.addAll(
          _nodesToBlockTree(node.children, parent: block, visited: visited),
        );
      }
      return block;
    }).toList();
  }

  List<Map<String, dynamic>> _tryParseAst(String name) {
    try {
      final parsed = jsonDecode(name);
      if (parsed is List) {
        // Stored names can carry the CRDT text wrapper; unwrap so the editor
        // opens the real AST instead of a JSON-string title.
        return unwrapCrdtContentAst(parsed).cast<Map<String, dynamic>>();
      }
    } catch (_) {}
    return AstBuilder.parseInline(name);
  }

  Future<bool>? _saveInFlight;

  Future<bool> _save() {
    final inFlight = _saveInFlight;
    if (inFlight != null) return inFlight;
    late final Future<bool> future;
    future = _saveInternal().whenComplete(() {
      if (identical(_saveInFlight, future)) _saveInFlight = null;
    });
    _saveInFlight = future;
    return future;
  }

  Future<bool> _saveInternal() async {
    if (!mounted) return false;
    final auth = context.read<AuthProvider>();
    final service = auth.syncService;
    if (auth.dio == null || service == null) return false;

    setState(() => _saving = true);
    _saveVisual.value = _SaveVisual.saving;
    try {
      final revision = _editRevision;
      _assignUuidsToNewBlocks(_roots);
      final roots = _snapshotBlocks();
      final deleted = _deletedBlockUuids.toList();
      await EditorSaveService(syncService: service).savePage(
        pageUuid: widget.nodeUuid,
        title: '',
        roots: roots,
        previousRoots: _savedRoots,
        deletedUuids: deleted,
        updateTitle: false,
        flush: false,
      );

      _savedRoots = roots;
      _deletedBlockUuids.removeAll(deleted);
      final settled = revision == _editRevision;
      _dirty = !settled;
      if (mounted) {
        setState(() {
          _error = null;
          if (settled) _referenceRefreshKey++;
        });
        _saveVisual.value = settled ? _SaveVisual.saved : _SaveVisual.unsaved;
        _savedIndicatorTimer?.cancel();
        if (settled) {
          _savedIndicatorTimer = Timer(const Duration(seconds: 2), () {
            if (mounted && !_dirty) _saveVisual.value = _SaveVisual.idle;
          });
        } else {
          _autosaveTimer?.cancel();
          _autosaveTimer = Timer(const Duration(milliseconds: 800), _autosave);
        }
      }
      unawaited(service.flush().catchError((Object _) => const <String>[]));
      return settled;
    } catch (e) {
      if (mounted) {
        setState(() => _error = humanizeSyncError(e));
        _saveVisual.value = _SaveVisual.unsaved;
        _autosaveTimer?.cancel();
        _autosaveTimer = Timer(const Duration(seconds: 5), _autosave);
      }
      return false;
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  List<EditorBlockSnapshot> _snapshotBlocks([String? pageUuid]) {
    List<EditorBlockSnapshot> snapshot(
      List<BlockNode> nodes,
      String parentUuid,
    ) {
      return nodes.map((block) {
        final originalTokens = contentTokensFromSource(block.node.name);
        final contentAst =
            originalTokens.length == 1 &&
                const {
                  'asset_ref',
                  'embed_ref',
                  'query',
                  'whiteboard',
                  'code_block',
                  'hr',
                }.contains(originalTokens.first['type']) &&
                block.controller.text == AstBuilder.toMarkdown(originalTokens)
            ? originalTokens
            : AstBuilder.parseInlinePreservingQuery(
                block.controller.text,
                queryTokensOf(originalTokens),
              );
        block.node = _copyNodeWithName(
          block.node,
          AstBuilder.serialize(contentAst),
        );
        return EditorBlockSnapshot(
          uuid: block.node.uuid,
          text: block.controller.text,
          parentUuid: parentUuid,
          contentAst: contentAst,
          children: snapshot(block.children, block.node.uuid),
        );
      }).toList();
    }

    return snapshot(_roots, pageUuid ?? widget.nodeUuid);
  }

  void _assignUuidsToNewBlocks(List<BlockNode> nodes) {
    for (final block in nodes) {
      if (block.node.uuid.isEmpty) {
        block.node = _copyNodeWithId(block.node, 0, const Uuid().v7());
      }
      _assignUuidsToNewBlocks(block.children);
    }
  }

  Node _copyNodeWithId(Node node, int id, String uuid) {
    return Node(
      id: id,
      uuid: uuid,
      name: node.name,
      displayName: node.displayName,
      icon: node.icon,
      color: node.color,
      parentId: node.parentId,
      parentUuid: node.parentUuid,
      pageId: node.pageId,
      pageUuid: node.pageUuid,
      sequence: node.sequence,
      position: node.position,
      isPage: node.isPage,
      isTask: node.isTask,
      isDaily: node.isDaily,
      isMonthly: node.isMonthly,
      isYearly: node.isYearly,
      isTable: node.isTable,
      isAsset: node.isAsset,
      isComment: node.isComment,
      isDeleted: node.isDeleted,
      isArchived: node.isArchived,
      isPrivate: node.isPrivate,
      classes: node.classes,
      classesUuid: node.classesUuid,
      tags: node.tags,
      tagsUuid: node.tagsUuid,
      properties: node.properties,
      children: node.children,
      createDate: node.createDate,
      writeDate: node.writeDate,
      updatedDate: node.updatedDate,
      extendsUuid: node.extendsUuid,
      title: node.title,
      isClass: node.isClass,
      isEmbedded: node.isEmbedded,
      classOrder: node.classOrder,
      hlcPhysical: node.hlcPhysical,
      hlcLogical: node.hlcLogical,
      actorId: node.actorId,
      coverAssetId: node.coverAssetId,
      bannerAssetId: node.bannerAssetId,
      aliasedNodeId: node.aliasedNodeId,
      description: node.description,
      listStyle: node.listStyle,
    );
  }

  Node _copyNodeWithName(Node node, String name) {
    return Node(
      id: node.id,
      uuid: node.uuid,
      name: name,
      displayName: node.displayName,
      icon: node.icon,
      color: node.color,
      parentId: node.parentId,
      parentUuid: node.parentUuid,
      pageId: node.pageId,
      pageUuid: node.pageUuid,
      sequence: node.sequence,
      position: node.position,
      isPage: node.isPage,
      isTask: node.isTask,
      isDaily: node.isDaily,
      isMonthly: node.isMonthly,
      isYearly: node.isYearly,
      isTable: node.isTable,
      isAsset: node.isAsset,
      isComment: node.isComment,
      isDeleted: node.isDeleted,
      isArchived: node.isArchived,
      isPrivate: node.isPrivate,
      classes: node.classes,
      classesUuid: node.classesUuid,
      tags: node.tags,
      tagsUuid: node.tagsUuid,
      properties: node.properties,
      children: node.children,
      createDate: node.createDate,
      writeDate: node.writeDate,
      updatedDate: node.updatedDate,
      extendsUuid: node.extendsUuid,
      title: node.title,
      isClass: node.isClass,
      isEmbedded: node.isEmbedded,
      classOrder: node.classOrder,
      hlcPhysical: node.hlcPhysical,
      hlcLogical: node.hlcLogical,
      actorId: node.actorId,
      coverAssetId: node.coverAssetId,
      bannerAssetId: node.bannerAssetId,
      aliasedNodeId: node.aliasedNodeId,
      description: node.description,
      listStyle: node.listStyle,
    );
  }

  void _addBlock() {
    HapticFeedback.lightImpact();
    final newBlock = BlockNode(
      node: Node(id: 0, uuid: '', name: '', displayName: ''),
      controller: TextEditingController(),
      parent: null,
      isNew: true,
    );
    setState(() {
      _roots.add(newBlock);
      _focusedBlock = newBlock;
    });
    _markDirty();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _blockTreeKey.currentState?.requestFocusFor(newBlock);
    });
  }

  void _onSplitBlock(BlockNode block) {
    HapticFeedback.lightImpact();
    final controller = block.controller;
    final text = controller.text;
    final selection = controller.selection.isValid
        ? controller.selection
        : TextSelection.collapsed(offset: text.length);
    final start = selection.start.clamp(0, text.length);
    final end = selection.end.clamp(start, text.length);
    final head = text.substring(0, start);
    final tail = text.substring(end);
    final atStart = start == 0;
    final newBlock = BlockNode(
      node: Node(id: 0, uuid: '', name: '', displayName: ''),
      controller: TextEditingController(text: atStart ? '' : tail),
      parent: null,
      isNew: true,
    );

    setState(() {
      if (atStart) {
        newBlock.parent = block.parent;
        final siblings = block.parent?.children ?? _roots;
        final index = siblings.indexOf(block);
        siblings.insert(index < 0 ? siblings.length : index, newBlock);
      } else if (block.children.isNotEmpty) {
        newBlock.parent = block;
        block.children.insert(0, newBlock);
        block.collapsed = false;
        controller.text = head;
      } else {
        newBlock.parent = block.parent;
        final siblings = block.parent?.children ?? _roots;
        final index = siblings.indexOf(block);
        siblings.insert(index < 0 ? siblings.length : index + 1, newBlock);
        controller.text = head;
      }
      controller.selection = TextSelection.collapsed(offset: head.length);
      _focusedBlock = newBlock;
    });
    _markDirty();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _blockTreeKey.currentState?.requestFocusFor(newBlock);
    });
  }

  void _onJoinBlock(BlockNode block, BlockNode target, bool targetFirst) {
    HapticFeedback.lightImpact();
    final caret = joinBlockIntoTarget(block, target, targetFirst: targetFirst);
    setState(() {
      if (block.node.uuid.isNotEmpty) {
        _deletedBlockUuids.add(block.node.uuid);
      }
      _removeBlockFromTree(block);
      target.controller.selection = TextSelection.collapsed(offset: caret);
      _focusedBlock = target;
      block.controller.dispose();
    });
    _markDirty();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _blockTreeKey.currentState?.requestFocusFor(target);
    });
  }

  void _onPasteText(BlockNode block, String source) {
    final controller = block.controller;
    final current = controller.text;
    final selection = controller.selection.isValid
        ? controller.selection
        : TextSelection.collapsed(offset: current.length);
    final start = selection.start.clamp(0, current.length);
    final end = selection.end.clamp(start, current.length);
    final lines = blockPasteLines(source);
    final head = '${current.substring(0, start)}${lines.first}';
    setState(() {
      controller.value = TextEditingValue(
        text: '$head${current.substring(end)}',
        selection: TextSelection.collapsed(offset: head.length),
      );
      if (lines.length > 1) {
        final siblings = block.parent?.children ?? _roots;
        var insertAt = siblings.indexOf(block) + 1;
        if (insertAt <= 0) insertAt = siblings.length;
        BlockNode? last;
        for (final line in lines.skip(1)) {
          last = BlockNode(
            node: Node(id: 0, uuid: '', name: '', displayName: ''),
            controller: TextEditingController(text: line),
            parent: block.parent,
            isNew: true,
          );
          siblings.insert(insertAt, last);
          insertAt += 1;
        }
        _focusedBlock = last;
      } else {
        _focusedBlock = block;
      }
    });
    _markDirty();
    final focus = _focusedBlock;
    if (focus != null) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        _blockTreeKey.currentState?.requestFocusFor(focus);
      });
    }
  }

  void _onAddChild(BlockNode parent) {
    if (parent.node.uuid.isEmpty) return;
    HapticFeedback.lightImpact();
    final newBlock = BlockNode(
      node: Node(id: 0, uuid: '', name: '', displayName: ''),
      controller: TextEditingController(),
      parent: parent,
      isNew: true,
    );
    setState(() {
      parent.collapsed = false;
      parent.children.add(newBlock);
      _focusedBlock = newBlock;
    });
    _markDirty();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _blockTreeKey.currentState?.requestFocusFor(newBlock);
    });
  }

  void _onDelete(BlockNode block) {
    HapticFeedback.lightImpact();
    setState(() {
      if (block.node.uuid.isNotEmpty) {
        _deletedBlockUuids.add(block.node.uuid);
      }
      _removeBlockFromTree(block);
      if (_focusedBlock == block) {
        _focusedBlock = null;
      }
      block.controller.dispose();
    });
    _markDirty();
  }

  void _removeBlockFromTree(BlockNode block) {
    if (block.parent == null) {
      _roots.remove(block);
    } else {
      block.parent!.children.remove(block);
    }
  }

  void _onIndent(BlockNode block) {
    HapticFeedback.lightImpact();
    if (!_indentBlock(block)) return;
    setState(() {});
    _markDirty();
  }

  /// Moves [block] under its previous sibling. Returns false when the block
  /// has no previous sibling (nothing changed).
  bool _indentBlock(BlockNode block) {
    final siblings = block.parent?.children ?? _roots;
    final index = siblings.indexOf(block);
    if (index <= 0) return false;

    final newParent = siblings[index - 1];
    siblings.removeAt(index);
    block.parent = newParent;
    newParent.children.add(block);
    newParent.collapsed = false;
    return true;
  }

  void _onOutdent(BlockNode block) {
    HapticFeedback.lightImpact();
    if (!_outdentBlock(block)) return;
    setState(() {});
    _markDirty();
  }

  /// Moves [block] after its parent. Returns false for root-level blocks.
  bool _outdentBlock(BlockNode block) {
    final parent = block.parent;
    if (parent == null) return false;

    final grandparent = parent.parent;
    final siblings = grandparent?.children ?? _roots;
    final parentIndex = siblings.indexOf(parent);
    if (parentIndex < 0) return false;

    parent.children.remove(block);
    block.parent = grandparent;
    siblings.insert(parentIndex + 1, block);
    return true;
  }

  void _onMove(
    BlockDragSession session,
    BlockNode target,
    DropPosition position,
  ) {
    HapticFeedback.lightImpact();
    if (!moveBlockSession(_roots, session, target, position)) return;
    setState(() {});
    _markDirty();
  }

  void _onToggleCollapse(BlockNode block) {
    HapticFeedback.lightImpact();
    setState(() => block.collapsed = !block.collapsed);
  }

  void _onEnterSelection(BlockNode block) {
    HapticFeedback.selectionClick();
    FocusManager.instance.primaryFocus?.unfocus();
    _shortcutFocusNode.requestFocus();
    setState(() {
      _selectionMode = true;
      _focusedBlock = null;
      _selectedBlocks.add(block);
      _selectionAnchor = block;
    });
  }

  void _onToggleBlockSelected(BlockNode block) {
    HapticFeedback.selectionClick();
    if (!_selectionMode) {
      FocusManager.instance.primaryFocus?.unfocus();
      _shortcutFocusNode.requestFocus();
      setState(() {
        _selectionMode = true;
        _focusedBlock = null;
        _selectedBlocks.add(block);
        _selectionAnchor = block;
      });
      return;
    }
    setState(() {
      if (!_selectedBlocks.remove(block)) {
        _selectedBlocks.add(block);
        _selectionAnchor = block;
      } else {
        _selectionAnchor ??= block;
      }
      // Toggling off the last selected block exits selection mode.
      if (_selectedBlocks.isEmpty) {
        _selectionMode = false;
        _selectionAnchor = null;
      }
    });
  }

  void _onRangeSelectBlock(BlockNode target) {
    HapticFeedback.selectionClick();
    final visible = <BlockNode>[];
    final visited = <BlockNode>{};
    void visit(List<BlockNode> nodes) {
      for (final node in nodes) {
        if (!visited.add(node)) continue;
        visible.add(node);
        if (!node.collapsed && !node.node.isTable) visit(node.children);
      }
    }

    visit(_roots);

    var end = visible.indexOf(target);
    if (end < 0) return;
    final anchor = _selectionAnchor ?? target;
    var start = visible.indexOf(anchor);
    if (start < 0) start = end;
    final rangeStart = start < end ? start : end;
    final rangeEnd = start < end ? end : start;
    FocusManager.instance.primaryFocus?.unfocus();
    _shortcutFocusNode.requestFocus();
    setState(() {
      _selectionMode = true;
      _focusedBlock = null;
      _selectionAnchor = anchor;
      _selectedBlocks
        ..clear()
        ..addAll(visible.sublist(rangeStart, rangeEnd + 1));
    });
  }

  void _exitSelection() {
    setState(() {
      _selectionMode = false;
      _selectedBlocks.clear();
      _selectionAnchor = null;
    });
  }

  /// Batch delete: reuses the single-block delete pathway (deleted uuids are
  /// tracked and the tree is pruned) per effective selected block.
  void _deleteSelected() {
    final targets = effectiveSelection(_selectedBlocks);
    if (targets.isEmpty) {
      _exitSelection();
      return;
    }
    HapticFeedback.mediumImpact();
    setState(() {
      for (final block in targets) {
        if (block.node.uuid.isNotEmpty) {
          _deletedBlockUuids.add(block.node.uuid);
        }
        _removeBlockFromTree(block);
        block.controller.dispose();
      }
      if (_focusedBlock != null && targets.contains(_focusedBlock)) {
        _focusedBlock = null;
      }
      _selectionMode = false;
      _selectedBlocks.clear();
    });
    _markDirty();
  }

  /// Batch indent: blocks stay selected afterwards (identities unchanged).
  void _indentSelected() {
    final ordered = orderBlocksByTree(_roots, _selectedBlocks);
    var changed = false;
    for (final block in ordered) {
      if (_indentBlock(block)) changed = true;
    }
    if (!changed) return;
    HapticFeedback.lightImpact();
    setState(() {});
    _markDirty();
  }

  /// Batch outdent: blocks stay selected afterwards (identities unchanged).
  void _outdentSelected() {
    final ordered = orderBlocksByTree(_roots, _selectedBlocks);
    var changed = false;
    for (final block in ordered) {
      if (_outdentBlock(block)) changed = true;
    }
    if (!changed) return;
    HapticFeedback.lightImpact();
    setState(() {});
    _markDirty();
  }

  /// Batch duplicate: each effective selected block is deep-copied right after
  /// its original. Selection exits because the duplicates are new identities.
  void _duplicateSelected() {
    final ordered = orderBlocksByTree(_roots, _selectedBlocks);
    if (ordered.isEmpty) {
      _exitSelection();
      return;
    }
    HapticFeedback.lightImpact();
    setState(() {
      for (final block in ordered) {
        final copy = duplicateBlockTree(block, parent: block.parent);
        final siblings = block.parent?.children ?? _roots;
        final index = siblings.indexOf(block);
        siblings.insert(index >= 0 ? index + 1 : siblings.length, copy);
      }
      _selectionMode = false;
      _selectedBlocks.clear();
    });
    _markDirty();
  }

  void _onFocus(BlockNode? block) {
    if (!mounted) return;
    if (!identical(_focusedBlock, block)) {
      _focusedBlock?.controller.removeListener(_publishCaret);
      block?.controller.addListener(_publishCaret);
      setState(() => _focusedBlock = block);
    }
    _publishCaret();
  }

  void _exitBlockEdit() {
    FocusManager.instance.primaryFocus?.unfocus();
    _onFocus(null);
    if (_dirty) unawaited(_save());
  }

  void _jumpToBlock(BlockNode block) {
    var ancestor = block.parent;
    while (ancestor != null) {
      ancestor.collapsed = false;
      ancestor = ancestor.parent;
    }
    if (_pageTabController.index != 0) {
      _selectPageTab(0, animate: false);
    }
    setState(() {
      _selectionMode = false;
      _selectedBlocks.clear();
      _selectionAnchor = null;
    });
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _blockTreeKey.currentState?.scrollToBlock(block);
    });
  }

  void _onNodeLinkTap(String target) {
    if (HardwareKeyboard.instance.isShiftPressed && _looksLikeUuid(target)) {
      unawaited(PeekLauncher.peek(context, target));
      return;
    }
    final auth = context.read<AuthProvider>();
    if (auth.dio == null) return;
    final repo = NodeRepository(dio: auth.dio!, syncService: auth.syncService);
    if (_looksLikeUuid(target)) {
      repo
          .fetchNodeByUuid(target)
          .then((node) {
            if (mounted) unawaited(_pushEditor(node.uuid));
          })
          .catchError((_) {});
    } else {
      final id = int.tryParse(target);
      if (id != null && mounted) {
        unawaited(_pushEditor('$id'));
      }
    }
  }

  void _peekNode(String uuid) {
    if (!_looksLikeUuid(uuid)) return;
    unawaited(PeekLauncher.peek(context, uuid));
  }

  bool _looksLikeUuid(String value) {
    return RegExp(r'^[0-9a-fA-F-]{36}$').hasMatch(value);
  }

  void _onNodeLinkAction(
    BlockNode block,
    NodeLinkAction action,
    String linkId,
    String label, {
    String? newTarget,
    String? newLabel,
  }) {
    final target = linkId.split(':').first;
    switch (action) {
      case NodeLinkAction.open:
        _onNodeLinkTap(target);
        return;
      case NodeLinkAction.peek:
        _peekNode(target);
        return;
      case NodeLinkAction.edit:
        if (newTarget == null || newTarget.isEmpty) return;
        final ast = AstBuilder.parseInline(block.controller.text);
        final newLinkId = _replaceLinkTarget(linkId, newTarget);
        final newAst = _mutateAstLinks(
          ast,
          matcher: (node) => _matchesNodeLink(node, linkId, label),
          transformer: (node) {
            final refType = node['ref_type'] as String? ?? 'node';
            return AstBuilder.nodeLink(
              targetId: newLinkId,
              label: newLabel,
              refType: refType,
            );
          },
        );
        _updateBlockFromAst(block, newAst);
      case NodeLinkAction.delete:
        final ast = AstBuilder.parseInline(block.controller.text);
        final newAst = _mutateAstLinks(
          ast,
          matcher: (node) => _matchesNodeLink(node, linkId, label),
          transformer: (_) => null,
        );
        _updateBlockFromAst(block, newAst);
      case NodeLinkAction.unlink:
        final ast = AstBuilder.parseInline(block.controller.text);
        final text = label.isNotEmpty ? label : target;
        final newAst = _mutateAstLinks(
          ast,
          matcher: (node) => _matchesNodeLink(node, linkId, label),
          transformer: (_) => AstBuilder.text(text),
        );
        _updateBlockFromAst(block, newAst);
    }
    _markDirty();
  }

  String _replaceLinkTarget(String linkId, String newTarget) {
    final colon = linkId.indexOf(':');
    if (colon >= 0) {
      return '$newTarget${linkId.substring(colon)}';
    }
    return newTarget;
  }

  bool _matchesNodeLink(
    Map<String, dynamic> node,
    String linkId,
    String label,
  ) {
    if (node['type'] != 'node_link') return false;
    final nodeLinkId = node['link_id'] as String? ?? '';
    if (nodeLinkId == linkId) return true;
    // Fall back to matching by visible target + label for links that do not
    // carry a uuid suffix.
    final nodeLabel = node['label'] as String? ?? '';
    return nodeLinkId.split(':').first == linkId.split(':').first &&
        nodeLabel == label;
  }

  void _updateBlockFromAst(BlockNode block, List<Map<String, dynamic>> ast) {
    final markdown = AstBuilder.toMarkdown(ast);
    block.controller.text = markdown;
    block.node = _copyNodeWithName(block.node, AstBuilder.serialize(ast));
  }

  List<Map<String, dynamic>> _mutateAstLinks(
    List<Map<String, dynamic>> ast, {
    required bool Function(Map<String, dynamic> node) matcher,
    required Map<String, dynamic>? Function(Map<String, dynamic> node)
    transformer,
  }) {
    return ast
        .map(
          (block) => _mutateBlockLinks(
            block,
            matcher: matcher,
            transformer: transformer,
          ),
        )
        .toList();
  }

  Map<String, dynamic> _mutateBlockLinks(
    Map<String, dynamic> block, {
    required bool Function(Map<String, dynamic> node) matcher,
    required Map<String, dynamic>? Function(Map<String, dynamic> node)
    transformer,
  }) {
    final copy = Map<String, dynamic>.of(block);
    final children = block['children'];
    if (children is List) {
      copy['children'] = _mutateInlineLinks(
        children.cast<Map<String, dynamic>>(),
        matcher: matcher,
        transformer: transformer,
      );
    }
    return copy;
  }

  List<Map<String, dynamic>> _mutateInlineLinks(
    List<Map<String, dynamic>> nodes, {
    required bool Function(Map<String, dynamic> node) matcher,
    required Map<String, dynamic>? Function(Map<String, dynamic> node)
    transformer,
  }) {
    final result = <Map<String, dynamic>>[];
    for (final node in nodes) {
      if (matcher(node)) {
        final transformed = transformer(node);
        if (transformed != null) {
          result.add(transformed);
        }
        continue;
      }
      final copy = Map<String, dynamic>.of(node);
      final children = node['children'];
      if (children is List) {
        copy['children'] = _mutateInlineLinks(
          children.cast<Map<String, dynamic>>(),
          matcher: matcher,
          transformer: transformer,
        );
      }
      result.add(copy);
    }
    return result;
  }

  Future<void> _onToolbarAction(EditorAction action) async {
    switch (action) {
      case EditorAction.slash:
        await _onSlashTriggered();
        return;
      case EditorAction.mention:
        await _onMentionTriggered();
        return;
      default:
        break;
    }

    final block = _focusedBlock;
    if (block == null) return;

    await _applyEditorAction(block, action);
  }

  Future<void> _applyEditorAction(BlockNode block, EditorAction action) async {
    final controller = block.controller;

    void wrap(String marker) {
      controller.value = wrapEditorText(controller.value, marker);
    }

    switch (action) {
      case EditorAction.bold:
        wrap('**');
      case EditorAction.italic:
        wrap('*');
      case EditorAction.underline:
        wrap('__');
      case EditorAction.strikethrough:
        wrap('~~');
      case EditorAction.code:
        wrap('`');
      case EditorAction.highlight:
        wrap('==');
      case EditorAction.heading:
        _applyHeadingCycle(controller);
      case EditorAction.heading1:
        _applyHeading(controller, 1);
      case EditorAction.heading2:
        _applyHeading(controller, 2);
      case EditorAction.heading3:
        _applyHeading(controller, 3);
      case EditorAction.bullet:
        _applyBullet(controller);
      case EditorAction.date:
        _insertDate(controller);
      case EditorAction.link:
      case EditorAction.classLink:
      case EditorAction.tagLink:
        await _insertNodeLink(block, action);
        if (!mounted) return;
      case EditorAction.image:
        await _insertImage(block);
        if (!mounted) return;
      case EditorAction.audio:
        await _startRecordingFromToolbar();
        return;
      case EditorAction.task:
        await _convertToTask(block);
        if (!mounted) return;
      case EditorAction.table:
        await _insertTable(block);
        return;
      case EditorAction.template:
        await _instantiateTemplate(block);
        if (!mounted) return;
      case EditorAction.slash:
      case EditorAction.mention:
        return;
    }
    _markDirty();
  }

  void _applyHeading(TextEditingController controller, int level) {
    final text = controller.text;
    final selection = editorSelectionOrEnd(controller.value);
    final prefix = '${'#' * level} ';
    final cursor = selection.isValid ? selection.start : 0;
    var lineStart = text.lastIndexOf('\n', cursor == 0 ? 0 : cursor - 1);
    lineStart = lineStart == -1 ? 0 : lineStart + 1;
    final afterLineStart = text.substring(lineStart);
    final existing = RegExp(r'^#{1,6}\s*').firstMatch(afterLineStart);
    String newText;
    int newOffset;
    if (existing != null) {
      newText = text.replaceRange(lineStart, lineStart + existing.end, prefix);
      newOffset = cursor - existing.end + prefix.length;
    } else {
      newText = text.replaceRange(lineStart, lineStart, prefix);
      newOffset = cursor + prefix.length;
    }
    controller
      ..text = newText
      ..selection = TextSelection.collapsed(
        offset: newOffset.clamp(0, newText.length),
      );
  }

  void _applyHeadingCycle(TextEditingController controller) {
    final text = controller.text;
    final selection = editorSelectionOrEnd(controller.value);
    final cursor = selection.isValid ? selection.start : 0;
    final lineStart = text.lastIndexOf('\n', cursor == 0 ? 0 : cursor - 1);
    final start = lineStart == -1 ? 0 : lineStart + 1;
    final afterLineStart = text.substring(start);
    final existing = RegExp(r'^#{1,3}\s*').firstMatch(afterLineStart);
    final level = existing != null
        ? ((afterLineStart.split(' ').first.length) % 3) + 1
        : 1;
    _applyHeading(controller, level);
  }

  void _applyBullet(TextEditingController controller) {
    controller.value = toggleEditorLinePrefix(controller.value, '- ');
  }

  void _insertDate(TextEditingController controller) {
    final text = controller.text;
    final selection = editorSelectionOrEnd(controller.value);
    final cursor = selection.isValid ? selection.start : 0;
    final now = DateTime.now();
    final replacement =
        '${now.year.toString().padLeft(4, '0')}-${now.month.toString().padLeft(2, '0')}-${now.day.toString().padLeft(2, '0')}';
    final newText = text.replaceRange(cursor, cursor, replacement);
    controller
      ..text = newText
      ..selection = TextSelection.collapsed(
        offset: (cursor + replacement.length).clamp(0, newText.length),
      );
  }

  Future<void> _insertTable(BlockNode block) async {
    final columnCount = await TableColumnCountSheet.show(context);
    if (!mounted || columnCount == null) return;
    final auth = context.read<AuthProvider>();
    if (_dirty && !await _save()) return;
    if (block.node.uuid.isEmpty) return;
    if (auth.dio == null) return;
    final repo = NodeRepository(dio: auth.dio!, syncService: auth.syncService);
    try {
      final created = await repo.createTable(
        block.node.uuid,
        columnCount: columnCount,
      );
      if (!mounted) return;
      await _loadPage();
      if (!mounted) return;
      final firstCell = _allBlocks()
          .where((candidate) => candidate.node.uuid == created.firstCellId)
          .firstOrNull;
      if (firstCell == null) return;
      _onFocus(firstCell);
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted) return;
        _blockTreeKey.currentState?.requestFocusFor(firstCell);
        _blockTreeKey.currentState?.scrollToBlock(firstCell);
      });
    } catch (error) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Could not create table: $error')),
        );
      }
    }
  }

  Future<void> _onTableStructure(
    BlockNode table,
    TableStructureAction action,
  ) async {
    final auth = context.read<AuthProvider>();
    if (_dirty && !await _save()) return;
    if (auth.dio == null) return;
    final repo = NodeRepository(dio: auth.dio!, syncService: auth.syncService);
    try {
      switch (action) {
        case TableStructureAction.addRow:
          await repo.addTableRow(table.node.uuid);
        case TableStructureAction.addColumn:
          await repo.addTableColumn(table.node.uuid);
        case TableStructureAction.deleteRow:
          await repo.deleteLastTableRow(table.node.uuid);
        case TableStructureAction.deleteColumn:
          await repo.deleteLastTableColumn(table.node.uuid);
      }
      if (mounted) await _loadPage();
    } catch (error) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Could not update table: $error')),
        );
      }
    }
  }

  Future<void> _convertToTask(BlockNode block) async {
    final auth = context.read<AuthProvider>();
    if (auth.dio == null) return;

    final repo = NodeRepository(dio: auth.dio!, syncService: auth.syncService);
    final text = block.controller.text.trim();
    final parentUuid = block.parent?.node.uuid ?? widget.nodeUuid;
    final isEmpty = text.isEmpty || block.node.uuid.isEmpty;

    final created = await repo.createInboxBlock(
      name: isEmpty ? '' : text,
      isTask: true,
      parentUuid: parentUuid,
    );
    if (!mounted) return;

    // The Status schema's Pending default (seeds.ts `defaultValue` parity,
    //) derives at READ time once the task class binds it — the
    // assign arm authors NO status row (the web taskCycle parity): an
    // unchanged status disappears with the class instead of surviving as an
    // orphaned authored row. The local copy below still carries 'Pending'
    // optimistically — it mirrors the derived read for the immediate render.
    const pendingStatus = 'Pending';
    final taskNode = _copyNodeAsTask(created, status: pendingStatus);

    if (isEmpty) {
      if (block.node.uuid.isNotEmpty) {
        _deletedBlockUuids.add(block.node.uuid);
      }
      block.node = taskNode;
      block.controller.text = _nodeNameToMarkdown(taskNode);
    } else {
      final newBlock = BlockNode(
        node: taskNode,
        controller: TextEditingController(text: _nodeNameToMarkdown(taskNode)),
        parent: block.parent,
      );
      final siblings = block.parent?.children ?? _roots;
      final index = siblings.indexOf(block);
      if (index >= 0) {
        siblings.insert(index + 1, newBlock);
      } else {
        siblings.add(newBlock);
      }
      _focusedBlock = newBlock;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) _blockTreeKey.currentState?.requestFocusFor(newBlock);
      });
    }

    setState(() {});
  }

  Future<void> _onToggleTaskStatus(BlockNode block) async {
    if (block.node.uuid.isEmpty) return;
    final auth = context.read<AuthProvider>();
    if (auth.dio == null) return;

    final repo = NodeRepository(dio: auth.dio!, syncService: auth.syncService);
    final current =
        block.node.properties[SystemPropertyUuids.taskStatus] as String?;
    final isDone = current != null && TaskStatuses.closed.contains(current);
    final newStatus = isDone ? 'Pending' : 'Done';

    try {
      await repo.setNodeProperty(
        block.node.uuid,
        SystemPropertyUuids.taskStatus,
        newStatus,
      );
      if (!mounted) return;
      setState(() {
        block.node = _copyNodeWithProperty(
          block.node,
          SystemPropertyUuids.taskStatus,
          newStatus,
        );
      });
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text('Failed to update task: $e')));
      }
    }
  }

  Future<void> _onListStyle(BlockNode block, String? listStyle) async {
    if (block.node.uuid.isEmpty) return;
    final service = context.read<AuthProvider>().syncService;
    if (service == null) return;
    try {
      await service.emitLocal(
        opType: 'object.update',
        payload: OperationPayloads.objectUpdate(
          objectId: block.node.uuid,
          listStyle: listStyle,
        ),
        affectedNodeIds: [block.node.uuid],
      );
      if (!mounted) return;
      setState(() {
        block.node = _copyNodeWithListStyle(block.node, listStyle);
      });
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('Could not update list style: $e')),
      );
    }
  }

  Node _copyNodeWithListStyle(Node node, String? listStyle) {
    return Node(
      id: node.id,
      uuid: node.uuid,
      name: node.name,
      displayName: node.displayName,
      icon: node.icon,
      color: node.color,
      parentId: node.parentId,
      parentUuid: node.parentUuid,
      pageId: node.pageId,
      pageUuid: node.pageUuid,
      sequence: node.sequence,
      position: node.position,
      isPage: node.isPage,
      isTask: node.isTask,
      isDaily: node.isDaily,
      isMonthly: node.isMonthly,
      isYearly: node.isYearly,
      isTable: node.isTable,
      isAsset: node.isAsset,
      isComment: node.isComment,
      isPrivate: node.isPrivate,
      classes: node.classes,
      classesUuid: node.classesUuid,
      tags: node.tags,
      tagsUuid: node.tagsUuid,
      properties: node.properties,
      children: node.children,
      createDate: node.createDate,
      writeDate: node.writeDate,
      isClass: node.isClass,
      isEmbedded: node.isEmbedded,
      listStyle: listStyle,
    );
  }

  String _nodeNameToMarkdown(Node node) {
    final ast = _tryParseAst(node.name);
    return AstBuilder.toMarkdown(ast);
  }

  Node _copyNodeAsTask(Node node, {String? status}) {
    final props = Map<String, dynamic>.from(node.properties);
    if (status != null) props[SystemPropertyUuids.taskStatus] = status;
    return Node(
      id: node.id,
      uuid: node.uuid,
      name: node.name,
      displayName: node.displayName,
      icon: node.icon,
      color: node.color,
      parentId: node.parentId,
      parentUuid: node.parentUuid,
      pageId: node.pageId,
      pageUuid: node.pageUuid,
      sequence: node.sequence,
      position: node.position,
      isPage: node.isPage,
      isTask: true,
      isDaily: node.isDaily,
      isMonthly: node.isMonthly,
      isYearly: node.isYearly,
      isTable: node.isTable,
      isAsset: node.isAsset,
      isComment: node.isComment,
      isPrivate: node.isPrivate,
      classes: node.classes,
      classesUuid: node.classesUuid,
      tags: node.tags,
      tagsUuid: node.tagsUuid,
      properties: props,
      children: node.children,
      createDate: node.createDate,
      writeDate: node.writeDate,
      isClass: node.isClass,
      isEmbedded: node.isEmbedded,
      listStyle: node.listStyle,
    );
  }

  Node _copyNodeWithProperty(Node node, String key, dynamic value) {
    final props = Map<String, dynamic>.from(node.properties)..[key] = value;
    return Node(
      id: node.id,
      uuid: node.uuid,
      name: node.name,
      displayName: node.displayName,
      icon: node.icon,
      color: node.color,
      parentId: node.parentId,
      parentUuid: node.parentUuid,
      pageId: node.pageId,
      pageUuid: node.pageUuid,
      sequence: node.sequence,
      position: node.position,
      isPage: node.isPage,
      isTask: node.isTask,
      isDaily: node.isDaily,
      isMonthly: node.isMonthly,
      isYearly: node.isYearly,
      isTable: node.isTable,
      isAsset: node.isAsset,
      isComment: node.isComment,
      isPrivate: node.isPrivate,
      classes: node.classes,
      classesUuid: node.classesUuid,
      tags: node.tags,
      tagsUuid: node.tagsUuid,
      properties: props,
      children: node.children,
      createDate: node.createDate,
      writeDate: node.writeDate,
      isClass: node.isClass,
      isEmbedded: node.isEmbedded,
      listStyle: node.listStyle,
    );
  }

  Future<void> _insertImage(BlockNode block) async {
    final auth = context.read<AuthProvider>();
    final service = auth.syncService;
    if (auth.dio == null || service == null) return;
    final image = await ImagePicker().pickImage(source: ImageSource.gallery);
    if (image == null || !mounted) return;
    if ((_dirty || block.node.uuid.isEmpty) && !await _save()) return;
    if (!mounted) return;

    final assetNodeUuid = const Uuid().v7();
    try {
      await service.enqueue(
        type: 'create',
        nodeUuid: assetNodeUuid,
        parentUuid: block.parent?.node.uuid ?? widget.nodeUuid,
        afterUuid: block.node.uuid,
        contentAst: const [],
      );
      final outcome = await QuickCaptureService(
        dio: auth.dio!,
        syncService: service,
      ).uploadAsset(File(image.path), existingNodeUuid: assetNodeUuid);
      if (!mounted) return;
      await _loadPage();
      if (!mounted) return;
      if (outcome.outcome == AssetUploadOutcome.queued) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: Text('Image inserted — uploads when back online'),
          ),
        );
      }
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text('Could not insert image: ${humanizeSyncError(e)}'),
        ),
      );
    }
  }

  Future<void> _startRecordingFromToolbar() =>
      startNodeRecording(context, widget.nodeUuid);

  Future<void> _instantiateTemplate(BlockNode block) async {
    final auth = context.read<AuthProvider>();
    if (auth.dio == null) return;
    final repo = NodeRepository(dio: auth.dio!, syncService: auth.syncService);
    final template = await TemplatePickerSheet.show(
      context,
      onSearch: repo.fetchTemplates,
      title: 'Insert template',
    );
    if (template == null || !mounted) return;
    final variables = await collectTemplateVariables(context, repo, template);
    if (variables == null) return;
    final objectId = await repo.instantiateTemplate(
      template.uuid,
      variables: variables,
    );
    final created = await repo.fetchNode(objectId);
    if (!mounted) return;
    final controller = block.controller;
    final selection = editorSelectionOrEnd(controller.value);
    final replacement = '[[$objectId|${created.displayName}]]';
    final newText = controller.text.replaceRange(
      selection.start,
      selection.end,
      replacement,
    );
    controller
      ..text = newText
      ..selection = TextSelection.collapsed(
        offset: selection.start + replacement.length,
      );
  }

  Future<void> _insertNodeLink(BlockNode block, EditorAction action) async {
    final mode = action == EditorAction.classLink
        ? NodePickerMode.classNode
        : action == EditorAction.tagLink
        ? NodePickerMode.tag
        : NodePickerMode.any;
    if (!mounted) return;
    final node = await NodePicker.show(context, mode: mode);
    if (!mounted) return;
    if (node == null) return;

    final controller = block.controller;
    final text = controller.text;
    final selection = editorSelectionOrEnd(controller.value);
    final open = action == EditorAction.classLink ? '{{' : '[[';
    final close = action == EditorAction.classLink ? '}}' : ']]';
    final replacement = '$open${node.uuid}|${node.displayName}$close';
    final newText = text.replaceRange(
      selection.start,
      selection.end,
      replacement,
    );
    final newOffset = selection.start + replacement.length;
    controller
      ..text = newText
      ..selection = TextSelection.collapsed(offset: newOffset);
  }

  Future<void> _onSlashTriggered([BlockNode? triggeredBlock]) async {
    final block = triggeredBlock ?? _focusedBlock;
    if (block == null) return;

    setState(() => _focusedBlock = block);
    final action = await SlashCommandPalette.show(context);
    if (!mounted || action == null) return;

    final controller = block.controller;
    final text = controller.text;
    final selection = editorSelectionOrEnd(controller.value);
    final cursor = selection.isValid ? selection.start : 0;
    if (cursor > 0 && text.substring(cursor - 1, cursor) == '/') {
      final newText = text.replaceRange(cursor - 1, cursor, '');
      controller
        ..text = newText
        ..selection = TextSelection.collapsed(
          offset: (cursor - 1).clamp(0, newText.length),
        );
    }

    await _applyEditorAction(block, action);
  }

  Future<void> _onMentionTriggered([BlockNode? triggeredBlock]) async {
    final block = triggeredBlock ?? _focusedBlock;
    if (block == null) return;

    setState(() => _focusedBlock = block);
    final result = await MentionPicker.show(context);
    if (!mounted || result == null) return;

    final controller = block.controller;
    final text = controller.text;
    final selection = editorSelectionOrEnd(controller.value);
    final cursor = selection.isValid ? selection.start : 0;

    final replacement = result.isUser
        ? '@${result.displayName}'
        : '[[${result.target}|${result.displayName}]]';

    final String newText;
    final int newOffset;
    if (cursor > 0 && text.substring(cursor - 1, cursor) == '@') {
      newText = text.replaceRange(cursor - 1, cursor, replacement);
      newOffset = cursor - 1 + replacement.length;
    } else {
      newText = text.replaceRange(selection.start, selection.end, replacement);
      newOffset = selection.start + replacement.length;
    }
    controller
      ..text = newText
      ..selection = TextSelection.collapsed(
        offset: newOffset.clamp(0, newText.length),
      );
    _markDirty();
  }

  List<BlockNode> _allBlocks() {
    final result = <BlockNode>[];
    void visit(List<BlockNode> nodes) {
      for (final node in nodes) {
        result.add(node);
        visit(node.children);
      }
    }

    visit(_roots);
    return result;
  }

  /// The chosen option ids of one effective row (single id, or the legacy
  /// array shape — the effective projection splits multi elements into rows,
  /// but archived rows may still carry an array). Mirrors the web
  /// PropertyIconButton's valuesOf.
  List<String> _bulletIdsOf(dynamic value) {
    if (value is List) return value.whereType<String>().toList();
    if (value is String && value.isNotEmpty) return [value];
    return const [];
  }

  /// Resolves the block-bullet value buttons for every visible
  /// block — the effective rows whose SCHEMA positions a
  /// select/multi_select/boolean value at 'bullet'/'inline' (the display
  /// contract is PROPERTY-level; the effective read sources it from the
  /// schema row), with the schema options (the icon + color)
  /// attached.
  Future<Map<String, List<BulletPropertyValue>>> _loadBulletProperties(
    NodeRepository repo,
  ) async {
    final schemaRows = <String, PropertySchemaRow?>{};
    Future<PropertySchemaRow?> schemaOf(String schemaId) async {
      if (!schemaRows.containsKey(schemaId)) {
        schemaRows[schemaId] = await repo.fetchPropertySchemaRow(schemaId);
      }
      return schemaRows[schemaId];
    }

    final map = <String, List<BulletPropertyValue>>{};
    for (final block in _allBlocks()) {
      final uuid = block.node.uuid;
      if (uuid.isEmpty) continue;
      final rows = await repo.fetchEffectiveProperties(uuid);
      final groups = <String, _BulletPropertyAccumulator>{};
      for (final row in rows) {
        final display = row.display;
        if (display != 'bullet' && display != 'inline') continue;
        final type = row.schema?.type;
        if (type != 'select' && type != 'multi_select' && type != 'boolean') {
          continue;
        }
        // Promote for the putIfAbsent closure (equality guards don't promote).
        final position = display!;
        final schemaType = type!;
        final schemaId = row.propertySchemaId;
        final group = groups.putIfAbsent(
          schemaId,
          () => _BulletPropertyAccumulator(
            schemaId: schemaId,
            label: row.schema?.name ?? schemaId,
            display: position,
            type: schemaType,
          ),
        );
        final ids = schemaType == 'boolean'
            ? row.value == true
                  ? const ['true']
                  : row.value == false
                  ? const ['false']
                  : const <String>[]
            : _bulletIdsOf(row.value);
        for (final id in ids) {
          if (!group.selectedIds.contains(id)) group.selectedIds.add(id);
        }
        if (ids.isNotEmpty) {
          group.elements.add(BulletPropertyElement(idx: row.idx, ids: ids));
        }
      }
      if (groups.isEmpty) continue;
      final values = <BulletPropertyValue>[];
      for (final group in groups.values) {
        final schema = await schemaOf(group.schemaId);
        values.add(
          BulletPropertyValue(
            propertySchemaId: group.schemaId,
            label: group.label,
            display: group.display,
            type: group.type,
            options: [
              for (final raw
                  in schema?.options ?? const <Map<String, dynamic>>[])
                if (raw['id'] != null && raw['label'] is String)
                  BulletPropertyOption(
                    id: raw['id'] as String,
                    label: raw['label'] as String,
                    icon: raw['icon'] as String?,
                    color: raw['color'] as String?,
                  ),
            ],
            selectedIds: group.selectedIds,
            elements: group.elements,
          ),
        );
      }
      map[uuid] = values;
    }
    return map;
  }

  /// Write path for the block-bullet value buttons: performs the
  /// resolved write through the sync service, then refreshes the buttons.
  Future<void> _onBulletPropertyWrite(
    BlockNode node,
    BulletPropertyWrite write,
  ) async {
    final auth = context.read<AuthProvider>();
    final sync = auth.syncService;
    if (sync == null) return;
    try {
      if (write.unset) {
        await sync.unsetPropertyValue(
          objectId: node.node.uuid,
          propertySchemaId: write.propertySchemaId,
          idx: write.idx,
        );
      } else {
        await sync.setPropertyValue(
          objectId: node.node.uuid,
          propertySchemaId: write.propertySchemaId,
          value: write.value,
          idx: write.idx,
        );
      }
      if (!mounted) return;
      await _refreshBulletProperties();
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Could not update property: $e')),
        );
      }
    }
  }

  Future<void> _refreshBulletProperties() async {
    final auth = context.read<AuthProvider>();
    final sync = auth.syncService;
    if (sync == null || !mounted) return;
    try {
      final repo = NodeRepository(dio: auth.dio ?? Dio(), syncService: sync);
      final refreshed = await _loadBulletProperties(repo);
      if (!mounted) return;
      setState(() => _bulletProperties = refreshed);
    } catch (_) {
      // Best-effort refresh; the next page load converges.
    }
  }

  Future<void> _pushEditor(String uuid) async {
    if (_dirty && !await _save()) return;
    if (mounted) await context.push('${Routes.editor}/$uuid');
  }

  Future<void> _reloadPage() async {
    if (_dirty && !await _save()) return;
    if (mounted) await _loadPage();
  }

  Future<void> _refreshComments() async {
    final auth = context.read<AuthProvider>();
    if (auth.dio == null) return;
    final content = await NodeRepository(
      dio: auth.dio!,
      syncService: auth.syncService,
    ).fetchPageContent(widget.nodeUuid);
    if (!mounted) return;
    setState(() {
      _comments = content.node.children
          .where((node) => node.isComment)
          .toList();
    });
  }

  Future<void> _popAfterSave() async {
    if (_poppingAfterSave) return;
    _poppingAfterSave = true;
    final saved = !_dirty || await _save();
    if (saved && mounted) {
      _allowPop = true;
      setState(() {});
      await WidgetsBinding.instance.endOfFrame;
      if (mounted) Navigator.of(context).pop();
    } else {
      _poppingAfterSave = false;
    }
  }

  void _openBreadcrumbNode(BreadcrumbItem item) {
    unawaited(_pushEditor(item.uuid));
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final settings = context.watch<SettingsProvider>();

    final sync = context.read<AuthProvider>().syncService;
    final editor = ValueListenableBuilder<_SaveVisual>(
      valueListenable: _saveVisual,
      builder: (context, _, child) => PopScope<void>(
        canPop: _allowPop,
        onPopInvokedWithResult: (didPop, _) {
          if (didPop) return;
          if (_focusedBlock != null) {
            _exitBlockEdit();
            return;
          }
          if (_selectionMode) {
            _exitSelection();
            return;
          }
          unawaited(_popAfterSave());
        },
        child: child!,
      ),
      child: Scaffold(
        appBar: AppBar(
          foregroundColor: colors.onSurface,
          leading: BackButton(color: colors.onSurface),
          actions: [
            if (_presence != null) PresenceIndicator(controller: _presence!),
            ValueListenableBuilder<_SaveVisual>(
              valueListenable: _saveVisual,
              builder: (context, status, _) {
                if (status == _SaveVisual.idle) {
                  return const SizedBox.shrink();
                }
                final label = switch (status) {
                  _SaveVisual.unsaved => 'Unsaved',
                  _SaveVisual.saving => 'Saving…',
                  _SaveVisual.saved => 'Saved',
                  _SaveVisual.idle => '',
                };
                return Semantics(
                  liveRegion: true,
                  child: Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 4),
                    child: Center(
                      child: Text(
                        label,
                        style: Theme.of(context).textTheme.labelMedium
                            ?.copyWith(color: colors.onSurfaceVariant),
                      ),
                    ),
                  ),
                );
              },
            ),
            if (sync != null)
              AnimatedBuilder(
                animation: sync.undoJournal,
                builder: (context, _) => Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    IconButton(
                      onPressed: sync.undoJournal.canUndo && !_applyingUndo
                          ? () => _runUndo(false)
                          : null,
                      tooltip: sync.undoJournal.undoLabel ?? 'Undo',
                      icon: Icon(MdiIcons.undoVariant),
                    ),
                    IconButton(
                      onPressed: sync.undoJournal.canRedo && !_applyingUndo
                          ? () => _runUndo(true)
                          : null,
                      tooltip: sync.undoJournal.redoLabel ?? 'Redo',
                      icon: Icon(MdiIcons.redoVariant),
                    ),
                  ],
                ),
              ),
            if (!_loading && _loadedPage?.isClass == true)
              IconButton(
                onPressed: () => _editClass(widget.nodeUuid),
                tooltip: 'Edit class',
                icon: Icon(MdiIcons.pencilOutline),
              ),
            IconButton(
              icon: Icon(switch (_bodyMode) {
                EditorBodyMode.outline => MdiIcons.viewListOutline,
                EditorBodyMode.prose => MdiIcons.textLong,
                EditorBodyMode.condensed => MdiIcons.textShort,
              }),
              color: colors.onSurface,
              tooltip: 'View: ${_bodyMode.name}',
              onPressed: _showBodyModePicker,
            ),
            if (!_loading && _loadedPage != null)
              RecordingButton(
                key: const ValueKey('record'),
                nodeUuid: widget.nodeUuid,
              ),
            if (MediaQuery.sizeOf(context).width >= 480) const PeekIconButton(),
            IconButton(
              icon: Icon(MdiIcons.dotsVertical),
              color: colors.onSurface,
              tooltip: 'More options',
              onPressed: _showPageOptionsMenu,
            ),
            const SizedBox(width: 8),
          ],
        ),
        body: AnimatedSwitcher(
          duration: MediaQuery.of(context).disableAnimations
              ? Duration.zero
              : const Duration(milliseconds: 200),
          child: _loading
              ? const _EditorSkeleton()
              : _buildLoadedBody(colors, settings),
        ),
      ),
    );
    return KeyboardListener(
      key: const ValueKey('undo-shortcuts'),
      focusNode: _shortcutFocusNode,
      autofocus: true,
      onKeyEvent: _onUndoShortcut,
      child: editor,
    );
  }

  /// Breadcrumbs render only when they carry hierarchy. The chain is
  /// self-inclusive (node itself + ancestors). Pages: show when there is at
  /// least one ancestor page — the lone self crumb duplicates the title
  /// header. Blocks: show only when the block has a BLOCK ancestor (nested
  /// blocks); a top-level block's chain is just [page, itself] and must not
  /// render (owner call: no breadcrumbs for top-level blocks).
  bool get _showBreadcrumbs {
    if (_breadcrumbs.isEmpty) return false;
    final nonPages = _breadcrumbs.where((b) => !b.isPage).length;
    final allPages = _breadcrumbs.every((b) => b.isPage);
    return (allPages && _breadcrumbs.length > 1) || nonPages >= 2;
  }

  /// The loaded page body: page identity chrome and tab strip stay fixed on
  /// top; Blocks, Properties and Relations render in an IndexedStack so
  /// visited tabs keep their drafts, focus nodes and scroll positions.
  Widget _buildLoadedBody(ColorScheme colors, SettingsProvider settings) {
    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 0),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (_error != null)
                Padding(
                  padding: const EdgeInsets.only(bottom: 8),
                  child: FleetCard(
                    child: Padding(
                      padding: const EdgeInsets.all(16),
                      child: Text(
                        _error!,
                        style: TextStyle(color: colors.error),
                      ),
                    ),
                  ),
                ),
              if (_showBreadcrumbs)
                Align(
                  alignment: Alignment.centerLeft,
                  child: _buildBreadcrumbRow(),
                ),
              _buildHeaderWithCover(),
              _buildClassPills(colors),
              _buildTagPillsRow(colors),
            ],
          ),
        ),
        TabBar(
          controller: _pageTabController,
          onTap: (index) => _selectPageTab(index),
          labelPadding: const EdgeInsets.symmetric(horizontal: 8),
          tabs: const [
            Tab(text: 'Blocks'),
            Tab(text: 'Properties'),
            Tab(text: 'Relations'),
          ],
        ),
        Expanded(
          child: IndexedStack(
            index: _pageTabController.index,
            children: [
              _buildBlocksTab(colors),
              _visitedPageTabs.contains(1)
                  ? _buildPropertiesTab(colors)
                  : const SizedBox.shrink(),
              _visitedPageTabs.contains(2)
                  ? _buildRelationsTab(colors, settings)
                  : const SizedBox.shrink(),
            ],
          ),
        ),
        if (_selectionMode)
          _buildSelectionActionBar(colors)
        else if (_focusedBlock != null)
          EditorInlineToolbar(onAction: _onToolbarAction),
      ],
    );
  }

  Widget _buildBlocksTab(ColorScheme colors) {
    return RefreshIndicator(
      onRefresh: _reloadPage,
      child: ListView(
        controller: _scrollController,
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 112),
        children: [
          // The block tree always renders: on an empty page its trailing
          // ghost row ("+ Add block") is the primary creation affordance.
          _buildBlockTree(colors),
        ],
      ),
    );
  }

  Widget _buildPropertiesTab(ColorScheme colors) {
    return RefreshIndicator(
      onRefresh: _reloadPage,
      child: ListView(
        controller: _propertiesScrollController,
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 112),
        children: [
          _buildPropertiesSection(colors),
          const SizedBox(height: 8),
          if (_loadedPage?.isClass == true) ...[
            _buildClassBindingsSection(),
            const SizedBox(height: 8),
            if (context.read<AuthProvider>().dio != null) ...[
              _buildTemplatesSection(),
              const SizedBox(height: 8),
            ],
          ],
        ],
      ),
    );
  }

  Widget _buildRelationsTab(ColorScheme colors, SettingsProvider settings) {
    final auth = context.read<AuthProvider>();
    return RefreshIndicator(
      onRefresh: _reloadPage,
      child: ListView(
        controller: _relationsScrollController,
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 112),
        children: [
          _buildLinkedReferencesSection(colors),
          _buildChildPagesSection(colors, settings.dateFormat),
          if (_loadedPage?.isClass == true && _extendedBy.isNotEmpty) ...[
            const SizedBox(height: 12),
            ExtendedBySection(
              roots: _extendedBy,
              classStyles: _classStyles,
              onOpenClass: (uuid) => unawaited(_pushEditor(uuid)),
            ),
          ],
          const SizedBox(height: 12),
          if (auth.dio != null) ...[
            LocalGraphSection(
              key: ValueKey('local-graph-${widget.nodeUuid}'),
              nodeUuid: widget.nodeUuid,
              repository: GraphRepository(
                AppDatabase(),
                cache: auth.syncService?.cache,
              ),
              onOpenNode: (uuid) => unawaited(_pushEditor(uuid)),
            ),
            const SizedBox(height: 12),
            if (tocEntriesOf(_roots).isNotEmpty) ...[
              TableOfContentsSection(
                roots: _roots,
                onJumpToBlock: _jumpToBlock,
              ),
              const SizedBox(height: 12),
            ],
            if (_loadedPage != null) ...[
              ActivitySection(node: _loadedPage!),
              const SizedBox(height: 12),
            ],
            VersionHistorySection(
              key: ValueKey('history-${widget.nodeUuid}'),
              nodeUuid: widget.nodeUuid,
              repository: NodeRepository(
                dio: auth.dio!,
                syncService: auth.syncService,
              ),
              onBeforeRestore: () async => !_dirty || await _save(),
              onRestored: _reloadPage,
            ),
            const SizedBox(height: 12),
            CommentsSection(
              key: ValueKey('comments-${widget.nodeUuid}'),
              nodeUuid: widget.nodeUuid,
              repository: NodeRepository(
                dio: auth.dio!,
                syncService: auth.syncService,
              ),
              comments: _comments,
              onOpenNode: (uuid) => unawaited(_pushEditor(uuid)),
              onChanged: _refreshComments,
            ),
            const SizedBox(height: 20),
          ],
        ],
      ),
    );
  }

  /// Bottom bar shown while block multi-select is active.
  Widget _buildSelectionActionBar(ColorScheme colors) {
    return Container(
      color: colors.surfaceContainerHighest,
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
      child: SafeArea(
        top: false,
        child: Row(
          children: [
            IconButton(
              icon: Icon(MdiIcons.close),
              tooltip: 'Clear selection',
              onPressed: _exitSelection,
            ),
            Text(
              '${_selectedBlocks.length} selected',
              style: Theme.of(context).textTheme.labelLarge,
            ),
            const Spacer(),
            IconButton(
              icon: Icon(MdiIcons.formatIndentIncrease),
              tooltip: 'Indent',
              onPressed: _indentSelected,
            ),
            IconButton(
              icon: Icon(MdiIcons.formatIndentDecrease),
              tooltip: 'Outdent',
              onPressed: _outdentSelected,
            ),
            IconButton(
              icon: Icon(MdiIcons.contentDuplicate),
              tooltip: 'Duplicate',
              onPressed: _duplicateSelected,
            ),
            IconButton(
              icon: Icon(MdiIcons.deleteOutline),
              tooltip: 'Delete',
              color: colors.error,
              onPressed: _deleteSelected,
            ),
          ],
        ),
      ),
    );
  }

  /// Left-aligned breadcrumb strip shown under the app bar.
  Widget _buildBreadcrumbRow() {
    final colors = Theme.of(context).colorScheme;
    final dateFormat = context.read<SettingsProvider>().dateFormat;
    final items = <Widget>[];

    for (var i = 0; i < _breadcrumbs.length; i++) {
      final item = _breadcrumbs[i];
      final isLast = i == _breadcrumbs.length - 1;

      items.add(
        InkWell(
          onTap: isLast ? null : () => _openBreadcrumbNode(item),
          borderRadius: BorderRadius.circular(16),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                if (item.icon?.isNotEmpty == true) ...[
                  NodeIcon(
                    iconField: item.icon,
                    size: 16,
                    fallbackColor: colors.onSurfaceVariant,
                  ),
                  const SizedBox(width: 6),
                ],
                TemplatedNodeTitle(
                  node: Node(
                    id: 0,
                    uuid: item.uuid,
                    name: item.name,
                    displayName: item.displayName,
                    icon: item.icon,
                    classesUuid: item.classesUuid,
                  ),
                  dateFormat: dateFormat,
                  style: Theme.of(context).textTheme.bodySmall?.copyWith(
                    color: isLast ? colors.onSurface : colors.onSurfaceVariant,
                    fontWeight: isLast ? FontWeight.w600 : FontWeight.normal,
                  ),
                ),
              ],
            ),
          ),
        ),
      );
      if (!isLast) {
        items.add(
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 2),
            child: Icon(MdiIcons.chevronRight, size: 16, color: colors.outline),
          ),
        );
      }
    }

    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      child: Row(children: items),
    );
  }

  /// Page header: the title block on the left and, when the page has a
  /// cover asset, a fixed-height cover thumbnail pinned to the top right.
  Widget _buildHeaderWithCover() {
    final coverUuid = _coverAssetUuid;
    final auth = context.read<AuthProvider>();
    if (coverUuid == null || auth.dio == null) return _buildTitleHeader();
    return LayoutBuilder(
      builder: (context, constraints) => Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Expanded(child: _buildTitleHeader()),
          const SizedBox(width: 12),
          CoverImageWidget(
            dio: auth.dio!,
            assetUuid: coverUuid,
            width: constraints.maxWidth * 0.4,
            height: 108,
          ),
        ],
      ),
    );
  }

  /// Notion-style header: tappable icon and serif display title on one row
  /// (mirrors the web's PageHeader).
  Widget _buildTitleHeader() {
    final colors = Theme.of(context).colorScheme;
    final isJournalDatePage = _isDaily || _isMonthly || _isYearly;
    final canRename = !isJournalDatePage;
    final loadedPage = _loadedPage;
    final pageStyle = loadedPage == null
        ? null
        : resolveNodeStyle(loadedPage, _classStyles);

    final titleStyle =
        isJournalDatePage && MediaQuery.sizeOf(context).width < 600
        ? Theme.of(context).textTheme.headlineSmall
        : Theme.of(context).textTheme.headlineMedium;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          crossAxisAlignment: CrossAxisAlignment.center,
          children: [
            InkWell(
              onTap: canRename ? _onTitleTap : null,
              borderRadius: BorderRadius.circular(8),
              child: Padding(
                padding: const EdgeInsets.all(8),
                child: NodeIcon(
                  iconField: pageStyle?.iconField ?? _pageIcon,
                  size: 32,
                  fallbackColor: colors.onSurfaceVariant,
                ),
              ),
            ),
            const SizedBox(width: 4),
            Expanded(
              child: GestureDetector(
                onTap: canRename ? _onTitleTap : null,
                behavior: HitTestBehavior.opaque,
                child: ValueListenableBuilder<TextEditingValue>(
                  valueListenable: _titleController,
                  builder: (context, value, _) {
                    final title = value.text.trim();
                    return Text(
                      title.isEmpty ? 'Untitled' : value.text,
                      style: titleStyle?.copyWith(
                        color: title.isEmpty
                            ? colors.onSurfaceVariant.withAlpha(
                                (0.6 * 255).round(),
                              )
                            : colors.onSurface,
                      ),
                    );
                  },
                ),
              ),
            ),
            if (_pageIsPrivate) ...[
              const SizedBox(width: 8),
              Icon(
                MdiIcons.lockOutline,
                size: 18,
                color: colors.onSurfaceVariant,
              ),
            ],
          ],
        ),
        if (_loadedPage?.isPage == true && _aliasNodes.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(left: 52, top: 4),
            child: _buildAliasesAffordance(colors),
          ),
      ],
    );
  }

  /// The title-row aliases affordance (SCHEMA.md "Node aliases"): the count
  /// of pages whose alias-terminal is this one, listed + added from the
  /// ALIASED node's own title row (the sheet's ADD is the backward write —
  /// the picked page's `aliasedNodeId` becomes this node).
  Widget _buildAliasesAffordance(ColorScheme colors) {
    return ActionChip(
      avatar: Icon(MdiIcons.repeat, size: 16, color: colors.onSurfaceVariant),
      label: Text(
        'Aliases · ${_aliasNodes.length}',
        style: Theme.of(
          context,
        ).textTheme.labelMedium?.copyWith(color: colors.onSurfaceVariant),
      ),
      backgroundColor: colors.onSurfaceVariant.withAlpha((0.08 * 255).round()),
      side: BorderSide(
        color: colors.onSurfaceVariant.withAlpha((0.25 * 255).round()),
      ),
      padding: EdgeInsets.zero,
      visualDensity: VisualDensity.compact,
      onPressed: _openAliasesSheet,
    );
  }

  Future<void> _openAliasesSheet() async {
    final openAlias = await AliasesSheet.show(
      context,
      nodeUuid: widget.nodeUuid,
      onChanged: _refreshAliasState,
    );
    // The sheet's row tap returns the alias uuid: open the ALIAS page
    // itself (no redirect seam exists, so the push lands on its own view).
    if (openAlias != null && mounted) {
      unawaited(_pushEditor(openAlias));
    }
  }

  /// Re-reads the alias chrome after a write: the aliases listing (a
  /// backward write adds one) and this page's own `aliasedNodeId` (a
  /// change/clear from the pseudo-property row).
  Future<void> _refreshAliasState() async {
    final auth = context.read<AuthProvider>();
    if (auth.dio == null || !mounted) return;
    try {
      final repo = NodeRepository(
        dio: auth.dio!,
        syncService: auth.syncService,
      );
      final aliases = await repo.fetchAliasNodesOf(widget.nodeUuid);
      final self = (await repo.fetchNodesByUuids([
        widget.nodeUuid,
      ])).firstOrNull;
      final targetId = self?.aliasedNodeId;
      Node? target;
      if (targetId != null) {
        target = (await repo.fetchNodesByUuids([targetId])).firstOrNull;
      }
      if (!mounted) return;
      setState(() {
        _aliasNodes = aliases;
        _aliasedTargetId = targetId;
        _aliasedTargetNode = target;
      });
    } catch (_) {}
  }

  Future<void> _changeAliasedNode() async {
    final picked = await NodePicker.show(context, mode: NodePickerMode.page);
    if (picked == null || !mounted) return;
    final guardError = aliasTargetError(picked, carrierUuid: widget.nodeUuid);
    if (guardError != null) {
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(guardError)));
      return;
    }
    await _writeAliasedNodeId(picked.uuid);
  }

  Future<void> _clearAliasedNode() async {
    await _writeAliasedNodeId(null);
  }

  Future<void> _writeAliasedNodeId(String? targetUuid) async {
    final auth = context.read<AuthProvider>();
    if (auth.dio == null || !mounted) return;
    try {
      final repo = NodeRepository(
        dio: auth.dio!,
        syncService: auth.syncService,
      );
      await repo.setAliasedNodeId(widget.nodeUuid, targetUuid);
      await _refreshAliasState();
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(e.toString())));
    }
  }

  void _onTitleTap() {
    HapticFeedback.lightImpact();
    _showRenameTitleDialog();
  }

  Widget _buildClassPills(ColorScheme colors) {
    return Padding(
      padding: const EdgeInsets.only(top: 8, bottom: 4),
      child: ClassPills(
        classIds: _pageClassUuids,
        names: _classNames,
        styles: _classStyles,
        source: _loadedPage?.name,
        onOpen: _onClassTap,
        onPeek: _peekClass,
        onEdit: _editClass,
        onAdd: _addPageClass,
        onRemove: _removeClass,
        onReorder: _reorderClassIds,
      ),
    );
  }

  /// The page's tags row (web PageHeader TagsRow parity): alphabetical
  /// pills tinted with each tag's effective color, an × to unassign, and a
  /// trailing "Add tag" chip. Hidden when the page carries no tags — the
  /// page options menu carries the assign affordance for the empty state.
  Widget _buildTagPillsRow(ColorScheme colors) {
    if (_pageTagUuids.isEmpty) return const SizedBox.shrink();

    return Padding(
      padding: const EdgeInsets.only(top: 4, bottom: 4),
      child: TagPills(
        tagIds: _pageTagUuids,
        nodesByUuid: _tagNodes,
        colorsByUuid: _linkColors,
        fallbackColor: colors.primary,
        onOpen: (tag) => unawaited(_pushEditor(tag.uuid)),
        onRemove: _removePageTag,
        onAdd: _addPageTag,
      ),
    );
  }

  Future<void> _addPageTag() => _assignTag(widget.nodeUuid, _pageTagUuids);

  Future<void> _removePageTag(Node tag) async {
    final auth = context.read<AuthProvider>();
    if (auth.syncService == null) return;

    try {
      await auth.syncService!.enqueue(
        type: 'remove_tag',
        nodeUuid: widget.nodeUuid,
        tagUuid: tag.uuid,
      );
      await auth.syncService!.flush();
      if (!mounted) return;
      await _reloadPage();
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text('Could not remove tag: $e')));
      }
    }
  }

  Future<void> _addBlockTag(BlockNode block) =>
      _assignTag(block.node.uuid, block.node.tagsUuid);

  Future<void> _removeBlockTag(BlockNode block, String tagUuid) async {
    final auth = context.read<AuthProvider>();
    if (auth.syncService == null) return;

    try {
      await auth.syncService!.enqueue(
        type: 'remove_tag',
        nodeUuid: block.node.uuid,
        tagUuid: tagUuid,
      );
      await auth.syncService!.flush();
      if (!mounted) return;
      // Update the row in place: drop the uuid from the block's local
      // projection (the flush already applied the op to the cache).
      block.node = _copyNodeWithRelations(
        block.node,
        tagsUuid: block.node.tagsUuid.where((t) => t != tagUuid).toList(),
      );
      setState(() {});
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text('Could not remove tag: $e')));
      }
    }
  }

  /// Shared assign path (page header and block options menu): the tag
  /// picker searches the page space (any page can act as a tag), the picked
  /// page rides the offline outbox as an add-wins `add_tag` enqueue — the
  /// same queue class writes use (`_removeClass` is the remove mirror).
  Future<void> _assignTag(
    String carrierUuid,
    List<String> currentTagIds,
  ) async {
    final picked = await NodePicker.show(context, mode: NodePickerMode.tag);
    if (picked == null || !mounted) return;
    if (currentTagIds.contains(picked.uuid)) return;
    final sync = context.read<AuthProvider>().syncService;
    if (sync == null) return;

    try {
      await sync.enqueue(
        type: 'add_tag',
        nodeUuid: carrierUuid,
        tagUuid: picked.uuid,
      );
      await sync.flush();
      if (!mounted) return;
      if (carrierUuid == widget.nodeUuid) {
        await _reloadPage();
      } else {
        // Block carrier: update the row in place and keep the resolved tag
        // node for the pill (the flush already applied the op to the cache).
        final block = _allBlocks()
            .where((b) => b.node.uuid == carrierUuid)
            .firstOrNull;
        if (block != null) {
          block.node = _copyNodeWithRelations(
            block.node,
            tagsUuid: [...block.node.tagsUuid, picked.uuid],
          );
        }
        _tagNodes = {..._tagNodes, picked.uuid: picked};
        setState(() {});
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text('Could not add tag: $e')));
      }
    }
  }

  Node _copyNodeWithRelations(
    Node node, {
    List<String>? tagsUuid,
    List<String>? classesUuid,
  }) {
    return Node(
      id: node.id,
      uuid: node.uuid,
      name: node.name,
      displayName: node.displayName,
      icon: node.icon,
      color: node.color,
      parentId: node.parentId,
      parentUuid: node.parentUuid,
      pageId: node.pageId,
      pageUuid: node.pageUuid,
      sequence: node.sequence,
      position: node.position,
      isPage: node.isPage,
      isTask: node.isTask,
      isDaily: node.isDaily,
      isMonthly: node.isMonthly,
      isYearly: node.isYearly,
      isTable: node.isTable,
      isAsset: node.isAsset,
      isComment: node.isComment,
      isPrivate: node.isPrivate,
      classes: node.classes,
      classesUuid: classesUuid ?? node.classesUuid,
      tags: node.tags,
      tagsUuid: tagsUuid ?? node.tagsUuid,
      properties: node.properties,
      children: node.children,
      createDate: node.createDate,
      writeDate: node.writeDate,
      isClass: node.isClass,
      isEmbedded: node.isEmbedded,
      listStyle: node.listStyle,
      aliasedNodeId: node.aliasedNodeId,
      coverAssetId: node.coverAssetId,
    );
  }

  void _onClassTap(String classUuid) {
    HapticFeedback.lightImpact();
    unawaited(_pushEditor(classUuid));
  }

  Future<void> _reorderClassIds(String draggedUuid, String targetUuid) async {
    final next = moveIdBefore(_pageClassUuids, draggedUuid, targetUuid);
    if (next == _pageClassUuids) return;
    final previous = _pageClassUuids;
    final service = context.read<AuthProvider>().syncService;
    if (service == null) return;
    HapticFeedback.selectionClick();
    setState(() => _pageClassUuids = next);
    try {
      await service.reorderClasses(objectId: widget.nodeUuid, classIds: next);
    } catch (e) {
      if (!mounted) return;
      setState(() => _pageClassUuids = previous);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text('Could not reorder classes: $e')));
    }
  }

  void _peekClass(String classUuid) => _peekNode(classUuid);

  Future<void> _editClass(String classUuid) async {
    final cls = _classes.where((c) => c.uuid == classUuid).firstOrNull;
    if (cls == null) return;
    final auth = context.read<AuthProvider>();
    if (auth.dio == null) return;
    final repo = NodeRepository(dio: auth.dio!, syncService: auth.syncService);

    final result = await NodeEditModal.show(
      context,
      title: 'Edit class',
      initialName: cls.displayName,
      initialIcon: cls.icon,
      initialColor: cls.color,
      allowIconColor: true,
      confirmLabel: 'Save',
      additionalChildren: (_) => [
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 20),
          child: ClassExtendsField(
            currentClass: cls,
            classes: _classes,
            onSave: (parentClassIds) =>
                repo.setClassExtends(classUuid, parentClassIds),
            onOpenClass: (uuid) => unawaited(_pushEditor(uuid)),
          ),
        ),
      ],
    );
    if (result == null || !mounted) return;

    setState(() => _saving = true);
    try {
      // The modal seeds the selection from the stored color, so a null
      // result.color unambiguously means the user picked "no color" —
      // pass the explicit null through and the wire carries
      // `"color": null` (a clear), not "leave the color untouched".
      await repo.updateNode(
        classUuid,
        name: result.name,
        icon: result.icon,
        color: result.color,
      );
      if (!mounted) return;
      await _reloadPage();
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(const SnackBar(content: Text('Class updated')));
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text('Could not update class: $e')));
      }
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  Future<void> _addPageClass() => _addClassToNode(_loadedPage);

  Future<void> _addBlockClass(BlockNode block) => _addClassToNode(block.node);

  Future<void> _addClassToNode(Node? node) async {
    if (node == null) return;
    final picked = await NodePicker.show(
      context,
      mode: NodePickerMode.classNode,
    );
    if (picked == null || !mounted || node.classesUuid.contains(picked.uuid)) {
      return;
    }
    final service = context.read<AuthProvider>().syncService;
    if (service == null) return;
    try {
      await service.enqueue(
        type: 'add_class',
        nodeUuid: node.uuid,
        classUuid: picked.uuid,
      );
      await service.flush();
      if (!mounted) return;
      if (node.uuid == widget.nodeUuid) {
        await _reloadPage();
      } else {
        final block = _allBlocks()
            .where((entry) => entry.node.uuid == node.uuid)
            .firstOrNull;
        if (block != null) {
          block.node = _copyNodeWithRelations(
            block.node,
            classesUuid: [...block.node.classesUuid, picked.uuid],
          );
        }
        setState(() {});
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text('Could not add class: $e')));
      }
    }
  }

  Future<void> _removeClass(String classUuid) =>
      _removeClassFromNode(_loadedPage, classUuid);

  Future<void> _removeBlockClass(BlockNode block, String classUuid) =>
      _removeClassFromNode(block.node, classUuid);

  Future<void> _removeClassFromNode(Node? node, String classUuid) async {
    if (node == null) return;
    if (isClassNonRemovable(classUuid)) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text(
            "Journal classes are identity-bearing — they can't be removed.",
          ),
        ),
      );
      return;
    }
    final auth = context.read<AuthProvider>();
    final service = auth.syncService;
    if (auth.dio == null || service == null) return;
    try {
      final tokens = contentTokensFromSource(node.name);
      final next = dissolveClassLinks(
        tokens,
        classUuid,
        _classNames[classUuid] ?? classUuid,
      );
      if (inlineLinkedClassIds(tokens).contains(classUuid)) {
        await NodeRepository(
          dio: auth.dio!,
          syncService: service,
        ).updateNode(node.uuid, name: jsonEncode(next));
      }
      await service.enqueue(
        type: 'remove_class',
        nodeUuid: node.uuid,
        classUuid: classUuid,
      );
      await service.flush();
      if (!mounted) return;
      if (node.uuid == widget.nodeUuid) {
        await _reloadPage();
      } else {
        final block = _allBlocks()
            .where((entry) => entry.node.uuid == node.uuid)
            .firstOrNull;
        if (block != null) {
          block.node = _copyNodeWithRelations(
            _copyNodeWithName(block.node, jsonEncode(next)),
            classesUuid: block.node.classesUuid
                .where((id) => id != classUuid)
                .toList(),
          );
        }
        setState(() {});
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text('Could not remove class: $e')));
      }
    }
  }

  Future<void> _reorderBlockClasses(
    BlockNode block,
    String draggedUuid,
    String targetUuid,
  ) async {
    final previous = block.node.classesUuid;
    final next = moveIdBefore(previous, draggedUuid, targetUuid);
    if (next == previous) return;
    final service = context.read<AuthProvider>().syncService;
    if (service == null) return;
    setState(() {
      block.node = _copyNodeWithRelations(block.node, classesUuid: next);
    });
    try {
      await service.reorderClasses(objectId: block.node.uuid, classIds: next);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        block.node = _copyNodeWithRelations(block.node, classesUuid: previous);
      });
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text('Could not reorder classes: $e')));
    }
  }

  Widget _buildBlockTree(ColorScheme colors) {
    final auth = context.read<AuthProvider>();
    if (auth.dio == null) return const SizedBox.shrink();

    return BlockTreeEditor(
      key: _blockTreeKey,
      roots: _roots,
      classNames: _classNames,
      dio: auth.dio!,
      syncService: auth.syncService,
      presenceController: _presence,
      focusedNode: _focusedBlock,
      onFocus: _onFocus,
      onBlur: _onPresenceBlur,
      onDelete: _onDelete,
      onMove: _onMove,
      onAddSibling: _addBlock,
      onAddChild: _onAddChild,
      onSplitBlock: _onSplitBlock,
      onJoinBlock: _onJoinBlock,
      onPasteText: _onPasteText,
      onGhostRealize: _addBlock,
      onIndent: _onIndent,
      onOutdent: _onOutdent,
      onToggleCollapse: _onToggleCollapse,
      selectionMode: _selectionMode,
      selectedBlocks: _selectedBlocks,
      bodyMode: _bodyMode,
      stretchedBlocks: _stretchedBlocks,
      onToggleStretch: _toggleStretch,
      onEnterSelection: _onEnterSelection,
      onToggleSelected: _onToggleBlockSelected,
      onRangeSelect: _onRangeSelectBlock,
      onExitSelection: _exitSelection,
      onNodeLinkTap: _onNodeLinkTap,
      onNodeLinkAction: _onNodeLinkAction,
      onContentChanged: _markDirty,
      onToggleTask: _onToggleTaskStatus,
      onListStyle: _onListStyle,
      linkColors: _linkColors,
      bulletProperties: _bulletProperties,
      onBulletPropertyWrite: _onBulletPropertyWrite,
      tagNodes: _tagNodes,
      onOpenTag: (tagUuid) => unawaited(_pushEditor(tagUuid)),
      onRemoveTag: _removeBlockTag,
      onAddTag: _addBlockTag,
      classStyles: _classStyles,
      onOpenClass: _onClassTap,
      onPeekNode: _peekNode,
      onEditClass: _editClass,
      onAddClass: _addBlockClass,
      onRemoveClass: _removeBlockClass,
      onReorderClass: _reorderBlockClasses,
      queryService: context.read<QueryService>(),
      hostNodeUuid: widget.nodeUuid,
      onOpenQueryResult: (uuid) => unawaited(_pushEditor(uuid)),
      queryFactsLoader: () => context.read<QueryService>().buildFacts(),
      queryNodePicker: (mode) => NodePicker.show(context, mode: mode),
      onCommitQuery: _commitQueryAst,
      sectionViews: SectionViewsRepository(
        dio: auth.dio!,
        prefs: context.read<SharedPreferences>(),
        serverless: auth.syncService?.serverless ?? false,
      ),
      onCommitCustomQuery: _commitCustomQueryAst,
      onTableStructure: _onTableStructure,
    );
  }

  Widget _buildChildPagesSection(ColorScheme colors, String dateFormat) {
    if (_childPages.isEmpty) return const SizedBox.shrink();

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          'Child pages',
          style: Theme.of(
            context,
          ).textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600),
        ),
        const SizedBox(height: 8),
        NodeListView(
          nodes: _childPages,
          onNodeTap: (node) => unawaited(_pushEditor(node.uuid)),
          shrinkWrap: true,
          dateFormat: dateFormat,
          classStyles: _classStyles,
        ),
        const SizedBox(height: 20),
      ],
    );
  }

  Widget _buildTemplatesSection() {
    final auth = context.read<AuthProvider>();
    final repo = NodeRepository(dio: auth.dio!, syncService: auth.syncService);
    return TemplatesSection(
      bindings: _templateBindings,
      onSearchTemplates: repo.fetchTemplates,
      onBind: (template) async {
        await repo.bindTemplate(widget.nodeUuid, template.uuid);
        await _refreshTemplates(repo);
      },
      onUnbind: (binding) async {
        await repo.unbindTemplate(widget.nodeUuid, binding);
        await _refreshTemplates(repo);
      },
      onApply: (binding, target) => _applyTemplate(repo, binding, target),
      onOpen: (uuid) => unawaited(_pushEditor(uuid)),
    );
  }

  Future<void> _refreshTemplates(NodeRepository repo) async {
    final bindings = await repo.fetchTemplateBindings(widget.nodeUuid);
    if (!mounted) return;
    setState(() => _templateBindings = bindings);
  }

  Future<void> _applyTemplate(
    NodeRepository repo,
    TemplateBinding binding,
    Node target,
  ) async {
    final values = await collectTemplateVariables(
      context,
      repo,
      binding.node,
      currentPageName: _loadedPage?.displayName ?? '',
    );
    if (values == null) return;
    final outcome = await repo.applyTemplate(
      binding.node.uuid,
      target.uuid,
      variables: values,
    );
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(
          outcome == TemplateApplyOutcome.alreadyApplied
              ? 'Template already applied to ${target.displayName}'
              : 'Template applied to ${target.displayName}',
        ),
      ),
    );
  }

  Widget _buildClassBindingsSection() {
    return ClassBindingsSection(
      direct: _directClassBindings,
      inherited: _inheritedClassBindings,
      candidates: _bindableProperties,
      onUpdate: _updateClassBinding,
      onBind: (property) => _mutateClassBinding(
        (repo) => repo.setClassProperty(widget.nodeUuid, property.uuid),
      ),
      onCreate: _createAndBindProperty,
      onRemove: (binding) => _mutateClassBinding(
        (repo) =>
            repo.unsetClassProperty(widget.nodeUuid, binding.propertyUuid),
      ),
      onOpenDefinition: _openClassBindingDefinition,
    );
  }

  Future<void> _updateClassBinding(
    ClassBinding binding, {
    bool? active,
    bool? pinned,
    bool? showInNodeRows,
  }) {
    return _mutateClassBinding(
      (repo) => repo.setClassProperty(
        widget.nodeUuid,
        binding.propertyUuid,
        active: active,
        pinned: pinned,
        showInNodeRows: showInNodeRows,
      ),
    );
  }

  Future<void> _mutateClassBinding(
    Future<void> Function(NodeRepository repo) mutation,
  ) async {
    final auth = context.read<AuthProvider>();
    if (auth.dio == null) return;
    final repo = NodeRepository(dio: auth.dio!, syncService: auth.syncService);
    await mutation(repo);
    await _refreshClassBindings(repo);
  }

  Future<void> _refreshClassBindings(NodeRepository repo) async {
    final bindings = await repo.fetchClassBindingDefinitions(widget.nodeUuid);
    final candidates = await repo.fetchBindableProperties(widget.nodeUuid);
    if (!mounted) return;
    setState(() {
      _directClassBindings = bindings.direct;
      _inheritedClassBindings = bindings.inherited;
      _bindableProperties = candidates;
    });
  }

  Future<void> _createAndBindProperty(String initialName) async {
    final draft = await PropertyCreateSheet.show(
      context,
      initialName: initialName,
      existingNames: {
        for (final binding in _directClassBindings) binding.propertyName,
        for (final binding in _inheritedClassBindings) binding.propertyName,
        for (final property in _bindableProperties) property.name,
      },
    );
    if (draft == null || !mounted) return;
    await _mutateClassBinding((repo) async {
      final created = await repo.createPropertySchema(
        name: draft.name,
        type: draft.type,
        multi: draft.multi,
        options: draft.options.isEmpty
            ? null
            : [for (final option in draft.options) option.toJson()],
        datePrecision: draft.datePrecision == 'day'
            ? null
            : draft.datePrecision,
        dateQualified: draft.dateQualified ? true : null,
        defaultValue: draft.defaultValue,
      );
      await repo.setClassProperty(widget.nodeUuid, created.uuid);
    });
  }

  Future<void> _openClassBindingDefinition(ClassBinding binding) async {
    final auth = context.read<AuthProvider>();
    if (auth.dio == null) return;
    final repo = NodeRepository(dio: auth.dio!, syncService: auth.syncService);
    final property = await repo.fetchPropertySchema(binding.propertyUuid);
    if (property == null) {
      throw StateError('The property schema is no longer available');
    }
    if (!mounted) return;
    await _openPropertySettings(
      NodePropertyValue(property: property, values: const []),
    );
    if (mounted) await _refreshClassBindings(repo);
  }

  Widget _buildPropertiesSection(ColorScheme colors) {
    // The card also renders for the alias row alone (the pseudo-property
    // over `aliasedNodeId` when the carrier is an alias — pages only, the
    // document-chrome restriction).
    final showAliasRow =
        _aliasedTargetId != null && (_loadedPage?.isPage ?? false);
    final visible = <NodePropertyValue>[];
    final hidden = <NodePropertyValue>[];
    for (final p in _properties) {
      final isHidden = _classProperties[p.property.uuid]?.hidden ?? false;
      (isHidden ? hidden : visible).add(p);
    }

    return FleetCard(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if (showAliasRow)
              AliasedNodeRow(
                target: _aliasedTargetNode,
                brokenTargetUuid: _aliasedTargetNode == null
                    ? _aliasedTargetId
                    : null,
                onOpen: () => unawaited(_pushEditor(_aliasedTargetId!)),
                onChange: _changeAliasedNode,
                onClear: _clearAliasedNode,
              ),
            InkWell(
              onTap: () =>
                  setState(() => _propertiesExpanded = !_propertiesExpanded),
              borderRadius: BorderRadius.circular(8),
              child: Padding(
                padding: const EdgeInsets.symmetric(vertical: 4),
                child: Row(
                  children: [
                    Icon(
                      _propertiesExpanded
                          ? MdiIcons.chevronDown
                          : MdiIcons.chevronRight,
                      size: 18,
                      color: colors.onSurfaceVariant,
                    ),
                    const SizedBox(width: 8),
                    Text(
                      'Properties',
                      style: Theme.of(context).textTheme.titleSmall?.copyWith(
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const Spacer(),
                    Text(
                      '${visible.length}',
                      style: Theme.of(context).textTheme.labelMedium?.copyWith(
                        color: colors.onSurfaceVariant,
                      ),
                    ),
                  ],
                ),
              ),
            ),
            if (_propertiesExpanded) ...[
              const SizedBox(height: 12),
              ...visible.map(_buildPropertyCell),
              if (hidden.isNotEmpty)
                ExpansionTile(
                  tilePadding: EdgeInsets.zero,
                  childrenPadding: EdgeInsets.zero,
                  title: Text(
                    'Hidden properties (${hidden.length})',
                    style: Theme.of(context).textTheme.labelMedium?.copyWith(
                      color: colors.onSurfaceVariant,
                    ),
                  ),
                  children: hidden.map(_buildPropertyCell).toList(),
                ),
              const SizedBox(height: 4),
              _buildAddPropertyRow(),
            ],
          ],
        ),
      ),
    );
  }

  Widget _buildPropertyCell(NodePropertyValue p) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: PropertyValueCell(
        property: p.property,
        values: p.values,
        readOnly:
            p.property.isReadOnly &&
            p.property.uuid != SystemPropertyUuids.repeat,
        required: _classProperties[p.property.uuid]?.required ?? false,
        fromClass: p.boundBy != null,
        onMenu: p.property.isReadOnly ? null : () => _showPropertyActions(p),
        onChanged: (value) => p.property.uuid == SystemPropertyUuids.repeat
            ? _setRepeatRule(p.property, value as String?)
            : _setPropertyValue(p.property, value),
        onPickDate: _pickDateNode,
        anchorDate: _repeatAnchorDate(),
        displayNameResolver: (value) => _propertyValueNames[value],
      ),
    );
  }

  Widget _buildAddPropertyRow() {
    final existing = {
      for (final property in _properties) property.property.uuid: property,
    };
    final candidates = _assignableProperties.where((property) {
      if (property.isHiddenSystem) return false;
      final current = existing[property.uuid];
      return current == null || current.source == 'bound';
    }).toList();
    final classNamesByUuid = {
      for (final cls in _classes) cls.uuid: cls.displayName,
    };
    return AddPropertyRow(
      properties: candidates,
      boundClassNames: {
        for (final property in candidates)
          if (existing[property.uuid]?.boundBy case final classId?)
            property.uuid: classNamesByUuid[classId] ?? classId,
      },
      onSelected: (property) => unawaited(
        _mutateProperty(
          property,
          (repo) => repo.assignNodeProperty(widget.nodeUuid, property.uuid),
        ),
      ),
      existingNames: {
        for (final property in _assignableProperties) property.name,
        for (final property in _properties) property.property.name,
      },
      onCreate: (name) => unawaited(_createAndAssignProperty(name)),
    );
  }

  Future<void> _createAndAssignProperty(String initialName) async {
    final draft = await PropertyCreateSheet.show(
      context,
      initialName: initialName,
      existingNames: {
        for (final property in _assignableProperties) property.name,
        for (final property in _properties) property.property.name,
      },
    );
    if (draft == null || !mounted) return;
    final property = Property(
      id: 0,
      uuid: '',
      name: draft.name,
      type: draft.type,
    );
    await _mutateProperty(property, (repo) async {
      final created = await repo.createPropertySchema(
        name: draft.name,
        type: draft.type,
        multi: draft.multi,
        options: draft.options.isEmpty
            ? null
            : [for (final option in draft.options) option.toJson()],
        datePrecision: draft.datePrecision == 'day'
            ? null
            : draft.datePrecision,
        dateQualified: draft.dateQualified ? true : null,
        defaultValue: draft.defaultValue,
      );
      await repo.assignNodeProperty(widget.nodeUuid, created.uuid);
    });
  }

  Future<void> _openPropertySettings(NodePropertyValue property) async {
    final draft = await PropertySettingsSheet.show(
      context,
      property: property.property,
      existingNames: {
        for (final candidate in _assignableProperties) candidate.name,
        for (final candidate in _properties) candidate.property.name,
        for (final binding in _directClassBindings) binding.propertyName,
        for (final binding in _inheritedClassBindings) binding.propertyName,
        for (final candidate in _bindableProperties) candidate.name,
      },
      classes: _classes,
    );
    if (draft == null || !mounted) return;
    await _mutateProperty(
      Property(
        id: property.property.id,
        uuid: property.property.uuid,
        name: draft.name,
        type: property.property.type,
        defaultValue: draft.defaultValue,
      ),
      (repo) => repo.updatePropertySchema(
        propertySchemaId: property.property.uuid,
        name: draft.name,
        options:
            property.property.type == 'select' ||
                property.property.type == 'multi_select' ||
                property.property.type == 'selection'
            ? [for (final option in draft.options) option.toJson()]
            : null,
        scopeClassIds: draft.scopeClassIds,
        targetClassFilter: draft.targetClassFilter,
        updateScope: true,
        updateTarget: true,
        defaultValue: draft.defaultValue,
        updateDefault: true,
      ),
    );
  }

  Future<void> _openPropertyConvert(NodePropertyValue property) async {
    final auth = context.read<AuthProvider>();
    if (auth.dio == null) return;
    final repo = NodeRepository(dio: auth.dio!, syncService: auth.syncService);
    final usageCount = await repo.countPropertyReferences(
      property.property.uuid,
    );
    if (!mounted) return;
    final converted = await PropertyConvertSheet.show(
      context,
      property: property.property,
      usageCount: usageCount,
      onConvert: (targetType, carryOptions) => repo.convertPropertySchema(
        propertySchemaId: property.property.uuid,
        targetType: targetType,
        carryOptions: carryOptions,
      ),
    );
    if (converted == null || !mounted) return;
    await _loadPage();
    if (!mounted) return;
    ScaffoldMessenger.of(
      context,
    ).showSnackBar(const SnackBar(content: Text('Property converted')));
  }

  void _showPropertyActions(NodePropertyValue property) {
    final canRemove = property.boundBy == null && !property.property.isReadOnly;
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      builder: (sheetContext) => SafeArea(
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              ListTile(
                title: Text(property.property.name),
                subtitle: Text(
                  property.boundBy == null ? 'Node property' : 'From a class',
                ),
              ),
              ListTile(
                key: const ValueKey('property-settings'),
                leading: Icon(MdiIcons.cogOutline),
                title: const Text('Property settings'),
                subtitle: const Text('Rename and edit options'),
                onTap: () {
                  Navigator.of(sheetContext).pop();
                  unawaited(_openPropertySettings(property));
                },
              ),
              ListTile(
                key: const ValueKey('property-convert'),
                leading: Icon(MdiIcons.swapHorizontal),
                title: const Text('Convert…'),
                subtitle: const Text('Fresh id, rebind classes, delete old'),
                onTap: () {
                  Navigator.of(sheetContext).pop();
                  unawaited(_openPropertyConvert(property));
                },
              ),
              ListTile(
                key: const ValueKey('property-history'),
                leading: Icon(MdiIcons.history),
                title: const Text('Value history…'),
                subtitle: const Text('Reads this device’s operation archive'),
                onTap: () {
                  Navigator.of(sheetContext).pop();
                  final auth = context.read<AuthProvider>();
                  final sync = auth.syncService;
                  if (sync == null) return;
                  PropertyHistorySheet.show(
                    context,
                    nodeUuid: widget.nodeUuid,
                    property: property.property,
                    sync: sync,
                  );
                },
              ),
              ListTile(
                key: const ValueKey('empty-property'),
                leading: Icon(MdiIcons.eraser),
                title: const Text('Empty property'),
                subtitle: const Text('Clear every value and keep the property'),
                onTap: () {
                  Navigator.of(sheetContext).pop();
                  unawaited(
                    _mutateProperty(
                      property.property,
                      (repo) => repo.emptyNodeProperty(
                        widget.nodeUuid,
                        property.property.uuid,
                      ),
                    ),
                  );
                },
              ),
              ListTile(
                key: const ValueKey('remove-property'),
                enabled: canRemove,
                leading: Icon(MdiIcons.closeCircleOutline),
                title: const Text('Remove from node'),
                subtitle: Text(
                  canRemove
                      ? 'Remove the declaration and authored values'
                      : 'Class-bound properties stay with the class',
                ),
                onTap: canRemove
                    ? () {
                        Navigator.of(sheetContext).pop();
                        unawaited(
                          _mutateProperty(
                            property.property,
                            (repo) => repo.removeNodeProperty(
                              widget.nodeUuid,
                              property.property.uuid,
                            ),
                          ),
                        );
                      }
                    : null,
              ),
            ],
          ),
        ),
      ),
    );
  }

  /// Merges node property values with class-property bindings: drops internal
  /// `_`-prefixed system props, and appends required/defaulted class props
  /// that have no value yet so they render editable/empty (matches the web).
  List<NodePropertyValue> _buildDisplayProperties(
    List<NodePropertyValue> base,
    Map<String, ClassProperty> classProps,
    List<Property> available,
  ) {
    final display = base.where((p) => !p.property.isHiddenSystem).toList();
    final present = display.map((p) => p.property.uuid).toSet();
    final byUuid = {for (final p in available) p.uuid: p};
    for (final cp in classProps.values) {
      if (present.contains(cp.propertyUuid)) continue;
      if (!(cp.required || cp.defaultValue != null)) continue;
      final def = byUuid[cp.propertyUuid];
      if (def == null || def.isHiddenSystem) continue;
      display.add(NodePropertyValue(property: def, values: const []));
    }
    return display;
  }

  Future<void> _setPropertyValue(Property property, dynamic value) {
    return _mutateProperty(
      property,
      (repo) => repo.setNodeProperty(widget.nodeUuid, property.uuid, value),
    );
  }

  Future<void> _setRepeatRule(Property property, String? value) {
    return _mutateProperty(
      property,
      (repo) => repo.setNodeRepeatRule(widget.nodeUuid, value),
    );
  }

  DateTime? _repeatAnchorDate() {
    DateTime? readValue(dynamic value) {
      if (value is String) {
        return journalDateFromUuid(value) ?? DateTime.tryParse(value);
      }
      if (value is Map) {
        final nodeId = value['nodeId'];
        if (nodeId is String) {
          return journalDateFromUuid(nodeId) ?? DateTime.tryParse(nodeId);
        }
        final nested = value['value'];
        if (nested != null && nested != value) return readValue(nested);
      }
      return null;
    }

    DateTime? readProperty(String schemaId) {
      for (final property in _properties) {
        if (property.property.uuid != schemaId) continue;
        for (final value in property.values) {
          final date = readValue(value);
          if (date != null) return date;
        }
      }
      return null;
    }

    final preferred =
        readProperty(SystemPropertyUuids.taskScheduled) ??
        readProperty(SystemPropertyUuids.eventDate);
    if (preferred != null) return preferred;
    for (final property in _properties) {
      if (property.property.type != 'datetime' &&
          property.property.type != 'date') {
        continue;
      }
      for (final value in property.values) {
        final date = readValue(value);
        if (date != null) return date;
      }
    }
    return null;
  }

  Future<void> _mutateProperty(
    Property property,
    Future<void> Function(NodeRepository repo) mutation,
  ) async {
    if (!mounted) return;
    final auth = context.read<AuthProvider>();
    if (auth.dio == null) return;
    final repo = NodeRepository(dio: auth.dio!, syncService: auth.syncService);
    final dateFormat = context.read<SettingsProvider>().dateFormat;
    try {
      await mutation(repo);
      final refreshed = await repo.fetchNodeProperties(widget.nodeUuid);
      final refreshedAssignable = await repo.fetchAssignableProperties(
        widget.nodeUuid,
      );
      final refreshedNames = await _buildPropertyValueNameMap(
        repo,
        refreshed,
        dateFormat,
      );
      if (!mounted) return;
      setState(() {
        _properties = _buildDisplayProperties(
          refreshed,
          _classProperties,
          _availableProperties,
        );
        _propertyValueNames = refreshedNames;
        _assignableProperties = refreshedAssignable;
      });
    } catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('Failed to save ${property.name}: $error')),
      );
    }
  }

  /// Builds a lookup table from raw property values (uuids/ids) to human-readable
  /// node display names so relation, date, image and text properties do not
  /// render as raw identifiers.
  Future<Map<dynamic, String>> _buildPropertyValueNameMap(
    NodeRepository repo,
    List<NodePropertyValue> properties,
    String dateFormat,
  ) async {
    final targetUuids = <String>{};
    for (final p in properties) {
      for (final v in p.values) {
        final target = _extractPropertyTargetUuid(v);
        if (target != null) targetUuids.add(target);
      }
    }
    if (targetUuids.isEmpty) return const {};

    final nodes = await repo.fetchNodesByUuids(targetUuids.toList());
    return {
      for (final node in nodes)
        if (node.uuid.isNotEmpty)
          node.uuid: resolveNodeDisplayName(node, dateFormat: dateFormat),
    };
  }

  String? _extractPropertyTargetUuid(dynamic value) {
    if (value is String && _looksLikeUuid(value)) return value;
    if (value is Map<String, dynamic>) {
      final candidate =
          value['nodeId'] ??
          value['target_node_id'] ??
          value['target_id'] ??
          value['node_id'] ??
          value['uuid'];
      if (candidate is String && _looksLikeUuid(candidate)) return candidate;
    }
    return null;
  }

  /// Resolves a date to its journal (day-page) node id for date-typed properties.
  Future<String> _pickDateNode(DateTime date) async {
    if (!mounted) return '';
    final auth = context.read<AuthProvider>();
    if (auth.dio == null) return '';
    final repo = NodeRepository(dio: auth.dio!, syncService: auth.syncService);
    final node = await repo.getOrCreateDailyJournal(date);
    return node.uuid;
  }

  Widget _buildLinkedReferencesSection(ColorScheme colors) {
    final auth = context.read<AuthProvider>();
    if (auth.dio == null) return const SizedBox.shrink();
    final repo = NodeRepository(dio: auth.dio!, syncService: auth.syncService);
    final page = _loadedPage;
    return PageReferenceSections(
      nodeUuid: widget.nodeUuid,
      isJournal: page?.isJournal ?? false,
      dateFormat: context.read<SettingsProvider>().dateFormat,
      refreshKey: _referenceRefreshKey,
      loadLinked: () => repo.fetchLinkedReferences(widget.nodeUuid),
      loadBacklinkCount: () => repo.fetchBacklinkCount(widget.nodeUuid),
      loadUnlinked: _loadUnlinkedReferences,
      loadUnlinkedCount: _countUnlinkedReferences,
      onOpenNode: (uuid) => unawaited(_pushEditor(uuid)),
      onPromote: _promoteUnlinkedReference,
      onIgnore: _ignoreUnlinkedReference,
    );
  }
}

enum _SaveVisual { idle, unsaved, saving, saved }

/// Loading skeleton for the editor: a title bar placeholder followed by block
/// line placeholders with a 1.4s pulse (no third-party shimmer packages).
/// Replaces the former full-screen CircularProgressIndicator.
class _EditorSkeleton extends StatefulWidget {
  const _EditorSkeleton();

  @override
  State<_EditorSkeleton> createState() => _EditorSkeletonState();
}

class _EditorSkeletonState extends State<_EditorSkeleton>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller;
  bool _started = false;

  @override
  void initState() {
    super.initState();
    _controller = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 1400),
    );
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_started) return;
    _started = true;
    if (MediaQuery.of(context).disableAnimations) {
      // Static mid-pulse placeholder instead of a looping animation.
      _controller.value = 0.5;
    } else {
      _controller.repeat(reverse: true);
    }
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    const lineWidths = [0.9, 0.75, 0.85, 0.6, 0.8, 0.7, 0.88];
    return AnimatedBuilder(
      animation: _controller,
      builder: (context, child) =>
          Opacity(opacity: 0.4 + 0.5 * _controller.value, child: child),
      child: ListView(
        physics: const NeverScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 20),
        children: [
          _skeletonBar(colors, height: 28, widthFactor: 0.6),
          const SizedBox(height: 28),
          for (final width in lineWidths) ...[
            _skeletonBar(colors, height: 16, widthFactor: width),
            const SizedBox(height: 16),
          ],
        ],
      ),
    );
  }

  Widget _skeletonBar(
    ColorScheme colors, {
    required double height,
    required double widthFactor,
  }) {
    return FractionallySizedBox(
      widthFactor: widthFactor,
      alignment: Alignment.centerLeft,
      child: Container(
        height: height,
        decoration: BoxDecoration(
          color: colors.surfaceContainerHighest,
          borderRadius: BorderRadius.circular(8),
        ),
      ),
    );
  }
}

/// Mutable accumulator for one display-positioned property while the
/// per-block effective rows are grouped into [BulletPropertyValue]s.
class _BulletPropertyAccumulator {
  _BulletPropertyAccumulator({
    required this.schemaId,
    required this.label,
    required this.display,
    required this.type,
  });

  final String schemaId;
  final String label;
  final String display;
  final String type;
  final List<String> selectedIds = [];
  final List<BulletPropertyElement> elements = [];
}
