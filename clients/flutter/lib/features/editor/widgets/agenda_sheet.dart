import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../../../core/routing/router.dart';
import '../../../data/repositories/node_repository.dart';
import '../../../domain/services/agenda_service.dart';
import '../../../shared/widgets/empty_state.dart';
import '../../auth/providers/auth_provider.dart';

typedef AgendaLoader = Future<List<AgendaDay>> Function();

Future<void> showAgendaSheet(BuildContext context) async {
  final auth = context.read<AuthProvider>();
  if (auth.dio == null) return;
  final repo = NodeRepository(dio: auth.dio!, syncService: auth.syncService);
  final service = AgendaService(repo);
  await showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    showDragHandle: true,
    builder: (sheetContext) => FractionallySizedBox(
      heightFactor: 0.85,
      child: AgendaSheet(
        loader: () {
          final now = DateTime.now();
          return service.load(
            from: now,
            to: now.add(const Duration(days: 13)),
          );
        },
      ),
    ),
  );
}

class AgendaSheet extends StatefulWidget {
  const AgendaSheet({super.key, required this.loader});

  final AgendaLoader loader;

  @override
  State<AgendaSheet> createState() => _AgendaSheetState();
}

class _AgendaSheetState extends State<AgendaSheet> {
  List<AgendaDay> _days = const [];
  bool _loading = true;
  Object? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final days = await widget.loader();
      if (mounted) setState(() => _days = days);
    } catch (error) {
      if (mounted) setState(() => _error = error);
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final today = DateFormat('yyyy-MM-dd').format(DateTime.now());
    return SafeArea(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(20, 0, 20, 12),
            child: Text(
              'Next 14 days',
              style: Theme.of(context).textTheme.titleLarge,
            ),
          ),
          Expanded(
            child: _loading
                ? const Center(child: CircularProgressIndicator())
                : _error != null
                ? Center(
                    child: FilledButton.tonalIcon(
                      onPressed: _load,
                      icon: Icon(MdiIcons.refresh),
                      label: const Text('Retry'),
                    ),
                  )
                : _days.isEmpty
                ? EmptyState(
                    icon: MdiIcons.calendarBlankOutline,
                    title: 'No upcoming events',
                    subtitle: 'Events and scheduled tasks appear here.',
                  )
                : ListView(
                    key: const ValueKey('agenda-list'),
                    padding: const EdgeInsets.fromLTRB(20, 0, 20, 20),
                    children: [
                      for (final day in _days) ...[
                        _DayHeader(iso: day.iso, today: today),
                        for (final occurrence in day.occurrences)
                          Card(
                            key: ValueKey(
                              'agenda-${day.iso}-${occurrence.node.uuid}',
                            ),
                            margin: const EdgeInsets.only(bottom: 8),
                            child: ListTile(
                              title: Text(
                                occurrence.node.displayName,
                                style: TextStyle(
                                  decoration: occurrence.completed
                                      ? TextDecoration.lineThrough
                                      : null,
                                  color: occurrence.completed
                                      ? Theme.of(
                                          context,
                                        ).colorScheme.onSurfaceVariant
                                      : null,
                                ),
                              ),
                              subtitle: Text(
                                occurrence.time == null
                                    ? 'All day'
                                    : occurrence.endTime == null
                                    ? occurrence.time!
                                    : '${occurrence.time} – ${occurrence.endTime}',
                              ),
                              onTap: () {
                                Navigator.of(context).pop();
                                context.push(
                                  '${Routes.editor}/${occurrence.node.uuid}',
                                );
                              },
                            ),
                          ),
                      ],
                    ],
                  ),
          ),
        ],
      ),
    );
  }
}

class _DayHeader extends StatelessWidget {
  const _DayHeader({required this.iso, required this.today});

  final String iso;
  final String today;

  @override
  Widget build(BuildContext context) {
    final date = DateTime.parse(iso);
    final isToday = iso == today;
    final color = isToday
        ? Theme.of(context).colorScheme.primary
        : Theme.of(context).colorScheme.onSurfaceVariant;
    return Padding(
      padding: const EdgeInsets.fromLTRB(0, 12, 0, 8),
      child: Row(
        children: [
          SizedBox(
            width: 44,
            child: Text(
              '${date.day}',
              style: Theme.of(context).textTheme.headlineSmall?.copyWith(
                color: color,
                fontWeight: isToday ? FontWeight.w700 : FontWeight.w500,
              ),
            ),
          ),
          Text(
            DateFormat('MMM, EEE', 'en_US').format(date).toUpperCase(),
            style: Theme.of(context).textTheme.labelLarge?.copyWith(
              color: color,
              fontWeight: isToday ? FontWeight.w700 : FontWeight.w500,
            ),
          ),
        ],
      ),
    );
  }
}
