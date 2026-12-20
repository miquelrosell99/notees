import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../../core/utils/node_display_name.dart';
import '../../../data/models/node.dart';
import '../../../data/repositories/node_repository.dart';
import 'page_context_section.dart';

List<Node> editorBodyChildren(Iterable<Node> children) =>
    children.where((node) => !node.isComment).toList();

class CommentsSection extends StatefulWidget {
  const CommentsSection({
    super.key,
    required this.nodeUuid,
    required this.repository,
    required this.comments,
    this.onOpenNode,
    this.onChanged,
  });

  final String nodeUuid;
  final NodeRepository repository;
  final List<Node> comments;
  final ValueChanged<String>? onOpenNode;
  final Future<void> Function()? onChanged;

  @override
  State<CommentsSection> createState() => _CommentsSectionState();
}

class _CommentThread {
  const _CommentThread(this.node, this.children);

  final Node node;
  final List<_CommentThread> children;
}

class _CommentsSectionState extends State<CommentsSection> {
  late List<Node> _comments = widget.comments;
  List<_CommentThread>? _threads;
  late bool _composing = _comments.isEmpty;
  bool _loading = false;
  String? _error;

  @override
  void didUpdateWidget(covariant CommentsSection oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (listEquals(
      oldWidget.comments.map((node) => node.uuid).toList(),
      widget.comments.map((node) => node.uuid).toList(),
    )) {
      return;
    }
    _comments = widget.comments;
    if (_threads != null) unawaited(_loadThreads());
  }

  Future<void> _loadThreads() async {
    if (_loading) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      Future<_CommentThread> readThread(Node node, Set<String> ancestry) async {
        if (!ancestry.add(node.uuid)) {
          return _CommentThread(node, const []);
        }
        final content = await widget.repository.fetchPageContent(node.uuid);
        final children = <_CommentThread>[];
        for (final child in content.node.children) {
          children.add(await readThread(child, ancestry));
        }
        ancestry.remove(node.uuid);
        return _CommentThread(content.node, children);
      }

      final threads = <_CommentThread>[];
      for (final comment in _comments) {
        threads.add(await readThread(comment, <String>{}));
      }
      if (!mounted) return;
      setState(() => _threads = threads);
    } catch (error) {
      if (mounted) setState(() => _error = error.toString());
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  void _onExpandedChanged(bool expanded) {
    if (expanded && _threads == null && _comments.isNotEmpty) {
      unawaited(_loadThreads());
    }
  }

  Future<void> _addComment(String parentUuid, String text) async {
    HapticFeedback.lightImpact();
    final created = await widget.repository.createComment(
      parentUuid: parentUuid,
      text: text,
    );
    if (!mounted) return;
    if (parentUuid == widget.nodeUuid) {
      setState(() {
        _comments = [..._comments, created];
        _composing = false;
      });
    }
    await widget.onChanged?.call();
    if (!mounted) return;
    await _loadThreads();
  }

  Future<void> _deleteComment(Node node) async {
    final label = resolveNodeDisplayName(node);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('Delete comment?'),
        content: Text('“$label” and its replies will move to trash.'),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text('Cancel'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: const Text('Delete'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    HapticFeedback.mediumImpact();
    try {
      await widget.repository.deleteComment(node.uuid);
      if (!mounted) return;
      setState(() {
        _comments = _comments
            .where((comment) => comment.uuid != node.uuid)
            .toList();
      });
      await widget.onChanged?.call();
      if (!mounted) return;
      await _loadThreads();
    } catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('Could not delete comment: $error')),
      );
    }
  }

  @override
  Widget build(BuildContext context) {
    final threads = _threads;
    return PageContextSection(
      title: 'Comments',
      icon: MdiIcons.commentOutline,
      count: _comments.length,
      initiallyExpanded: _comments.isEmpty,
      addTooltip: 'Add comment',
      onAdd: () => setState(() => _composing = true),
      onExpandedChanged: _onExpandedChanged,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (_composing) ...[
            _CommentComposer(
              key: ValueKey('comment-composer-${widget.nodeUuid}'),
              placeholder: 'Add a comment…',
              onSubmit: (text) => _addComment(widget.nodeUuid, text),
              onCancel: _comments.isEmpty
                  ? null
                  : () => setState(() => _composing = false),
            ),
            const SizedBox(height: 8),
          ],
          if (_error != null)
            Text(
              'Could not load comments: $_error',
              style: TextStyle(color: Theme.of(context).colorScheme.error),
            )
          else if (_loading && threads == null)
            const Padding(
              padding: EdgeInsets.all(16),
              child: Center(child: CircularProgressIndicator()),
            )
          else if (_comments.isEmpty)
            Text(
              'No comments yet. Start the conversation above.',
              style: Theme.of(context).textTheme.bodySmall?.copyWith(
                color: Theme.of(context).colorScheme.onSurfaceVariant,
              ),
            )
          else if (threads != null)
            ...threads.map(
              (thread) => _CommentThreadRow(
                thread: thread,
                depth: 0,
                onReply: _addComment,
                onDelete: _deleteComment,
                onOpenNode: widget.onOpenNode,
              ),
            ),
        ],
      ),
    );
  }
}

class _CommentThreadRow extends StatefulWidget {
  const _CommentThreadRow({
    required this.thread,
    required this.depth,
    required this.onReply,
    required this.onDelete,
    this.onOpenNode,
  });

  final _CommentThread thread;
  final int depth;
  final Future<void> Function(String parentUuid, String text) onReply;
  final Future<void> Function(Node node) onDelete;
  final ValueChanged<String>? onOpenNode;

  @override
  State<_CommentThreadRow> createState() => _CommentThreadRowState();
}

class _CommentThreadRowState extends State<_CommentThreadRow> {
  bool _replying = false;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final node = widget.thread.node;
    final label = resolveNodeDisplayName(node);
    final content = Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Expanded(
              child: InkWell(
                borderRadius: BorderRadius.circular(12),
                onTap: widget.onOpenNode == null
                    ? null
                    : () => widget.onOpenNode!(node.uuid),
                child: Padding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 8,
                    vertical: 12,
                  ),
                  child: Text(
                    label,
                    style: Theme.of(context).textTheme.bodyMedium,
                  ),
                ),
              ),
            ),
            IconButton(
              onPressed: () => setState(() => _replying = !_replying),
              tooltip: _replying ? 'Cancel reply to $label' : 'Reply to $label',
              icon: Icon(
                _replying ? MdiIcons.close : MdiIcons.replyOutline,
                size: 20,
                color: colors.onSurfaceVariant,
              ),
            ),
            IconButton(
              onPressed: () => widget.onDelete(node),
              tooltip: 'Delete comment $label',
              icon: Icon(
                MdiIcons.deleteOutline,
                size: 20,
                color: colors.onSurfaceVariant,
              ),
            ),
          ],
        ),
        if (_replying)
          Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: _CommentComposer(
              key: ValueKey('comment-composer-${node.uuid}'),
              placeholder: 'Reply…',
              onSubmit: (text) async {
                await widget.onReply(node.uuid, text);
                if (mounted) setState(() => _replying = false);
              },
              onCancel: () => setState(() => _replying = false),
            ),
          ),
        if (widget.thread.children.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(left: 12),
            child: Container(
              decoration: BoxDecoration(
                border: Border(left: BorderSide(color: colors.outlineVariant)),
              ),
              child: Column(
                children: widget.thread.children
                    .map(
                      (child) => _CommentThreadRow(
                        thread: child,
                        depth: widget.depth + 1,
                        onReply: widget.onReply,
                        onDelete: widget.onDelete,
                        onOpenNode: widget.onOpenNode,
                      ),
                    )
                    .toList(),
              ),
            ),
          ),
      ],
    );
    if (widget.depth == 0) return content;
    return Padding(padding: const EdgeInsets.only(left: 8), child: content);
  }
}

class _CommentComposer extends StatefulWidget {
  const _CommentComposer({
    super.key,
    required this.placeholder,
    required this.onSubmit,
    this.onCancel,
  });

  final String placeholder;
  final Future<void> Function(String text) onSubmit;
  final VoidCallback? onCancel;

  @override
  State<_CommentComposer> createState() => _CommentComposerState();
}

class _CommentComposerState extends State<_CommentComposer> {
  final _controller = TextEditingController();
  bool _submitting = false;
  String? _error;

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    final text = _controller.text.trim();
    if (text.isEmpty || _submitting) return;
    setState(() {
      _submitting = true;
      _error = null;
    });
    try {
      await widget.onSubmit(text);
      if (mounted) _controller.clear();
    } catch (error) {
      if (mounted) setState(() => _error = error.toString());
    } finally {
      if (mounted) setState(() => _submitting = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          crossAxisAlignment: CrossAxisAlignment.end,
          children: [
            Expanded(
              child: TextField(
                controller: _controller,
                autofocus: true,
                enabled: !_submitting,
                maxLines: 3,
                minLines: 1,
                textInputAction: TextInputAction.send,
                onChanged: (_) => setState(() => _error = null),
                onSubmitted: (_) => _submit(),
                decoration: InputDecoration(
                  labelText: widget.placeholder,
                  suffixIcon: widget.onCancel == null
                      ? null
                      : IconButton(
                          onPressed: widget.onCancel,
                          tooltip: 'Cancel comment',
                          icon: Icon(MdiIcons.close),
                        ),
                ),
              ),
            ),
            const SizedBox(width: 4),
            IconButton.filled(
              onPressed: _controller.text.trim().isEmpty || _submitting
                  ? null
                  : _submit,
              tooltip: 'Send comment',
              icon: _submitting
                  ? const SizedBox(
                      width: 18,
                      height: 18,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : Icon(MdiIcons.sendOutline, size: 20),
            ),
          ],
        ),
        if (_error != null)
          Padding(
            padding: const EdgeInsets.only(top: 4),
            child: Text(
              'Could not add the comment: $_error',
              style: TextStyle(color: Theme.of(context).colorScheme.error),
            ),
          ),
      ],
    );
  }
}
