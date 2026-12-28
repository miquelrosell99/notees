import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import 'package:notees/data/models/node.dart';
import 'package:notees/domain/services/store_change_bus.dart';
import 'package:notees/features/editor/widgets/ast_rich_text.dart';
import '../services/peek_launcher.dart';
import '../services/peek_stack_controller.dart';

class PeekNodeBody extends StatefulWidget {
  const PeekNodeBody({super.key, required this.nodeUuid, this.storeChanges});

  final String nodeUuid;
  final Stream<void>? storeChanges;

  @override
  State<PeekNodeBody> createState() => _PeekNodeBodyState();
}

class _PeekNodeBodyState extends State<PeekNodeBody> {
  StreamSubscription<void>? _sub;
  Timer? _debounce;
  List<Node> _rows = const [];
  bool _loaded = false;
  int _generation = 0;

  @override
  void initState() {
    super.initState();
    _sub = (widget.storeChanges ?? StoreChangeBus.instance.changes).listen(
      (_) => _scheduleLoad(),
    );
    _load();
  }

  @override
  void didUpdateWidget(covariant PeekNodeBody oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.nodeUuid != widget.nodeUuid) {
      _rows = const [];
      _loaded = false;
      _load();
    } else if (oldWidget.storeChanges != widget.storeChanges) {
      _sub?.cancel();
      _sub = (widget.storeChanges ?? StoreChangeBus.instance.changes).listen(
        (_) => _scheduleLoad(),
      );
    }
  }

  void _scheduleLoad() {
    _debounce?.cancel();
    _debounce = Timer(const Duration(milliseconds: 120), _load);
  }

  Future<void> _load() async {
    final cache = context.read<PeekStackController>().cache;
    final generation = ++_generation;
    if (cache == null) return;
    try {
      final page = await cache.getPageContent(widget.nodeUuid);
      if (!mounted || generation != _generation) return;
      final flat = <Node>[];
      void visit(List<Node> children, int depth) {
        for (final child in children) {
          if (child.isDeleted || child.isArchived || child.isComment) continue;
          flat.add(child);
          if (depth < 8 && flat.length < 160) visit(child.children, depth + 1);
        }
      }

      visit(page.node.children, 0);
      setState(() {
        _rows = flat;
        _loaded = true;
      });
    } catch (_) {
      if (mounted && generation == _generation) setState(() => _loaded = true);
    }
  }

  @override
  void dispose() {
    _generation++;
    _debounce?.cancel();
    unawaited(_sub?.cancel());
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    if (!_loaded) {
      return const Padding(
        padding: EdgeInsets.symmetric(vertical: 12),
        child: Center(
          child: SizedBox(
            width: 18,
            height: 18,
            child: CircularProgressIndicator(strokeWidth: 2),
          ),
        ),
      );
    }
    if (_rows.isEmpty) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 8),
        child: Text(
          'No content yet',
          style: Theme.of(context).textTheme.bodySmall?.copyWith(
            color: Theme.of(context).colorScheme.onSurfaceVariant,
          ),
        ),
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        for (final node in _rows)
          Padding(
            padding: const EdgeInsets.only(bottom: 6),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  '•',
                  style: TextStyle(
                    color: Theme.of(context).colorScheme.onSurfaceVariant,
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: AstRichText(
                    source: node.name,
                    maxLines: 4,
                    overflow: TextOverflow.ellipsis,
                    style: Theme.of(context).textTheme.bodySmall,
                    onNodeLinkTap: (target) =>
                        unawaited(PeekLauncher.peek(context, target)),
                  ),
                ),
              ],
            ),
          ),
      ],
    );
  }
}
