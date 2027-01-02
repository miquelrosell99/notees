import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:intl/intl.dart';
import 'package:provider/provider.dart';

import '../../../core/constants/system.dart';
import '../../../core/utils/node_display_name.dart';
import '../../../data/models/node.dart';
import '../../../data/repositories/local_recents_repository.dart';
import '../../../data/repositories/node_repository.dart';
import '../../../domain/models/search_filters.dart';
import '../../../domain/services/store_change_bus.dart';
import '../../../domain/services/task_completion.dart';
import '../../auth/providers/auth_provider.dart';
import '../../settings/providers/settings_provider.dart';
import '../../../shared/views/node_list_view.dart';
import '../../../shared/widgets/empty_state.dart';
import '../../../shared/widgets/fleet_card.dart';
import '../../../shared/widgets/motion.dart';
import '../../../shared/widgets/node_actions.dart';
import '../../../shared/widgets/section_header.dart';
import '../../../shared/widgets/skeletons.dart';

/// Composes the Today card's content peek from the daily note's child
/// blocks: the first non-empty block texts (max 3), joined into one quiet
/// passage. Empty when the note has no body yet.
String composeTodayPeek(List<Node> children) {
  final parts = children
      .map((child) => resolveNodeDisplayName(child))
      .where((text) => text.isNotEmpty && text != 'Untitled')
      .take(3)
      .toList();
  return parts.join(' · ');
}

/// The Home tab: a glanceable quick-reference surface, one scroll with four
/// compact sections (Today, Favorites, Recent, Inbox), each skipped when
/// empty. Organization stays in the web app; the mobile shell only surfaces
/// what is needed for quick reference and quick input.
///
/// Every section loads best-effort: a failed section degrades to empty and
/// never breaks Home, and an entirely empty Home shows a single quiet empty
/// state instead of error chrome.
class HomeScreen extends StatefulWidget {
  const HomeScreen({super.key, this.onOpenTasks, this.onOpenMenu});

  /// Switches to the Tasks tab — the agenda overflow's destination.
  final VoidCallback? onOpenTasks;

  /// Opens the shell's left navigation drawer on compact layouts.
  final VoidCallback? onOpenMenu;

  @override
  State<HomeScreen> createState() => HomeScreenState();
}

class HomeScreenState extends State<HomeScreen> {
  /// Reloads home data. Called by the shell after a successful quick capture
  /// so the new note shows up in the Inbox section immediately.
  void reload() => _loadHome();

  Node? _todayJournal;
  String? _todayPeek;
  List<Node> _favorites = [];
  List<Node> _recents = [];
  List<Node> _inbox = [];
  List<Node> _todayTasks = [];
  List<Node> _todayDated = [];
  Set<String> _favoriteUuids = {};
  bool _initialized = false;
  bool _loadingHome = false;
  bool _homeReloadQueued = false;
  StreamSubscription<void>? _storeSub;
  Timer? _storeDebounce;

  late final NodeActions _actions;
  late final LocalRecentsRepository _localRecents;

  @override
  void initState() {
    super.initState();
    _localRecents = LocalRecentsRepository(
      context.read<AuthProvider>().prefs,
    );
    // Home refreshes when the workspace changes (the sync badge's bus): a
    // capture, a completed task, a new favorite lands without leaving the
    // page — the audit's N4 (sections were a snapshot of app-boot).
    _storeSub = StoreChangeBus.instance.changes.listen((_) {
      _storeDebounce?.cancel();
      _storeDebounce = Timer(const Duration(milliseconds: 300), _loadHome);
    });
    _actions = NodeActions(
      isFavorite: (node) => _favoriteUuids.contains(node.uuid),
      onFavoriteChanged: (node, favorite) {
        setState(() {
          if (favorite) {
            _favoriteUuids.add(node.uuid);
          } else {
            _favoriteUuids.remove(node.uuid);
          }
        });
      },
      onReload: _loadHome,
      onOpened: (node) => _localRecents.recordOpen(node.uuid),
    );
    _loadHome();
  }

  @override
  void dispose() {
    _storeSub?.cancel();
    _storeDebounce?.cancel();
    super.dispose();
  }

  /// Best-effort wrapper: a failed fetch degrades to an empty section instead
  /// of failing the other sections.
  Future<List<Node>> _guard(Future<List<Node>> future) =>
      future.catchError((_) => <Node>[]);

  Future<void> _loadHome() async {
    if (_loadingHome) {
      _homeReloadQueued = true;
      return;
    }
    _loadingHome = true;
    try {
      final auth = context.read<AuthProvider>();
      if (auth.dio == null) return;
      final repo = NodeRepository(dio: auth.dio!, syncService: auth.syncService);

      // Today resolves quietly: the row only appears once the daily note is
      // known, with no spinner chrome of its own.
      final Future<Node?> today = repo
          .getOrCreateDailyJournal(DateTime.now())
          .then<Node?>((journal) => journal)
          .catchError((_) => null);
      final now = DateTime.now();
      final todayStart = DateTime(now.year, now.month, now.day);
      final results = await Future.wait([
        today,
        _guard(repo.fetchFavorites(limit: 5)),
        _guard(repo.fetchRecentPages(limit: 8)),
        _guard(repo.fetchInboxContent().then((content) => content.node.children)),
        repo
            .fetchFavoriteUuids()
            .then((uuids) => uuids.toSet())
            .catchError((_) => <String>{}),
        // The Tasks hub's Today segment, verbatim — Home's agenda and the hub
        // can never disagree about what "today" means.
        _guard(repo.searchWithFilters(SearchFilters(
          nodeType: SearchKind.task,
          taskState: TaskState.open,
          dateFrom: todayStart,
          dateTo: todayStart,
          limit: 50,
        ))),
        // Today's dated items (the event family's eventDate) — the agenda's
        // schedule row beside the task list.
        _guard(repo.fetchNodesWithPropertyDateOn(
          SystemPropertyUuids.eventDate,
          todayStart,
        )),
      ]);
      if (!mounted) return;

      // Local recents (device-side opens) merge ahead of the server list: the
      // server's recents order by write_date, which an open does not change.
      var recents = results[2] as List<Node>;
      final localUuids = _localRecents.uuids;
      if (localUuids.isNotEmpty) {
        try {
          final localNodes = await repo.fetchNodesByUuids(localUuids);
          final byUuid = {for (final n in localNodes) n.uuid: n};
          final local = <Node>[
            for (final uuid in localUuids)
              if (byUuid[uuid] != null &&
                  !byUuid[uuid]!.isArchived &&
                  !byUuid[uuid]!.isDeleted)
                byUuid[uuid]!,
          ];
          if (local.isNotEmpty) {
            final seen = local.map((n) => n.uuid).toSet();
            recents = [
              ...local,
              ...recents.where((n) => !seen.contains(n.uuid)),
            ];
          }
        } catch (_) {
          // Local recents are a convenience; the server list still renders.
        }
      }
      if (!mounted) return;

      final journal = results[0] as Node?;
      setState(() {
        _todayJournal = journal;
        _todayPeek = null;
        _favorites = results[1] as List<Node>;
        _recents = recents;
        _inbox = results[3] as List<Node>;
        _favoriteUuids = results[4] as Set<String>;
        _todayTasks = results[5] as List<Node>;
        _todayDated = [...(results[6] as List<Node>)]
          ..sort((a, b) => a.displayName.compareTo(b.displayName));
        _initialized = true;
      });
      if (journal != null) unawaited(_loadTodayPeek(journal.uuid));
    } finally {
      _loadingHome = false;
      if (_homeReloadQueued) {
        _homeReloadQueued = false;
        if (mounted) unawaited(_loadHome());
      }
    }
  }

  /// Loads the daily note's body preview (its child blocks' text). Quiet and
  /// unawaited: the Today row already renders; the peek fades in when ready.
  Future<void> _loadTodayPeek(String uuid) async {
    try {
      final auth = context.read<AuthProvider>();
      if (auth.dio == null) return;
      final repo = NodeRepository(dio: auth.dio!, syncService: auth.syncService);
      final content = await repo.fetchPageContent(uuid);
      if (!mounted || _todayJournal?.uuid != uuid) return;
      final peek = composeTodayPeek(content.node.children);
      if (peek.isNotEmpty) setState(() => _todayPeek = peek);
    } catch (_) {
      // The peek is a convenience; its absence keeps the row quiet.
    }
  }

  /// Pull-to-refresh: push the outbox and catch up with the relay first, then
  /// reload. Sync failures degrade silently — the indicator settles and Home
  /// shows whatever data loaded.
  Future<void> _refresh() async {
    try {
      final sync = context.read<AuthProvider>().syncService;
      if (sync != null) {
        // syncCycle runs push and pull independently — push failure never skips pull.
        await sync.syncCycle();
      }
    } catch (_) {}
    await _loadHome();
  }

  @override
  Widget build(BuildContext context) {
    final settings = context.watch<SettingsProvider>();

    return Scaffold(
      // Home has no AppBar; SafeArea keeps the first section below the
      // status-bar inset (maintainBottomViewPadding preserves the nav-bar
      // padding the ListView already accounts for).
      body: SafeArea(
        maintainBottomViewPadding: true,
        child: RefreshIndicator(
          onRefresh: _refresh,
          child: AnimatedSwitcher(
            duration: const Duration(milliseconds: 200),
            child: _initialized
                ? _buildContent(settings.dateFormat)
                : const CardListSkeleton(key: ValueKey('home-loading')),
          ),
        ),
      ),
    );
  }

  Widget _buildContent(String dateFormat) {
    final todayJournal = _todayJournal;
    final sections = <Widget>[
      _buildTodayAgenda(todayJournal),
      if (_favorites.isNotEmpty)
        _FavoritesChips(
          favorites: _favorites.take(8).toList(),
          dateFormat: dateFormat,
          onOpen: (node) => _actions.open(context, node),
          onActions: (node) => _actions.showActions(context, node),
        ),
      if (_recents.isNotEmpty)
        _buildSection(
          MdiIcons.clockOutline,
          'Recent',
          _recents.take(5).toList(),
          dateFormat,
        ),
      if (_inbox.isNotEmpty)
        _buildSection(
          MdiIcons.inboxOutline,
          _inbox.length == 1 ? 'Inbox · 1 item' : 'Inbox · ${_inbox.length} items',
          _inbox.take(3).toList(),
          dateFormat,
          trailing: _InboxOpenRow(onTap: _openInboxPage),
        ),
    ];

    if (sections.isEmpty) {
      return ListView(
        key: const ValueKey('home-empty'),
        padding: const EdgeInsets.all(20),
        children: [
          _buildHeader(),
          EmptyState(icon: MdiIcons.inboxOutline, title: 'Nothing here yet'),
        ],
      );
    }

    return ListView(
      key: const ValueKey('home-content'),
      padding: const EdgeInsets.all(20),
      children: [
        _buildHeader(),
        for (var i = 0; i < sections.length; i++) ...[
          if (i > 0) const SizedBox(height: 28),
          staggered(i, sections[i]),
        ],
      ],
    );
  }

  /// Quiet anchor at the top of the list (Home has no AppBar).
  Widget _buildHeader() {
    final menu = widget.onOpenMenu;
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: menu == null
          ? Text(
              'Home',
              style: Theme.of(context).textTheme.titleLarge,
            )
          : Row(
              children: [
                IconButton(
                  tooltip: 'Navigation menu',
                  onPressed: menu,
                  icon: Icon(MdiIcons.menu),
                  constraints: const BoxConstraints(minWidth: 48, minHeight: 48),
                  padding: EdgeInsets.zero,
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    'Home',
                    style: Theme.of(context).textTheme.titleLarge,
                  ),
                ),
              ],
            ),
    );
  }

  /// The Today agenda: the daily-note card (when the journal exists) plus
  /// today's tasks with inline completion — the ten-second morning surface.
  /// Always renders (the section is the page's anchor); an empty agenda says
  /// so honestly.
  Widget _buildTodayAgenda(Node? journal) {
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    final tasks = _todayTasks;
    return FleetCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (journal != null) ...[
            _buildTodayCard(journal),
            if (tasks.isNotEmpty || _todayDated.isNotEmpty)
              const Divider(height: 1),
          ],
          if (_todayDated.isNotEmpty) ...[
            for (final item in _todayDated.take(3))
              _TodayDatedRow(
                item: item,
                onTap: () => _actions.open(context, item),
              ),
          ],
          if (tasks.isNotEmpty) ...[
            for (final task in tasks.take(4))
              _TodayTaskRow(
                task: task,
                onToggle: () => _toggleTaskComplete(task),
              ),
            if (tasks.length > 4)
              InkWell(
                onTap: widget.onOpenTasks,
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(16, 4, 16, 8),
                  child: Row(
                    children: [
                      Text(
                        '${tasks.length - 4} more in Tasks',
                        style: theme.textTheme.bodySmall?.copyWith(
                          color: colors.primary,
                          fontWeight: FontWeight.w500,
                        ),
                      ),
                      Icon(
                        MdiIcons.chevronRight,
                        size: 14,
                        color: colors.primary,
                      ),
                    ],
                  ),
                ),
              ),
          ] else ...[
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 12, 16, 12),
              child: Row(
                children: [
                  Icon(
                    MdiIcons.checkCircleOutline,
                    size: 18,
                    color: colors.onSurfaceVariant,
                  ),
                  const SizedBox(width: 8),
                  Text(
                    'No tasks due today',
                    style: theme.textTheme.bodySmall?.copyWith(
                      color: colors.onSurfaceVariant,
                    ),
                  ),
                ],
              ),
            ),
          ],
        ],
      ),
    );
  }

  /// The inline completion write — the same service the Tasks hub rides, so
  /// Home's checkbox and the hub can never diverge.
  Future<void> _toggleTaskComplete(Node task) async {
    final auth = context.read<AuthProvider>();
    if (auth.dio == null) return;
    final repo = NodeRepository(dio: auth.dio!, syncService: auth.syncService);
    try {
      final service = const TaskCompletionService();
      final result = await service.toggle(repo, task.uuid);
      await service.reconcileReminders(repo, task, result.closed);
      if (!mounted) return;
      setState(() => _todayTasks =
          _todayTasks.where((t) => t.uuid != task.uuid).toList());
    } catch (_) {
      // Best-effort like every Home section: a failed toggle keeps the row.
      unawaited(_loadHome());
    }
  }

  /// Single quiet row opening today's daily note in the editor.
  Widget _buildTodayCard(Node journal) {
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    final peek = _todayPeek;
    final title = resolveNodeDisplayName(
      journal,
      dateFormat: context.read<SettingsProvider>().dateFormat,
    );
    return FleetCard(
      onTap: () => _actions.open(context, journal),
      child: ListTile(
        isThreeLine: peek != null,
        leading: Icon(MdiIcons.calendarOutline, color: colors.onSurfaceVariant),
        title: Text(DateFormat.yMMMMEEEEd().format(DateTime.now())),
        // Title and peek share a two-line budget so the row stays three
        // lines tall at most.
        subtitle: AnimatedSwitcher(
          duration: const Duration(milliseconds: 200),
          child: peek == null
              ? Text(title, key: const ValueKey('today-subtitle'))
              : Text.rich(
                  key: const ValueKey('today-subtitle-peek'),
                  TextSpan(
                    children: [
                      TextSpan(text: title),
                      TextSpan(
                        text: '\n$peek',
                        style: theme.textTheme.bodySmall?.copyWith(
                          color: colors.onSurfaceVariant,
                        ),
                      ),
                    ],
                  ),
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                ),
        ),
        trailing: Icon(MdiIcons.chevronRight, color: colors.onSurfaceVariant),
      ),
    );
  }

  Widget _buildSection(
    IconData icon,
    String label,
    List<Node> nodes,
    String dateFormat, {
    Widget? trailing,
  }) {
    return FleetCard(
      child: Column(
        children: [
          SectionHeader(icon: icon, label: label),
          const Divider(height: 1),
          NodeListView(
            nodes: nodes,
            onNodeTap: (node) => _actions.open(context, node),
            onNodeLongPress: (node) => _actions.showActions(context, node),
            shrinkWrap: true,
            favoriteUuids: _favoriteUuids,
            onFavoriteToggle: (node) => _actions.toggleFavorite(context, node),
            onArchive: (node) => _actions.archive(context, node),
            dateFormat: dateFormat,
            continuous: true,
          ),
          if (trailing != null) ...[
            const Divider(height: 1),
            trailing,
          ],
        ],
      ),
    );
  }

  Future<void> _openInboxPage() async {
    final auth = context.read<AuthProvider>();
    if (auth.dio == null) return;
    try {
      final repo = NodeRepository(dio: auth.dio!, syncService: auth.syncService);
      final inbox = await repo.fetchNode(SystemPageUuids.inbox);
      if (mounted) _actions.open(context, inbox);
    } catch (_) {
      // Best-effort like every Home section.
    }
  }
}

/// One task row inside the Today agenda: a leading checkbox (the inline
/// completion gesture), the title, and the due affordance — the same visual
/// register as the hub rows, trimmed for the glance surface.
class _TodayTaskRow extends StatelessWidget {
  const _TodayTaskRow({required this.task, required this.onToggle});

  final Node task;
  final VoidCallback onToggle;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    return InkWell(
      onTap: onToggle,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
        child: Row(
          children: [
            Icon(
              MdiIcons.checkboxBlankCircleOutline,
              size: 20,
              color: colors.onSurfaceVariant,
            ),
            const SizedBox(width: 10),
            Expanded(
              child: Text(
                task.displayName,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: theme.textTheme.bodyMedium,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// The Inbox section's trailing row: one tap opens the Inbox page itself
/// (the section previews the latest three; the row completes the loop).
class _InboxOpenRow extends StatelessWidget {
  const _InboxOpenRow({required this.onTap});

  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    return InkWell(
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 10, 16, 12),
        child: Row(
          children: [
            Text(
              'Open inbox',
              style: theme.textTheme.bodySmall?.copyWith(
                color: colors.primary,
                fontWeight: FontWeight.w500,
              ),
            ),
            const SizedBox(width: 4),
            Icon(
              MdiIcons.chevronRight,
              size: 14,
              color: colors.primary,
            ),
          ],
        ),
      ),
    );
  }
}


/// One dated item inside the Today agenda (a meeting/event carrying today's
/// eventDate): the time rides the trailing slot, the tap opens the node.
class _TodayDatedRow extends StatelessWidget {
  const _TodayDatedRow({required this.item, required this.onTap});

  final Node item;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    final raw = item.properties[SystemPropertyUuids.eventDate];
    final date = raw is String ? DateTime.tryParse(raw) : null;
    final time = date == null
        ? ''
        : DateFormat.Hm().format(date);
    return InkWell(
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
        child: Row(
          children: [
            Icon(
              MdiIcons.calendarClockOutline,
              size: 18,
              color: colors.onSurfaceVariant,
            ),
            const SizedBox(width: 10),
            Expanded(
              child: Text(
                item.displayName,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: theme.textTheme.bodyMedium,
              ),
            ),
            if (time.isNotEmpty)
              Text(
                time,
                style: theme.textTheme.labelSmall?.copyWith(
                  color: colors.onSurfaceVariant,
                  fontFeatures: const [FontFeature.tabularFigures()],
                ),
              ),
          ],
        ),
      ),
    );
  }
}

/// The Favorites section as a horizontal chip row (the parked follow-up):
/// one glance, no vertical cost, tap opens, long-press keeps the node
/// actions. Chips scroll when favorites outgrow the row.
class _FavoritesChips extends StatelessWidget {
  const _FavoritesChips({
    required this.favorites,
    required this.dateFormat,
    required this.onOpen,
    required this.onActions,
  });

  final List<Node> favorites;
  final String dateFormat;
  final ValueChanged<Node> onOpen;
  final ValueChanged<Node> onActions;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Padding(
          padding: const EdgeInsets.only(left: 4, bottom: 8),
          child: Row(
            children: [
              Icon(MdiIcons.star, size: 16, color: colors.primary),
              const SizedBox(width: 8),
              Text(
                'Favorites',
                style: theme.textTheme.titleSmall?.copyWith(
                  fontWeight: FontWeight.w600,
                ),
              ),
            ],
          ),
        ),
        SizedBox(
          height: 40,
          child: ListView.separated(
            scrollDirection: Axis.horizontal,
            itemCount: favorites.length,
            separatorBuilder: (_, _) => const SizedBox(width: 8),
            itemBuilder: (context, index) {
              final node = favorites[index];
              final icon = (node.icon?.isNotEmpty ?? false)
                  ? MdiIcons.bookmarkOutline
                  : MdiIcons.fileOutline;
              return GestureDetector(
                onLongPress: () => onActions(node),
                child: ActionChip(
                  avatar: Icon(icon, size: 14, color: colors.primary),
                  label: Text(
                    node.displayName,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                  onPressed: () => onOpen(node),
                ),
              );
            },
          ),
        ),
      ],
    );
  }
}
