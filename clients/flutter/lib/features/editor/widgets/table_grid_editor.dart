import 'dart:math' as math;

import 'package:flutter/services.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../../domain/services/table_grid.dart';
import 'block_tree_editor.dart';

enum TableStructureAction { addRow, addColumn, deleteRow, deleteColumn }

class TableGridEditor extends StatefulWidget {
  const TableGridEditor({
    super.key,
    required this.table,
    required this.focusedNode,
    required this.onFocus,
    required this.onContentChanged,
    required this.focusNodeFor,
    required this.keyFor,
    required this.onEditorKey,
    required this.readOnlyContentBuilder,
    this.onEnterSelection,
    this.onStructureAction,
  });

  final BlockNode table;
  final BlockNode? focusedNode;
  final ValueChanged<BlockNode> onFocus;
  final VoidCallback onContentChanged;
  final FocusNode Function(BlockNode node) focusNodeFor;
  final Key Function(BlockNode node) keyFor;
  final void Function(BlockNode node, KeyEvent event) onEditorKey;
  final Widget Function(BlockNode node) readOnlyContentBuilder;
  final ValueChanged<BlockNode>? onEnterSelection;
  final Future<void> Function(BlockNode table, TableStructureAction action)?
  onStructureAction;

  static Key cellKey(String nodeId) => ValueKey('table-cell-$nodeId');

  @override
  State<TableGridEditor> createState() => _TableGridEditorState();
}

class _TableGridEditorState extends State<TableGridEditor> {
  TableStructureAction? _pendingDeletion;
  bool _busy = false;

  Future<void> _run(TableStructureAction action) async {
    final callback = widget.onStructureAction;
    if (callback == null || _busy) return;
    HapticFeedback.lightImpact();
    setState(() {
      _busy = true;
      _pendingDeletion = null;
    });
    try {
      await callback(widget.table, action);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final rows = widget.table.children;
    final templateColumns = tableColumnCount(
      rows.map((row) => row.children.length),
    );
    final renderColumns = rows.fold<int>(
      templateColumns,
      (count, row) => math.max(count, row.children.length),
    );
    final hasCells = rows.any((row) => row.children.isNotEmpty);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        if (widget.onStructureAction != null)
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: Row(
              children: [
                _ToolbarButton(
                  icon: MdiIcons.tableRowPlusAfter,
                  label: 'Row',
                  tooltip: 'Add row',
                  onPressed: _busy
                      ? null
                      : () => _run(TableStructureAction.addRow),
                ),
                _ToolbarButton(
                  icon: MdiIcons.tableColumnPlusAfter,
                  label: 'Column',
                  tooltip: 'Add column',
                  onPressed: _busy
                      ? null
                      : () => _run(TableStructureAction.addColumn),
                ),
                _DeleteButton(
                  action: TableStructureAction.deleteRow,
                  pending: _pendingDeletion,
                  busy: _busy,
                  enabled: rows.isNotEmpty,
                  onRequest: (action) =>
                      setState(() => _pendingDeletion = action),
                  onCancel: () => setState(() => _pendingDeletion = null),
                  onConfirm: _run,
                ),
                _DeleteButton(
                  action: TableStructureAction.deleteColumn,
                  pending: _pendingDeletion,
                  busy: _busy,
                  enabled: hasCells,
                  onRequest: (action) =>
                      setState(() => _pendingDeletion = action),
                  onCancel: () => setState(() => _pendingDeletion = null),
                  onConfirm: _run,
                ),
              ],
            ),
          ),
        if (rows.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(top: 4, bottom: 4),
            child: LayoutBuilder(
              builder: (context, constraints) {
                final requiredWidth = renderColumns * 160.0;
                final width = constraints.hasBoundedWidth
                    ? math.max(constraints.maxWidth, requiredWidth)
                    : requiredWidth;
                final cellWidth = width / renderColumns;
                final border = BorderSide(
                  color: Theme.of(context).colorScheme.outlineVariant,
                );
                return SingleChildScrollView(
                  scrollDirection: Axis.horizontal,
                  child: Container(
                    width: width + 1,
                    decoration: BoxDecoration(
                      border: Border(top: border, left: border),
                    ),
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        for (
                          var rowIndex = 0;
                          rowIndex < rows.length;
                          rowIndex++
                        )
                          IntrinsicHeight(
                            child: Row(
                              crossAxisAlignment: CrossAxisAlignment.stretch,
                              children: [
                                for (
                                  var columnIndex = 0;
                                  columnIndex < renderColumns;
                                  columnIndex++
                                )
                                  _buildCellSlot(
                                    rows[rowIndex],
                                    rowIndex,
                                    columnIndex,
                                    cellWidth,
                                    border,
                                  ),
                              ],
                            ),
                          ),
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

  Widget _buildCellSlot(
    BlockNode row,
    int rowIndex,
    int columnIndex,
    double width,
    BorderSide border,
  ) {
    final hasCell = columnIndex < row.children.length;
    final cell = hasCell ? row.children[columnIndex] : null;
    final slot = Container(
      key: cell == null ? null : widget.keyFor(cell),
      width: width,
      constraints: const BoxConstraints(minHeight: 48),
      decoration: BoxDecoration(
        border: Border(right: border, bottom: border),
      ),
      child: cell == null
          ? const SizedBox.expand()
          : Semantics(
              label:
                  'Table cell row ${rowIndex + 1}, column ${columnIndex + 1}',
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                child: _buildCellTree(cell, {cell}),
              ),
            ),
    );
    return cell == null
        ? slot
        : KeyedSubtree(
            key: TableGridEditor.cellKey(cell.node.uuid),
            child: slot,
          );
  }

  Widget _buildCellTree(BlockNode cell, Set<BlockNode> path) {
    final isFocused = widget.focusedNode == cell;
    final Widget field;
    if (cell.node.isAsset || !isFocused) {
      field = SizedBox(
        width: double.infinity,
        child: GestureDetector(
          behavior: HitTestBehavior.translucent,
          onTap: () {
            widget.onFocus(cell);
            widget.focusNodeFor(cell).requestFocus();
          },
          onLongPress: widget.onEnterSelection == null
              ? null
              : () => widget.onEnterSelection!(cell),
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 40),
            child: Align(
              alignment: Alignment.centerLeft,
              child: widget.readOnlyContentBuilder(cell),
            ),
          ),
        ),
      );
    } else {
      field = Focus(
        canRequestFocus: false,
        skipTraversal: true,
        onKeyEvent: (focus, event) {
          widget.onEditorKey(cell, event);
          return KeyEventResult.handled;
        },
        child: TextField(
          focusNode: widget.focusNodeFor(cell),
          controller: cell.controller,
          maxLines: null,
          minLines: 1,
          keyboardType: TextInputType.multiline,
          textInputAction: TextInputAction.newline,
          decoration: const InputDecoration(
            hintText: 'Start writing...',
            border: InputBorder.none,
            contentPadding: EdgeInsets.symmetric(vertical: 10),
            isDense: true,
          ),
          onTap: () => widget.onFocus(cell),
          onChanged: (_) {
            if (widget.focusedNode != cell) widget.onFocus(cell);
            widget.onContentChanged();
          },
        ),
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        field,
        for (final child in cell.children)
          if (path.add(child))
            Padding(
              padding: const EdgeInsets.only(left: 8),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  _buildCellTree(child, {...path}),
                  if (child.node.isTable && !child.collapsed)
                    TableGridEditor(
                      table: child,
                      focusedNode: widget.focusedNode,
                      onFocus: widget.onFocus,
                      onContentChanged: widget.onContentChanged,
                      focusNodeFor: widget.focusNodeFor,
                      keyFor: widget.keyFor,
                      onEditorKey: widget.onEditorKey,
                      readOnlyContentBuilder: widget.readOnlyContentBuilder,
                      onEnterSelection: widget.onEnterSelection,
                      onStructureAction: widget.onStructureAction,
                    ),
                ],
              ),
            ),
      ],
    );
  }
}

class _ToolbarButton extends StatelessWidget {
  const _ToolbarButton({
    required this.icon,
    required this.label,
    required this.tooltip,
    required this.onPressed,
  });

  final IconData icon;
  final String label;
  final String tooltip;
  final VoidCallback? onPressed;

  @override
  Widget build(BuildContext context) {
    return TextButton.icon(
      onPressed: onPressed,
      icon: Icon(icon, size: 18),
      label: Text('+ $label'),
      style: TextButton.styleFrom(
        minimumSize: const Size(48, 48),
        tapTargetSize: MaterialTapTargetSize.padded,
      ),
    );
  }
}

class _DeleteButton extends StatelessWidget {
  const _DeleteButton({
    required this.action,
    required this.pending,
    required this.busy,
    required this.enabled,
    required this.onRequest,
    required this.onCancel,
    required this.onConfirm,
  });

  final TableStructureAction action;
  final TableStructureAction? pending;
  final bool busy;
  final bool enabled;
  final ValueChanged<TableStructureAction> onRequest;
  final VoidCallback onCancel;
  final ValueChanged<TableStructureAction> onConfirm;

  @override
  Widget build(BuildContext context) {
    final isRow = action == TableStructureAction.deleteRow;
    final target = isRow ? 'row' : 'column';
    if (pending == action) {
      return Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          IconButton(
            tooltip: 'Confirm delete $target',
            icon: const Icon(Icons.check),
            color: Theme.of(context).colorScheme.error,
            onPressed: busy ? null : () => onConfirm(action),
          ),
          IconButton(
            tooltip: 'Cancel',
            icon: const Icon(Icons.close),
            onPressed: busy ? null : onCancel,
          ),
        ],
      );
    }
    return TextButton.icon(
      onPressed: enabled && !busy ? () => onRequest(action) : null,
      icon: Icon(
        isRow ? MdiIcons.tableRowRemove : MdiIcons.tableColumnRemove,
        size: 18,
      ),
      label: Text('− ${isRow ? 'Row' : 'Column'}'),
      style: TextButton.styleFrom(
        minimumSize: const Size(48, 48),
        tapTargetSize: MaterialTapTargetSize.padded,
      ),
    );
  }
}
