import 'dart:async';

import 'package:flutter/services.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../../data/repositories/graph_repository.dart';
import '../../../domain/graph/graph_layout.dart';
import '../../../domain/graph/graph_model.dart';
import '../../../domain/services/store_change_bus.dart';
import '../../graph/widgets/graph_canvas.dart';
import 'page_context_section.dart';

typedef LocalTopologyLoader =
    Future<GraphTopology> Function(String anchorId, int depth);

class LocalGraphSection extends StatefulWidget {
  const LocalGraphSection({
    super.key,
    required this.nodeUuid,
    required this.repository,
    required this.onOpenNode,
    this.topologyLoader,
    this.storeChanges,
  });

  final String nodeUuid;
  final GraphRepository repository;
  final ValueChanged<String> onOpenNode;
  final LocalTopologyLoader? topologyLoader;
  final Stream<void>? storeChanges;

  @override
  State<LocalGraphSection> createState() => _LocalGraphSectionState();
}

class _LocalGraphSectionState extends State<LocalGraphSection> {
  int _depth = 2;
  bool _expanded = false;
  bool _loading = false;
  int _generation = 0;
  GraphTopology? _topology;
  Map<String, GraphPoint> _layout = const {};
  String? _error;
  StreamSubscription<void>? _storeSubscription;
  Timer? _reloadTimer;

  @override
  void initState() {
    super.initState();
    _storeSubscription =
        (widget.storeChanges ?? StoreChangeBus.instance.changes).listen(
          (_) => _scheduleReload(),
        );
  }

  @override
  void dispose() {
    _reloadTimer?.cancel();
    unawaited(_storeSubscription?.cancel());
    super.dispose();
  }

  Future<void> _load() async {
    final generation = ++_generation;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final loader =
          widget.topologyLoader ??
          (anchorId, depth) =>
              widget.repository.loadLocalTopology(anchorId, depth: depth);
      final topology = await loader(widget.nodeUuid, _depth);
      if (!mounted || generation != _generation) return;
      setState(() {
        _topology = topology;
        _layout = computeForceLayout(topology);
      });
    } catch (error) {
      if (mounted && generation == _generation) {
        setState(() => _error = error.toString());
      }
    } finally {
      if (mounted && generation == _generation) {
        setState(() => _loading = false);
      }
    }
  }

  void _onExpandedChanged(bool expanded) {
    _expanded = expanded;
    if (!expanded) {
      _reloadTimer?.cancel();
      return;
    }
    if (_topology == null && !_loading) unawaited(_load());
  }

  void _scheduleReload() {
    if (!_expanded || _topology == null) return;
    _reloadTimer?.cancel();
    _reloadTimer = Timer(const Duration(milliseconds: 250), () {
      if (_expanded && mounted) unawaited(_load());
    });
  }

  @override
  Widget build(BuildContext context) {
    return PageContextSection(
      title: 'Local graph',
      icon: MdiIcons.graphOutline,
      onExpandedChanged: _onExpandedChanged,
      child: _buildBody(),
    );
  }

  Widget _buildBody() {
    final colors = Theme.of(context).colorScheme;
    final topology = _topology;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            Text('Depth', style: Theme.of(context).textTheme.labelLarge),
            Expanded(
              child: Semantics(
                label: 'Neighborhood depth',
                value: '$_depth',
                child: Slider(
                  value: _depth.toDouble(),
                  min: 1,
                  max: 3,
                  divisions: 2,
                  label: '$_depth',
                  onChanged: (value) {
                    setState(() => _depth = value.round());
                    unawaited(_load());
                  },
                ),
              ),
            ),
            Text('$_depth', style: Theme.of(context).textTheme.labelLarge),
          ],
        ),
        if (topology != null)
          Text(
            '${topology.nodes.length} nodes · ${topology.edges.length} edges',
            style: Theme.of(
              context,
            ).textTheme.labelMedium?.copyWith(color: colors.onSurfaceVariant),
          ),
        const SizedBox(height: 8),
        if (_error != null)
          Column(
            children: [
              Text(
                'Could not load the local graph: $_error',
                style: TextStyle(color: colors.error),
              ),
              TextButton.icon(
                onPressed: _load,
                icon: Icon(MdiIcons.refresh),
                label: const Text('Try again'),
              ),
            ],
          )
        else if (_loading && topology == null)
          const SizedBox(
            height: 180,
            child: Center(child: CircularProgressIndicator()),
          )
        else if (topology == null)
          const SizedBox(height: 180)
        else if (topology.edges.isEmpty)
          SizedBox(
            height: 180,
            child: Center(
              child: Padding(
                padding: const EdgeInsets.all(16),
                child: Column(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    Icon(MdiIcons.graphOutline, color: colors.onSurfaceVariant),
                    const SizedBox(height: 8),
                    Text(
                      'No connected nodes within $_depth ${_depth == 1 ? 'level' : 'levels'}',
                      textAlign: TextAlign.center,
                      style: Theme.of(context).textTheme.titleSmall,
                    ),
                    const SizedBox(height: 4),
                    Text(
                      'Try increasing the depth to see more connections.',
                      textAlign: TextAlign.center,
                      style: Theme.of(context).textTheme.bodySmall?.copyWith(
                        color: colors.onSurfaceVariant,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          )
        else
          SizedBox(
            height: 300,
            child: GraphCanvas(
              topology: topology,
              layout: _layout,
              fitScale: 0.65,
              colorFor: (_) => null,
              onNodeTap: (nodeId) {
                HapticFeedback.lightImpact();
                widget.onOpenNode(nodeId);
              },
            ),
          ),
      ],
    );
  }
}
