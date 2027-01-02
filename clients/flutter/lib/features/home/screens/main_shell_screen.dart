import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:flutter/services.dart';
import 'package:go_router/go_router.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../../core/api/error_reporter.dart';
import '../../../core/routing/router.dart';
import '../../../data/repositories/node_repository.dart';
import '../../../shared/widgets/sync_status.dart';
import '../../auth/providers/auth_provider.dart';
import '../../search/widgets/command_palette.dart';
import '../../peek/services/peek_launcher.dart';
import '../../capture/widgets/quick_capture_sheet.dart';
import '../../home/providers/sync_status_provider.dart';
import '../../home/widgets/sync_badges.dart';
import '../../import/widgets/markdown_import_sheet.dart';
import './home_screen.dart';
import '../../editor/screens/journal_continuous_screen.dart';
import '../../library/screens/library_screen.dart';
import '../../tasks/screens/tasks_screen.dart';

/// Main app shell with a left sidebar on wide screens and a bottom
/// navigation bar on compact screens.
///
/// Only the active tab is built; off-screen tabs are dropped to keep memory
/// usage low and ensure fresh data on each visit.
///
/// A global command palette is available anywhere in the shell via Ctrl/Cmd+K.
class MainShellScreen extends StatefulWidget {
  const MainShellScreen({super.key, this.initialIndex = 0});

  final int initialIndex;

  @override
  State<MainShellScreen> createState() => _MainShellScreenState();
}

class _MainShellScreenState extends State<MainShellScreen> {
  static const _tabCount = 4;

  final _shellScaffoldKey = GlobalKey<ScaffoldState>();
  bool _sidebarCollapsed = false;

  late int _currentIndex =
      widget.initialIndex >= 0 && widget.initialIndex < _tabCount
      ? widget.initialIndex
      : 0;
  final _homeKey = GlobalKey<HomeScreenState>();
  final _scrollControllers = List.generate(
    _tabCount,
    (_) => ScrollController(),
  );

  final _destinations = <_NavDestination>[
    _NavDestination(
      label: 'Home',
      icon: MdiIcons.homeOutline,
      selectedIcon: MdiIcons.home,
    ),
    _NavDestination(
      label: 'Tasks',
      icon: MdiIcons.checkCircleOutline,
      selectedIcon: MdiIcons.checkCircle,
    ),
    _NavDestination(
      label: 'Journal',
      icon: MdiIcons.calendarOutline,
      selectedIcon: MdiIcons.calendar,
    ),
    _NavDestination(
      label: 'Library',
      icon: MdiIcons.bookshelf,
      selectedIcon: MdiIcons.bookshelf,
    ),
  ];

  /// Secondary targets: listed directly in the wide sidebar and behind the
  /// phone More sheet.
  final _moreDestinations = <_NavDestination>[
    _NavDestination(
      label: 'Cards',
      icon: MdiIcons.cardsPlayingOutline,
      selectedIcon: MdiIcons.cardsPlaying,
      route: Routes.cards,
    ),
    _NavDestination(
      label: 'Graph',
      icon: MdiIcons.graphOutline,
      selectedIcon: MdiIcons.graph,
      route: Routes.graph,
    ),
    _NavDestination(
      label: 'Contacts',
      icon: MdiIcons.accountGroupOutline,
      selectedIcon: MdiIcons.accountGroup,
      route: Routes.contacts,
    ),
    _NavDestination(
      label: 'Sources',
      icon: MdiIcons.bookshelf,
      selectedIcon: MdiIcons.bookshelf,
      route: Routes.sources,
    ),
    _NavDestination(
      label: 'Assets',
      icon: MdiIcons.fileMultipleOutline,
      selectedIcon: MdiIcons.fileMultiple,
      route: Routes.assets,
    ),
    _NavDestination(
      label: 'Shares',
      icon: MdiIcons.shareVariant,
      selectedIcon: MdiIcons.shareVariant,
      route: Routes.shares,
    ),
    _NavDestination(
      label: 'Notifications',
      icon: MdiIcons.bellOutline,
      selectedIcon: MdiIcons.bell,
      route: Routes.notifications,
    ),
    _NavDestination(
      label: 'Settings',
      icon: MdiIcons.cogOutline,
      selectedIcon: MdiIcons.cog,
      route: Routes.settings,
    ),
  ];

  @override
  void initState() {
    super.initState();
    _sidebarCollapsed =
        context.read<SharedPreferences?>()?.getBool('flutter_sidebar_collapsed') ??
        false;
    HardwareKeyboard.instance.addHandler(_handleKeyEvent);
  }

  @override
  void dispose() {
    HardwareKeyboard.instance.removeHandler(_handleKeyEvent);
    for (final controller in _scrollControllers) {
      controller.dispose();
    }
    super.dispose();
  }

  bool _handleKeyEvent(KeyEvent event) {
    if (event is! KeyDownEvent) return false;
    final keyboard = HardwareKeyboard.instance;
    final hasModifier = keyboard.isControlPressed || keyboard.isMetaPressed;
    if (!hasModifier) return false;
    if (event.logicalKey == LogicalKeyboardKey.keyK) {
      _openSearch();
      return true;
    }
    if (event.logicalKey == LogicalKeyboardKey.keyP &&
        keyboard.isShiftPressed) {
      unawaited(PeekLauncher.open(context));
      return true;
    }
    return false;
  }

  Future<void> _openSearch() async {
    HapticFeedback.lightImpact();
    final auth = context.read<AuthProvider>();
    if (auth.dio == null) return;

    final repo = NodeRepository(dio: auth.dio!, syncService: auth.syncService);
    final result = await CommandPalette.show(context, repo);

    if (!mounted || result == null) return;

    switch (result) {
      case StaticCommand(action: CommandPaletteAction.inbox):
        setState(() => _currentIndex = 0);
      case StaticCommand(action: CommandPaletteAction.tasks):
        setState(() => _currentIndex = 1);
      case StaticCommand(action: CommandPaletteAction.cards):
        context.push(Routes.cards);
      case StaticCommand(action: CommandPaletteAction.journals):
        setState(() => _currentIndex = 2);
      case StaticCommand(action: CommandPaletteAction.library):
        setState(() => _currentIndex = 3);
      case StaticCommand(action: CommandPaletteAction.journalToday):
        context.push(Routes.journal);
      case StaticCommand(action: CommandPaletteAction.graph):
        context.push(Routes.graph);
      case StaticCommand(action: CommandPaletteAction.settings):
        context.push(Routes.settings);
      case StaticCommand(action: CommandPaletteAction.openPeek):
        await PeekLauncher.open(context);
      case PeekNodeCommand(node: final node):
        await PeekLauncher.peek(context, node.uuid);
      case StaticCommand(action: CommandPaletteAction.importMarkdown):
        final imported = await showMarkdownImportSheet(context);
        if (imported != null && mounted) {
          context.push('${Routes.editor}/${imported.id}');
        }
      case NodeCommand(node: final node):
        context.push('${Routes.editor}/${node.uuid}');
    }
  }

  /// Wraps the Settings destination's icon with the sync-awareness dot
  /// (queued changes / failed sync); other destinations render plainly.
  Widget _navIcon(_NavDestination d, {required bool selected}) {
    final icon = Icon(selected ? d.selectedIcon : d.icon);
    return d.label == 'Settings' ? SettingsSyncBadge(icon: icon) : icon;
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final width = MediaQuery.of(context).size.width;
    final useSidebar = width >= 600;

    return Scaffold(
      key: _shellScaffoldKey,
      drawer: useSidebar
          ? null
          : Drawer(
              width: 280,
              backgroundColor: theme.colorScheme.surfaceContainerLow,
              child: Builder(
                builder: (drawerContext) => _buildSidebarBody(
                  collapsed: false,
                  closeDrawer: () => Scaffold.of(drawerContext).closeDrawer(),
                ),
              ),
            ),
      body: Row(
        children: [
          if (useSidebar) _buildSidebar(context),
          Expanded(child: _buildBody()),
        ],
      ),
      floatingActionButton:
          useSidebar || (_currentIndex != 0 && _currentIndex != 2)
          ? null
          : HeroMode(
              enabled: false,
              child: FloatingActionButton(
                onPressed: _openCaptureSheet,
                tooltip: 'Capture',
                child: Icon(MdiIcons.plus),
              ),
            ),
      floatingActionButtonLocation: useSidebar
          ? null
          : FloatingActionButtonLocation.endFloat,
      bottomNavigationBar: useSidebar
          ? null
          : ColoredBox(
              color: theme.colorScheme.surface,
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  NavigationBar(
                    selectedIndex: _currentIndex,
                    onDestinationSelected: _onDestinationSelected,
                    backgroundColor: theme.colorScheme.surface,
                    indicatorColor: theme.colorScheme.primaryContainer,
                    destinations: [
                      ..._destinations.map(
                        (d) => NavigationDestination(
                          icon: _navIcon(d, selected: false),
                          selectedIcon: _navIcon(d, selected: true),
                          label: d.label,
                        ),
                      ),
                      NavigationDestination(
                        icon: Icon(MdiIcons.dotsGrid),
                        selectedIcon: Icon(MdiIcons.dotsGrid),
                        label: 'More',
                      ),
                    ],
                  ),
                ],
              ),
            ),
    );
  }

  void _toggleSidebarCollapsed() {
    final next = !_sidebarCollapsed;
    setState(() => _sidebarCollapsed = next);
    final prefs = context.read<SharedPreferences?>();
    prefs?.setBool('flutter_sidebar_collapsed', next);
  }

  Widget _buildSidebar(BuildContext context) {
    final theme = Theme.of(context);
    final borderColor = theme.colorScheme.outlineVariant.withValues(alpha: 0.5);
    return Container(
      key: const Key('app-sidebar'),
      width: _sidebarCollapsed ? 76 : 240,
      decoration: BoxDecoration(
        color: theme.colorScheme.surfaceContainerLow,
        border: Border(right: BorderSide(color: borderColor)),
      ),
      child: _buildSidebarBody(collapsed: _sidebarCollapsed),
    );
  }

  /// Shared sidebar content for the wide panel and the phone Drawer —
  /// one section list and one sync footer, like the web left sidebar.
  Widget _buildSidebarBody({
    required bool collapsed,
    VoidCallback? closeDrawer,
  }) {
    final theme = Theme.of(context);
    final borderColor = theme.colorScheme.outlineVariant.withValues(alpha: 0.5);
    void afterSelect(VoidCallback action) {
      closeDrawer?.call();
      action();
    }

    return SafeArea(
      child: Column(
        children: [
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
            child: Row(
              mainAxisAlignment: collapsed
                  ? MainAxisAlignment.center
                  : MainAxisAlignment.spaceBetween,
              children: [
                if (!collapsed)
                  Expanded(
                    child: Text(
                      'Sections',
                      style: theme.textTheme.titleSmall?.copyWith(
                        color: theme.colorScheme.onSurfaceVariant,
                      ),
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                IconButton(
                  key: const Key('sidebar-collapse-toggle'),
                  tooltip: closeDrawer != null
                      ? 'Close navigation'
                      : collapsed
                          ? 'Expand sidebar'
                          : 'Collapse sidebar',
                  icon: Icon(
                    closeDrawer != null
                        ? MdiIcons.close
                        : collapsed
                            ? MdiIcons.chevronRight
                            : MdiIcons.chevronLeft,
                  ),
                  onPressed: closeDrawer ?? _toggleSidebarCollapsed,
                  constraints: const BoxConstraints(minWidth: 48, minHeight: 48),
                  padding: EdgeInsets.zero,
                ),
              ],
            ),
          ),
          Expanded(
            child: ListView(
              padding: const EdgeInsets.fromLTRB(8, 4, 8, 8),
              children: [
                _SidebarItem(
                  key: const Key('sidebar-search'),
                  icon: Icon(MdiIcons.magnify),
                  label: 'Search',
                  collapsed: collapsed,
                  onTap: () => afterSelect(_openSearch),
                ),
                const SizedBox(height: 4),
                for (var i = 0; i < _destinations.length; i++)
                  _SidebarItem(
                    key: ValueKey('sidebar-tab-${_destinations[i].label}'),
                    icon: _navIcon(
                      _destinations[i],
                      selected: i == _currentIndex,
                    ),
                    label: _destinations[i].label,
                    selected: i == _currentIndex,
                    collapsed: collapsed,
                    onTap: () => afterSelect(() => _onDestinationSelected(i)),
                  ),
                Padding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 8,
                    vertical: 8,
                  ),
                  child: Divider(height: 1, color: borderColor),
                ),
                for (final d in _moreDestinations)
                  _SidebarItem(
                    key: ValueKey('sidebar-more-${d.label}'),
                    icon: _navIcon(d, selected: false),
                    label: d.label,
                    collapsed: collapsed,
                    onTap: () => afterSelect(() => _openSecondary(d.route!)),
                  ),
              ],
            ),
          ),
          Divider(height: 1, color: borderColor),
          _SidebarSyncFooter(collapsed: collapsed),
        ],
      ),
    );
  }

  void _onDestinationSelected(int index) {
    if (index >= _destinations.length) {
      _openMoreSheet();
      return;
    }
    HapticFeedback.lightImpact();
    if (index == _currentIndex) {
      final controller = _scrollControllers[index];
      if (controller.hasClients) {
        controller.animateTo(
          0,
          duration: const Duration(milliseconds: 300),
          curve: Curves.easeOut,
        );
      }
      return;
    }
    setState(() => _currentIndex = index);
  }

  void _openSecondary(String route) {
    HapticFeedback.lightImpact();
    context.push(route);
  }

  void _openMoreSheet() {
    HapticFeedback.lightImpact();
    showModalBottomSheet(
      context: context,
      showDragHandle: true,
      builder: (sheetContext) {
        final media = MediaQuery.of(sheetContext);
        final width = media.size.width;
        return SafeArea(
          child: ConstrainedBox(
            constraints: BoxConstraints(maxHeight: media.size.height * 0.7),
            child: SingleChildScrollView(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
              child: Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  SizedBox(
                    width: (width - 48) / 3,
                    child: _MoreSheetEntry(
                      label: 'Inbox',
                      icon: MdiIcons.inboxOutline,
                      onTap: () {
                        Navigator.of(sheetContext).pop();
                        setState(() => _currentIndex = 0);
                      },
                    ),
                  ),
                  SizedBox(
                    width: (width - 48) / 3,
                    child: _MoreSheetEntry(
                      label: 'Search',
                      icon: MdiIcons.magnify,
                      onTap: () {
                        Navigator.of(sheetContext).pop();
                        _openSearch();
                      },
                    ),
                  ),
                  for (final d in _moreDestinations)
                    SizedBox(
                      width: (width - 48) / 3,
                      child: _MoreSheetEntry(
                        label: d.label,
                        icon: d.icon,
                        onTap: () {
                          Navigator.of(sheetContext).pop();
                          _openSecondary(d.route!);
                        },
                      ),
                    ),
                ],
              ),
            ),
          ),
        );
      },
    );
  }

  void _openCaptureSheet() {
    HapticFeedback.lightImpact();
    showModalBottomSheet(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (_) => QuickCaptureSheet(
        onSaved: () {
          if (_currentIndex == 0) {
            _homeKey.currentState?.reload();
          }
        },
      ),
    );
  }

  Widget _buildBody() {
    final child = switch (_currentIndex) {
      0 => HomeScreen(
        key: _homeKey,
        onOpenTasks: () => setState(() => _currentIndex = 1),
        onOpenMenu: MediaQuery.sizeOf(context).width >= 600
            ? null
            : () => _shellScaffoldKey.currentState?.openDrawer(),
      ),
      1 => const TasksScreen(),
      2 => const JournalContinuousScreen(),
      3 => const LibraryScreen(),
      _ => const SizedBox.shrink(),
    };
    return PrimaryScrollController(
      controller: _scrollControllers[_currentIndex],
      child: child,
    );
  }
}

class _NavDestination {
  const _NavDestination({
    required this.label,
    required this.icon,
    required this.selectedIcon,
    this.route,
  });

  final String label;
  final IconData icon;
  final IconData selectedIcon;
  final String? route;
}

class _SidebarItem extends StatelessWidget {
  const _SidebarItem({
    super.key,
    required this.icon,
    required this.label,
    required this.onTap,
    this.selected = false,
    this.collapsed = false,
  });

  final Widget icon;
  final String label;
  final VoidCallback onTap;
  final bool selected;
  final bool collapsed;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final foreground = selected
        ? theme.colorScheme.onPrimaryContainer
        : theme.colorScheme.onSurfaceVariant;
    final content = Material(
      color: selected ? theme.colorScheme.primaryContainer : Colors.transparent,
      borderRadius: BorderRadius.circular(12),
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(12),
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 48),
          child: Padding(
            padding: EdgeInsets.symmetric(
              horizontal: collapsed ? 0 : 12,
              vertical: 10,
            ),
            child: Row(
              mainAxisAlignment: collapsed
                  ? MainAxisAlignment.center
                  : MainAxisAlignment.start,
              children: [
                IconTheme.merge(
                  data: IconThemeData(color: foreground),
                  child: icon,
                ),
                if (!collapsed) const SizedBox(width: 12),
                if (!collapsed)
                  Expanded(
                    child: Text(
                      label,
                      style: theme.textTheme.labelLarge?.copyWith(
                        color: selected
                            ? theme.colorScheme.onPrimaryContainer
                            : theme.colorScheme.onSurface,
                        fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
                      ),
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
              ],
            ),
          ),
        ),
      ),
    );
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 1),
      child: collapsed ? Tooltip(message: label, child: content) : content,
    );
  }
}

class _SidebarSyncFooter extends StatelessWidget {
  const _SidebarSyncFooter({this.collapsed = false});

  final bool collapsed;

  @override
  Widget build(BuildContext context) {
    final status = context.watch<SyncStatusProvider?>();
    final theme = Theme.of(context);
    final phase = status?.phase ?? SyncPhase.upToDate;
    final dotColor = switch (phase) {
      SyncPhase.upToDate || SyncPhase.syncing || SyncPhase.waiting =>
        theme.colorScheme.primary,
      SyncPhase.degraded => theme.colorScheme.tertiary,
      SyncPhase.attention => theme.colorScheme.error,
    };

    return Tooltip(
      message: collapsed ? (status?.headline ?? 'Up to date') : '',
      child: InkWell(
        key: const Key('sidebar-sync-status'),
        onTap: () {
          if (status == null) return;
          final navContext = apiErrorNavigatorKey.currentContext;
          if (navContext != null &&
              navContext.mounted &&
              Navigator.maybeOf(navContext) != null) {
            SyncStatusSheet.show(navContext);
          } else if (Navigator.maybeOf(context) != null) {
            SyncStatusSheet.show(context);
          }
        },
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 48),
          child: Padding(
            padding: EdgeInsets.symmetric(
              horizontal: collapsed ? 0 : 16,
              vertical: 10,
            ),
            child: Row(
              mainAxisAlignment: collapsed
                  ? MainAxisAlignment.center
                  : MainAxisAlignment.start,
              children: [
                Container(
                  width: 8,
                  height: 8,
                  decoration: BoxDecoration(
                    color: dotColor,
                    shape: BoxShape.circle,
                  ),
                ),
                if (!collapsed) ...[
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text(
                      status?.headline ?? 'Up to date',
                      style: theme.textTheme.bodySmall?.copyWith(
                        color: theme.colorScheme.onSurfaceVariant,
                      ),
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                ],
              ],
            ),
        ),
      ),
      ),
    );
  }
}

class _MoreSheetEntry extends StatelessWidget {
  const _MoreSheetEntry({
    required this.label,
    required this.icon,
    required this.onTap,
  });

  final String label;
  final IconData icon;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(16),
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 16),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 26),
            const SizedBox(height: 6),
            Text(label, style: theme.textTheme.labelMedium),
          ],
        ),
      ),
    );
  }
}
