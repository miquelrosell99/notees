import 'dart:math' as math;

import 'package:flutter/services.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../core/utils/color_presets.dart';
import '../../data/models/node.dart';
import '../../data/models/property.dart';
import '../../domain/services/gantt_model.dart';

class NodeGanttView extends StatefulWidget {
  const NodeGanttView({
    super.key,
    required this.nodes,
    required this.onNodeTap,
    this.propertySchemas = const {},
    this.effectiveValues = const {},
  });

  final List<Node> nodes;
  final ValueChanged<Node> onNodeTap;
  final Map<String, Property> propertySchemas;
  final Map<String, Map<String, dynamic>> effectiveValues;

  @override
  State<NodeGanttView> createState() => _NodeGanttViewState();
}

class _NodeGanttViewState extends State<NodeGanttView> {
  String? _startPropertyId;
  String _endPropertyId = 'none';

  List<Property> get _dateProperties {
    final properties =
        widget.propertySchemas.values
            .where((schema) => schema.type == 'datetime')
            .toList()
          ..sort((a, b) => a.name.compareTo(b.name));
    return properties;
  }

  @override
  void didUpdateWidget(covariant NodeGanttView oldWidget) {
    super.didUpdateWidget(oldWidget);
    final properties = _dateProperties;
    if (_startPropertyId != null &&
        !properties.any((property) => property.uuid == _startPropertyId)) {
      _startPropertyId = null;
    }
    if (_endPropertyId != 'none' &&
        !properties.any((property) => property.uuid == _endPropertyId)) {
      _endPropertyId = 'none';
    }
  }

  dynamic _valueOf(Node node, String propertyId) {
    final effective = widget.effectiveValues[node.uuid];
    if (effective?.containsKey(propertyId) == true) {
      return effective![propertyId];
    }
    return node.properties[propertyId];
  }

  Widget _picker({
    required String keyPrefix,
    required String label,
    required String value,
    required List<({String value, String label})> options,
    required ValueChanged<String> onChanged,
  }) {
    return DropdownButtonFormField<String>(
      key: ValueKey(keyPrefix),
      initialValue: value,
      isExpanded: true,
      decoration: InputDecoration(
        labelText: label,
        border: const OutlineInputBorder(),
        isDense: true,
      ),
      items: [
        for (final option in options)
          DropdownMenuItem(
            value: option.value,
            child: Text(
              option.label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
          ),
      ],
      onChanged: (selected) {
        if (selected == null) return;
        HapticFeedback.selectionClick();
        onChanged(selected);
      },
    );
  }

  @override
  Widget build(BuildContext context) {
    final properties = _dateProperties;
    if (properties.isEmpty) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(
                MdiIcons.chartGantt,
                size: 40,
                color: Theme.of(context).colorScheme.onSurfaceVariant,
              ),
              const SizedBox(height: 12),
              const Text('No date property available.'),
            ],
          ),
        ),
      );
    }

    final startId = _startPropertyId ?? properties.first.uuid;
    final requestedEndId = _endPropertyId == 'none' ? null : _endPropertyId;
    final endId =
        requestedEndId != startId &&
            properties.any((property) => property.uuid == requestedEndId)
        ? requestedEndId
        : null;
    final nodeIndex = {for (final node in widget.nodes) node.uuid: node};
    final rows = [
      for (final node in widget.nodes)
        GanttInputRow(
          id: node.uuid,
          name: node.displayName.isEmpty ? node.uuid : node.displayName,
          color: node.color,
          start: ganttDateOf(_valueOf(node, startId), start: true),
          end: endId == null
              ? null
              : ganttDateOf(_valueOf(node, endId), start: false),
        ),
    ];
    final chart = buildGanttChart(rows);
    final window = chart.window;
    final startOptions = [
      for (final property in properties)
        (value: property.uuid, label: property.name),
    ];
    final endOptions = [
      (value: 'none', label: 'None'),
      for (final property in properties)
        if (property.uuid != startId)
          (value: property.uuid, label: property.name),
    ];

    return Column(
      children: [
        LayoutBuilder(
          builder: (context, constraints) {
            final controls = [
              _picker(
                keyPrefix: 'gantt-start',
                label: 'Start',
                value: startId,
                options: startOptions,
                onChanged: (value) => setState(() {
                  _startPropertyId = value;
                  if (_endPropertyId == value) _endPropertyId = 'none';
                }),
              ),
              if (properties.length >= 2)
                _picker(
                  keyPrefix: 'gantt-end',
                  label: 'End',
                  value: endId ?? 'none',
                  options: endOptions,
                  onChanged: (value) => setState(() => _endPropertyId = value),
                ),
            ];
            return Padding(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 4),
              child: constraints.maxWidth < 600
                  ? Column(
                      children: [
                        for (
                          var index = 0;
                          index < controls.length;
                          index++
                        ) ...[
                          if (index > 0) const SizedBox(height: 8),
                          controls[index],
                        ],
                      ],
                    )
                  : Row(
                      children: [
                        for (
                          var index = 0;
                          index < controls.length;
                          index++
                        ) ...[
                          if (index > 0) const SizedBox(width: 12),
                          Expanded(child: controls[index]),
                        ],
                      ],
                    ),
            );
          },
        ),
        Expanded(
          child: LayoutBuilder(
            builder: (context, constraints) {
              final nameWidth = constraints.maxWidth < 600 ? 128.0 : 180.0;
              final monthWidth = constraints.maxWidth < 600 ? 64.0 : 96.0;
              final timelineWidth = math.max(
                constraints.maxWidth - nameWidth,
                math.max(1, chart.ticks.length) * monthWidth,
              );
              final totalWidth = nameWidth + timelineWidth + 32;
              return SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                child: SizedBox(
                  width: totalWidth,
                  child: ListView(
                    key: const ValueKey('gantt-chart'),
                    padding: const EdgeInsets.fromLTRB(16, 8, 16, 16),
                    children: [
                      if (window != null)
                        _GanttAxis(
                          nameWidth: nameWidth,
                          timelineWidth: timelineWidth,
                          ticks: chart.ticks,
                          window: window,
                        ),
                      for (final bar in chart.bars)
                        _GanttRow(
                          key: ValueKey('gantt-row-${bar.id}'),
                          row: bar,
                          node: nodeIndex[bar.id]!,
                          onNodeTap: widget.onNodeTap,
                          nameWidth: nameWidth,
                          timelineWidth: timelineWidth,
                          window: window,
                        ),
                      if (chart.unscheduled.isNotEmpty) ...[
                        _GanttLaneHeader(
                          count: chart.unscheduled.length,
                          nameWidth: nameWidth,
                          timelineWidth: timelineWidth,
                        ),
                        for (final row in chart.unscheduled)
                          _GanttRow(
                            key: ValueKey('gantt-row-${row.id}'),
                            row: row,
                            node: nodeIndex[row.id]!,
                            onNodeTap: widget.onNodeTap,
                            nameWidth: nameWidth,
                            timelineWidth: timelineWidth,
                            window: null,
                          ),
                      ],
                    ],
                  ),
                ),
              );
            },
          ),
        ),
      ],
    );
  }
}

class _GanttAxis extends StatelessWidget {
  const _GanttAxis({
    required this.nameWidth,
    required this.timelineWidth,
    required this.ticks,
    required this.window,
  });

  final double nameWidth;
  final double timelineWidth;
  final List<DateTime> ticks;
  final ({DateTime from, DateTime to}) window;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final span = ganttDateOrdinal(window.to) - ganttDateOrdinal(window.from);
    final today = DateTime.now();
    final todayOffset =
        (ganttDateOrdinal(today) - ganttDateOrdinal(window.from)) / span;
    return SizedBox(
      height: 48,
      child: Row(
        children: [
          SizedBox(width: nameWidth),
          SizedBox(
            width: timelineWidth,
            child: Stack(
              clipBehavior: Clip.none,
              children: [
                for (final tick in ticks)
                  Positioned(
                    left:
                        (ganttDateOrdinal(tick) -
                                ganttDateOrdinal(window.from)) /
                            span *
                            timelineWidth +
                        8,
                    top: 14,
                    child: Text(
                      '${tick.year}/${tick.month.toString().padLeft(2, '0')}',
                      style: Theme.of(context).textTheme.labelMedium?.copyWith(
                        color: colors.onSurfaceVariant,
                      ),
                    ),
                  ),
                if (todayOffset >= 0 && todayOffset < 1)
                  Positioned(
                    left: todayOffset * timelineWidth,
                    top: 0,
                    bottom: 0,
                    child: VerticalDivider(
                      width: 1,
                      thickness: 1,
                      color: colors.primary,
                    ),
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _GanttLaneHeader extends StatelessWidget {
  const _GanttLaneHeader({
    required this.count,
    required this.nameWidth,
    required this.timelineWidth,
  });

  final int count;
  final double nameWidth;
  final double timelineWidth;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Container(
      height: 48,
      decoration: BoxDecoration(
        color: colors.surfaceContainerLow,
        border: Border(
          top: BorderSide(color: colors.outlineVariant),
          bottom: BorderSide(color: colors.outlineVariant),
        ),
      ),
      child: Row(
        children: [
          SizedBox(
            width: nameWidth,
            child: const Padding(
              padding: EdgeInsets.symmetric(horizontal: 12),
              child: Text(
                'Unscheduled',
                style: TextStyle(fontWeight: FontWeight.w600),
              ),
            ),
          ),
          SizedBox(
            width: timelineWidth,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 12),
              child: Text(
                '$count',
                style: TextStyle(color: colors.onSurfaceVariant),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _GanttRow extends StatelessWidget {
  const _GanttRow({
    super.key,
    required this.row,
    required this.node,
    required this.onNodeTap,
    required this.nameWidth,
    required this.timelineWidth,
    required this.window,
  });

  final GanttInputRow row;
  final Node node;
  final ValueChanged<Node> onNodeTap;
  final double nameWidth;
  final double timelineWidth;
  final ({DateTime from, DateTime to})? window;

  String get _dateLabel {
    final start = row.start;
    if (start == null) return 'Unscheduled';
    String format(DateTime date) =>
        '${date.year}/${date.month.toString().padLeft(2, '0')}/${date.day.toString().padLeft(2, '0')}';
    final end = row.end;
    return end == null ? format(start) : '${format(start)} – ${format(end)}';
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Container(
      height: 52,
      decoration: BoxDecoration(
        border: Border(bottom: BorderSide(color: colors.outlineVariant)),
      ),
      child: Row(
        children: [
          SizedBox(
            width: nameWidth,
            height: 48,
            child: Tooltip(
              message: row.name,
              child: InkWell(
                onTap: () {
                  HapticFeedback.lightImpact();
                  onNodeTap(node);
                },
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 12),
                  child: Align(
                    alignment: Alignment.centerLeft,
                    child: Text(
                      row.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                        fontWeight: FontWeight.w500,
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
          SizedBox(
            width: timelineWidth,
            child: window == null || row.start == null
                ? Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 12),
                    child: Text(
                      '—',
                      style: TextStyle(color: colors.onSurfaceVariant),
                    ),
                  )
                : LayoutBuilder(
                    builder: (context, constraints) {
                      final currentWindow = window!;
                      final span =
                          ganttDateOrdinal(currentWindow.to) -
                          ganttDateOrdinal(currentWindow.from);
                      final left =
                          (ganttDateOrdinal(row.start!) -
                              ganttDateOrdinal(currentWindow.from)) /
                          span *
                          constraints.maxWidth;
                      final end = row.end ?? row.start!;
                      final duration = math.max(
                        0,
                        ganttDateOrdinal(end) - ganttDateOrdinal(row.start!),
                      );
                      final visualWidth = row.end == null
                          ? 12.0
                          : math.max(
                              12.0,
                              duration / span * constraints.maxWidth,
                            );
                      final hitWidth = math.max(48.0, visualWidth);
                      final color =
                          ColorPresets.tryResolve(row.color) ?? colors.primary;
                      return Stack(
                        clipBehavior: Clip.none,
                        children: [
                          Positioned(
                            left: left,
                            top: 2,
                            width: hitWidth,
                            height: 48,
                            child: Tooltip(
                              message: '${row.name}\n$_dateLabel',
                              child: Material(
                                color: Colors.transparent,
                                child: InkWell(
                                  key: ValueKey('gantt-bar-${row.id}'),
                                  borderRadius: BorderRadius.circular(8),
                                  onTap: () {
                                    HapticFeedback.lightImpact();
                                    onNodeTap(node);
                                  },
                                  child: Center(
                                    child: Container(
                                      width: visualWidth,
                                      height: 28,
                                      decoration: BoxDecoration(
                                        color: color,
                                        borderRadius: BorderRadius.circular(8),
                                      ),
                                    ),
                                  ),
                                ),
                              ),
                            ),
                          ),
                        ],
                      );
                    },
                  ),
          ),
        ],
      ),
    );
  }
}
