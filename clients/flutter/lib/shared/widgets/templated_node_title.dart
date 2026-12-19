import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../../core/utils/node_display_name.dart';
import '../../data/models/node.dart';
import '../../data/repositories/node_repository.dart';
import '../../domain/services/display_template.dart';
import '../../features/auth/providers/auth_provider.dart';

/// Resolves reference chrome through class displayTemplate/citekey rules,
/// falling back to the node's ordinary content title while the read completes.
class TemplatedNodeTitle extends StatefulWidget {
  const TemplatedNodeTitle({
    super.key,
    required this.node,
    this.repository,
    this.resolver,
    this.style,
    this.maxLines,
    this.overflow,
    this.dateFormat,
    this.textAlign,
    this.softWrap,
  });

  final Node node;
  final NodeRepository? repository;
  final Future<String?> Function(Node node)? resolver;
  final TextStyle? style;
  final int? maxLines;
  final TextOverflow? overflow;
  final String? dateFormat;
  final TextAlign? textAlign;
  final bool? softWrap;

  @override
  State<TemplatedNodeTitle> createState() => _TemplatedNodeTitleState();
}

class _TemplatedNodeTitleState extends State<TemplatedNodeTitle> {
  NodeRepository? _repository;
  Future<String>? _title;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final repository = widget.resolver != null
        ? null
        : widget.repository ?? _repositoryFromContext();
    if (!identical(repository, _repository) || _title == null) {
      _repository = repository;
      _load();
    }
  }

  @override
  void didUpdateWidget(covariant TemplatedNodeTitle oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.node.uuid != widget.node.uuid ||
        oldWidget.node.name != widget.node.name ||
        oldWidget.node.classesUuid != widget.node.classesUuid ||
        oldWidget.repository != widget.repository ||
        oldWidget.resolver != widget.resolver) {
      _repository = widget.resolver != null
          ? null
          : widget.repository ?? _repositoryFromContext();
      _load();
    }
  }

  NodeRepository? _repositoryFromContext() {
    final auth = context.read<AuthProvider>();
    final dio = auth.dio;
    if (dio == null) return null;
    return NodeRepository(dio: dio, syncService: auth.syncService);
  }

  void _load() {
    final repository = _repository;
    if (widget.resolver == null && repository == null) return;
    final resolve = widget.resolver ?? repository!.templatedDisplayName;
    _title = resolve(widget.node).then(
      (resolved) =>
          resolved ??
          resolveNodeDisplayName(widget.node, dateFormat: widget.dateFormat),
    );
  }

  @override
  Widget build(BuildContext context) {
    final fallback = resolveNodeDisplayName(
      widget.node,
      dateFormat: widget.dateFormat,
    );
    return FutureBuilder<String>(
      future: _title,
      initialData: fallback,
      builder: (context, snapshot) => Text(
        snapshot.data ?? fallback,
        style: widget.style,
        maxLines: widget.maxLines,
        overflow: widget.overflow,
        textAlign: widget.textAlign,
        softWrap: widget.softWrap,
      ),
    );
  }
}
