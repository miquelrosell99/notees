import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../../../core/routing/router.dart';
import '../../../data/repositories/node_repository.dart';
import '../../../domain/services/agenda_service.dart';
import '../../../shared/widgets/empty_state.dart';
import '../../../shared/widgets/fleet_card.dart';
import '../../auth/providers/auth_provider.dart';

enum CalendarSpan { day, week, month, year }

typedef CalendarLoader =
    Future<List<AgendaDay>> Function(DateTime from, DateTime to);

class OccurrenceCalendarScreen extends StatefulWidget {
  const OccurrenceCalendarScreen({super.key, this.loader});

  final CalendarLoader? loader;

  @override
  State<OccurrenceCalendarScreen> createState() =>
      _OccurrenceCalendarScreenState();
}

class _OccurrenceCalendarScreenState extends State<OccurrenceCalendarScreen> {
  var _span = CalendarSpan.month;
  var _focused = DateTime.now();
  List<AgendaDay> _days = const [];
  var _loading = true;
  Object? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  ({DateTime from, DateTime to}) get _range {
    final date = DateTime(_focused.year, _focused.month, _focused.day);
    return switch (_span) {
      CalendarSpan.day => (from: date, to: date),
      CalendarSpan.week => () {
        final from = date.subtract(Duration(days: date.weekday - 1));
        return (from: from, to: from.add(const Duration(days: 6)));
      }(),
      CalendarSpan.month => (
        from: DateTime(date.year, date.month),
        to: DateTime(date.year, date.month + 1, 0),
      ),
      CalendarSpan.year => (
        from: DateTime(date.year),
        to: DateTime(date.year, 12, 31),
      ),
    };
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final range = _range;
      final loader = widget.loader;
      final days = loader != null
          ? await loader(range.from, range.to)
          : await AgendaService(
              NodeRepository(
                dio: context.read<AuthProvider>().dio!,
                syncService: context.read<AuthProvider>().syncService,
              ),
            ).load(from: range.from, to: range.to);
      if (mounted) setState(() => _days = days);
    } catch (error) {
      if (mounted) setState(() => _error = error);
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  void _shift(int amount) {
    setState(() {
      _focused = switch (_span) {
        CalendarSpan.day => _focused.add(Duration(days: amount)),
        CalendarSpan.week => _focused.add(Duration(days: amount * 7)),
        CalendarSpan.month => DateTime(
          _focused.year,
          _focused.month + amount,
          _focused.day,
        ),
        CalendarSpan.year => DateTime(
          _focused.year + amount,
          _focused.month,
          _focused.day,
        ),
      };
    });
    _load();
  }

  void _today() {
    setState(() => _focused = DateTime.now());
    _load();
  }

  String get _title {
    final compact = MediaQuery.of(context).size.width < 600;
    return switch (_span) {
      CalendarSpan.day =>
        compact
            ? DateFormat('EEE, MMM d', 'en_US').format(_focused)
            : DateFormat('EEEE, MMMM d, y', 'en_US').format(_focused),
      CalendarSpan.week =>
        compact
            ? '${DateFormat('MMM d', 'en_US').format(_range.from)} – ${DateFormat('MMM d', 'en_US').format(_range.to)}'
            : '${DateFormat('MMM d', 'en_US').format(_range.from)} – ${DateFormat('MMM d, y', 'en_US').format(_range.to)}',
      CalendarSpan.month => DateFormat('MMMM y', 'en_US').format(_focused),
      CalendarSpan.year => '${_focused.year}',
    };
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: Text(_title),
        titleTextStyle: Theme.of(context).textTheme.titleMedium,
        actions: [
          TextButton(onPressed: _today, child: const Text('Today')),
          IconButton(
            onPressed: () => _shift(-1),
            tooltip: 'Previous',
            icon: Icon(MdiIcons.chevronLeft),
          ),
          IconButton(
            onPressed: () => _shift(1),
            tooltip: 'Next',
            icon: Icon(MdiIcons.chevronRight),
          ),
        ],
      ),
      body: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 4, 16, 12),
            child: SegmentedButton<CalendarSpan>(
              showSelectedIcon: false,
              segments: const [
                ButtonSegment(value: CalendarSpan.day, label: Text('Day')),
                ButtonSegment(value: CalendarSpan.week, label: Text('Week')),
                ButtonSegment(value: CalendarSpan.month, label: Text('Month')),
                ButtonSegment(value: CalendarSpan.year, label: Text('Year')),
              ],
              selected: {_span},
              onSelectionChanged: (selection) {
                setState(() => _span = selection.single);
                _load();
              },
            ),
          ),
          Expanded(child: _buildBody()),
        ],
      ),
    );
  }

  Widget _buildBody() {
    if (_loading) return const Center(child: CircularProgressIndicator());
    if (_error != null) {
      return Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            EmptyState(
              icon: MdiIcons.alertCircleOutline,
              title: 'Could not load calendar',
              subtitle: '$_error',
            ),
            FilledButton(onPressed: _load, child: const Text('Retry')),
          ],
        ),
      );
    }
    if (_days.isEmpty) {
      return EmptyState(
        icon: MdiIcons.calendarBlankOutline,
        title: 'No events in this period',
        subtitle: 'Events and scheduled tasks appear here.',
      );
    }
    return switch (_span) {
      CalendarSpan.day => _buildDay(),
      CalendarSpan.week => _buildWeek(),
      CalendarSpan.month => _buildMonth(),
      CalendarSpan.year => _buildYear(),
    };
  }

  Widget _buildDay() {
    final occurrences = _days.expand((day) => day.occurrences).toList();
    return ListView(
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 24),
      children: [
        Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 760),
            child: Column(
              children: [
                for (final occurrence in occurrences) _event(occurrence),
              ],
            ),
          ),
        ),
      ],
    );
  }

  Widget _buildWeek() {
    return ListView(
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 24),
      children: [
        Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 900),
            child: Column(children: [for (final day in _days) _dayCard(day)]),
          ),
        ),
      ],
    );
  }

  Widget _dayCard(AgendaDay day) {
    final date = DateTime.parse(day.iso);
    return FleetCard(
      key: ValueKey('calendar-week-${day.iso}'),
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            TextButton(
              onPressed: () {
                setState(() {
                  _focused = date;
                  _span = CalendarSpan.day;
                });
                _load();
              },
              child: Text(DateFormat('EEEE, MMM d', 'en_US').format(date)),
            ),
            for (final occurrence in day.occurrences) _event(occurrence),
          ],
        ),
      ),
    );
  }

  Widget _buildMonth() {
    final byDay = {for (final day in _days) day.iso: day};
    final first = DateTime(_focused.year, _focused.month);
    final last = DateTime(_focused.year, _focused.month + 1, 0);
    final start = first.subtract(Duration(days: first.weekday - 1));
    final cells = ((last.difference(start).inDays + 1) / 7).ceil() * 7;
    final today = DateFormat('yyyy-MM-dd').format(DateTime.now());
    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
          child: Row(
            children: ['M', 'T', 'W', 'T', 'F', 'S', 'S']
                .map(
                  (label) => Expanded(
                    child: Center(
                      child: Text(
                        label,
                        style: Theme.of(context).textTheme.labelSmall,
                      ),
                    ),
                  ),
                )
                .toList(),
          ),
        ),
        Expanded(
          child: GridView.builder(
            padding: const EdgeInsets.all(12),
            gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
              crossAxisCount: 7,
              childAspectRatio: 0.9,
            ),
            itemCount: cells,
            itemBuilder: (context, index) {
              final date = start.add(Duration(days: index));
              final iso = DateFormat('yyyy-MM-dd').format(date);
              final day = byDay[iso];
              final current = date.month == _focused.month;
              return _MonthCell(
                date: date,
                current: current,
                today: iso == today,
                occurrences: day?.occurrences.length ?? 0,
                onTap: () {
                  setState(() {
                    _focused = date;
                    _span = CalendarSpan.day;
                  });
                  _load();
                },
              );
            },
          ),
        ),
      ],
    );
  }

  Widget _buildYear() {
    final byMonth = <int, int>{};
    for (final day in _days) {
      final month = DateTime.parse(day.iso).month;
      byMonth[month] = (byMonth[month] ?? 0) + day.occurrences.length;
    }
    return GridView.count(
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 24),
      crossAxisCount: MediaQuery.of(context).size.width >= 900 ? 3 : 2,
      childAspectRatio: 1.7,
      crossAxisSpacing: 12,
      mainAxisSpacing: 12,
      children: [
        for (var month = 1; month <= 12; month++)
          FleetCard(
            key: ValueKey('calendar-year-$month'),
            onTap: () {
              setState(() {
                _focused = DateTime(_focused.year, month);
                _span = CalendarSpan.month;
              });
              _load();
            },
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    DateFormat('MMMM', 'en_US').format(DateTime(2024, month)),
                    style: Theme.of(context).textTheme.titleMedium,
                  ),
                  const SizedBox(height: 8),
                  Text('${byMonth[month] ?? 0} events'),
                ],
              ),
            ),
          ),
      ],
    );
  }

  Widget _event(AgendaOccurrence occurrence) {
    return Card(
      key: ValueKey('calendar-event-${occurrence.iso}-${occurrence.node.uuid}'),
      margin: const EdgeInsets.only(bottom: 6),
      child: ListTile(
        dense: true,
        title: Text(
          occurrence.node.displayName,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: TextStyle(
            decoration: occurrence.completed
                ? TextDecoration.lineThrough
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
        onTap: () => context.push('${Routes.editor}/${occurrence.node.uuid}'),
      ),
    );
  }
}

class _MonthCell extends StatelessWidget {
  const _MonthCell({
    required this.date,
    required this.current,
    required this.today,
    required this.occurrences,
    required this.onTap,
  });

  final DateTime date;
  final bool current;
  final bool today;
  final int occurrences;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return InkWell(
      key: ValueKey('calendar-day-${date.year}-${date.month}-${date.day}'),
      onTap: onTap,
      borderRadius: BorderRadius.circular(12),
      child: Container(
        margin: const EdgeInsets.all(2),
        decoration: BoxDecoration(
          color: today ? colors.primaryContainer : null,
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: colors.outlineVariant),
        ),
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            Text(
              '${date.day}',
              style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                color: current ? colors.onSurface : colors.onSurfaceVariant,
                fontWeight: today ? FontWeight.w700 : null,
              ),
            ),
            if (occurrences > 0) ...[
              const SizedBox(height: 4),
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
                decoration: BoxDecoration(
                  color: colors.secondaryContainer,
                  borderRadius: BorderRadius.circular(8),
                ),
                child: Text(
                  '$occurrences',
                  style: Theme.of(context).textTheme.labelSmall,
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}
