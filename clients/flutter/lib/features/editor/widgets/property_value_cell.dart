import 'dart:async';
import 'dart:convert';

import 'package:material_ui/material_ui.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:flutter/services.dart';

import '../../../core/constants/system.dart';
import '../../../core/utils/date_uuid.dart';
import '../../../data/models/property.dart';
import '../../../shared/widgets/node_picker.dart';
import '../../../shared/widgets/repeat_editor.dart';

/// Displays and edits a property value.
class PropertyValueCell extends StatefulWidget {
  const PropertyValueCell({
    super.key,
    required this.property,
    required this.values,
    this.onChanged,
    this.onPickDate,
    this.readOnly = false,
    this.required = false,
    this.displayNameResolver,
    this.fromClass = false,
    this.onMenu,
    this.anchorDate,
  });

  final Property property;
  final List<dynamic> values;
  final ValueChanged<dynamic>? onChanged;
  final Future<String> Function(DateTime date)? onPickDate;
  final DateTime? anchorDate;

  /// Forces the cell into a non-editable, display-only state.
  final bool readOnly;

  /// Shows a required indicator next to the label (display-only; matches the web).
  final bool required;

  /// Resolves node ids/uuids referenced by relation, date, image and text
  /// properties into human-readable display names. Falls back to the raw value.
  final String? Function(dynamic value)? displayNameResolver;
  final bool fromClass;
  final VoidCallback? onMenu;

  @override
  State<PropertyValueCell> createState() => _PropertyValueCellState();
}

class _PropertyValueCellState extends State<PropertyValueCell> {
  final _textController = TextEditingController();
  Timer? _debounce;

  // date_range editing state
  DateTime? _rangeStart;
  DateTime? _rangeEnd;
  String _rangeGranularity = 'day';
  bool _rangeInitialized = false;

  @override
  void initState() {
    super.initState();
    _textController.text = _scalarValue().toString();
  }

  @override
  void didUpdateWidget(covariant PropertyValueCell oldWidget) {
    super.didUpdateWidget(oldWidget);
    final newValue = _scalarValue().toString();
    if (_textController.text != newValue) {
      _textController.text = newValue;
    }
    // Re-parse the date_range value when the widget is rebuilt with fresh values.
    if (oldWidget.values != widget.values) {
      _rangeInitialized = false;
    }
  }

  @override
  void dispose() {
    _debounce?.cancel();
    _textController.dispose();
    super.dispose();
  }

  dynamic _scalarValue() {
    if (widget.values.isEmpty) return '';
    final v = widget.values.first;
    if (v is Map<String, dynamic>) {
      return v['value'] ?? v['value_text'] ?? v.toString();
    }
    return v;
  }

  String? _relationTargetId() {
    if (widget.values.isEmpty) return null;
    final value = widget.values.first;
    if (value is String || value is int) return value.toString();
    if (value is Map<String, dynamic>) {
      return value['nodeId'] ??
          value['target_node_id'] ??
          value['target_id'] ??
          value['node_id'] ??
          value['uuid'];
    }
    return null;
  }

  String? _selectionOptionId(dynamic value) {
    if (value is String || value is int) return value.toString();
    if (value is Map<String, dynamic>) {
      final id =
          value['selection_line_uuid'] ??
          value['optionId'] ??
          value['selection_line_id'] ??
          value['id'];
      return id?.toString();
    }
    return null;
  }

  String? get _currentSelectionOptionId {
    if (widget.values.isEmpty) return null;
    final current = _selectionOptionId(widget.values.first);
    if (current == null) return null;
    for (final option in widget.property.options) {
      if (option.uuid == current || option.id.toString() == current) {
        return option.uuid;
      }
    }
    return current;
  }

  List<String> get _currentSelectionOptionIds {
    if (widget.values.isEmpty) return const [];
    final value = widget.values.first;
    final raw = value is List ? value : [value];
    return [for (final item in raw) ?_selectionOptionId(item)];
  }

  bool _boolValue() {
    if (widget.values.isEmpty) return false;
    final v = widget.values.first;
    if (v is bool) return v;
    if (v is String) return v.toLowerCase() == 'true';
    return false;
  }

  void _onChanged(dynamic value) {
    HapticFeedback.lightImpact();
    widget.onChanged?.call(value);
  }

  /// System schemas are read-only except Repeat, whose value is user-authored.
  bool get _isReadOnly =>
      widget.readOnly ||
      (widget.property.isReadOnly &&
          widget.property.uuid != SystemPropertyUuids.repeat);

  void _onTextChanged(String value) {
    _debounce?.cancel();
    _debounce = Timer(const Duration(milliseconds: 800), () {
      dynamic parsed = value;
      final type = widget.property.type;
      if (type == 'integer') {
        parsed = int.tryParse(value) ?? value;
      } else if (type == 'float' || type == 'number') {
        parsed = double.tryParse(value) ?? value;
      }
      _onChanged(parsed);
    });
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Flexible(
              child: Text(
                widget.property.name,
                style: Theme.of(context).textTheme.labelSmall?.copyWith(
                      color: colors.onSurfaceVariant,
                    ),
              ),
            ),
            if (widget.required)
              Text(
                ' *',
                style: Theme.of(context).textTheme.labelSmall?.copyWith(
                      color: colors.primary,
                      fontWeight: FontWeight.w600,
                    ),
              ),
            if (widget.fromClass)
              Text(
                ' · C',
                style: Theme.of(context).textTheme.labelSmall?.copyWith(
                  color: colors.onSurfaceVariant,
                ),
              ),
            if (widget.onMenu != null)
              IconButton(
                onPressed: widget.onMenu,
                tooltip: '${widget.property.name} actions',
                icon: Icon(MdiIcons.dotsVertical, size: 18),
              ),
          ],
        ),
        const SizedBox(height: 4),
        _buildEditor(context),
      ],
    );
  }

  Widget _buildEditor(BuildContext context) {
    if (widget.property.uuid == SystemPropertyUuids.repeat) {
      final raw = widget.values.isEmpty ? null : widget.values.first;
      final value = raw is String
          ? raw
          : raw is Map<String, dynamic>
          ? widget.displayNameResolver?.call(raw['nodeId'])
          : null;
      return RepeatEditor(
        value: value,
        anchorDate: widget.anchorDate,
        readOnly: _isReadOnly,
        onChanged: _onChanged,
      );
    }
    if (_isReadOnly) return _buildReadOnly(context);
    switch (widget.property.type) {
      case 'boolean':
        return Switch(
          value: _boolValue(),
          onChanged: (value) => _onChanged(value),
        );
      case 'select':
      case 'selection':
        return _buildSelectionDropdown();
      case 'multi_select':
        return _buildMultiSelection();
      case 'object':
      case 'asset':
      case 'node':
      case 'image':
        return _buildNodePicker();
      case 'date':
      case 'datetime':
        return _dateRangeMap().isEmpty
            ? _buildDatePicker()
            : _buildDateRange();
      case 'date_range':
        return _buildDateRange();
      case 'integer':
        return _buildTextField(
          keyboardType: TextInputType.number,
          inputFormatters: [FilteringTextInputFormatter.digitsOnly],
        );
      case 'float':
      case 'number':
        return _buildTextField(keyboardType: const TextInputType.numberWithOptions(decimal: true));
      case 'email':
        return _buildTextField(keyboardType: TextInputType.emailAddress);
      case 'text':
      default:
        return _buildTextField();
    }
  }

  Widget _buildTextField({
    TextInputType keyboardType = TextInputType.text,
    List<TextInputFormatter>? inputFormatters,
  }) {
    return TextField(
      controller: _textController,
      keyboardType: keyboardType,
      inputFormatters: inputFormatters,
      textInputAction: TextInputAction.done,
      decoration: const InputDecoration(
        isDense: true,
        contentPadding: EdgeInsets.symmetric(vertical: 8),
        border: UnderlineInputBorder(),
      ),
      onChanged: _onTextChanged,
      onSubmitted: (value) {
        _debounce?.cancel();
        _onTextChanged(value);
      },
    );
  }

  Widget _buildSelectionDropdown() {
    final options = widget.property.options;
    final current = _currentSelectionOptionId;
    final currentExists = options.any((option) => option.uuid == current);
    return DropdownButtonFormField<String>(
      initialValue: current,
      isDense: true,
      decoration: const InputDecoration(
        isDense: true,
        contentPadding: EdgeInsets.symmetric(vertical: 8),
        border: UnderlineInputBorder(),
      ),
      hint: const Text('Select…'),
      items: [
        if (current != null && !currentExists)
          DropdownMenuItem(
            value: current,
            enabled: false,
            child: const Text('Unavailable option'),
          ),
        ...options.map(
          (option) => DropdownMenuItem(
            value: option.uuid,
            child: Text(option.name),
          ),
        ),
      ],
      onChanged: (id) {
        if (id != null) _onChanged(id);
      },
    );
  }

  Widget _buildMultiSelection() {
    final selected = _currentSelectionOptionIds;
    return TextButton.icon(
      onPressed: () async {
        final next = await showModalBottomSheet<List<String>>(
          context: context,
          showDragHandle: true,
          builder: (sheetContext) {
            final current = selected.toSet();
            return StatefulBuilder(
              builder: (context, setSheetState) => SafeArea(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    ListTile(
                      title: Text(widget.property.name),
                      trailing: FilledButton(
                        onPressed: () => Navigator.of(sheetContext).pop(
                          current.toList()..sort(),
                        ),
                        child: const Text('Done'),
                      ),
                    ),
                    Flexible(
                      child: ListView(
                        shrinkWrap: true,
                        children: [
                          for (final option in widget.property.options)
                            CheckboxListTile(
                              value: current.contains(option.uuid),
                              title: Text(option.name),
                              onChanged: (checked) => setSheetState(() {
                                if (checked ?? false) {
                                  current.add(option.uuid);
                                } else {
                                  current.remove(option.uuid);
                                }
                              }),
                            ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            );
          },
        );
        if (next != null) _onChanged(next);
      },
      icon: Icon(MdiIcons.formatListChecks, size: 18),
      label: Text(
        selected.isEmpty
            ? 'Select options'
            : '${selected.length} selected',
      ),
      style: TextButton.styleFrom(
        padding: EdgeInsets.zero,
        alignment: Alignment.centerLeft,
      ),
    );
  }

  String _resolveDisplayName(dynamic value) {
    final resolved = widget.displayNameResolver?.call(value);
    if (resolved != null && resolved.isNotEmpty) return resolved;
    return value?.toString() ?? '';
  }

  Widget _buildNodePicker() {
    final currentId = _relationTargetId();
    return TextButton.icon(
      onPressed: () async {
        final node = await NodePicker.show(context, mode: NodePickerMode.any);
        if (node != null) _onChanged({'nodeId': node.uuid});
      },
      icon: Icon(MdiIcons.link, size: 18),
      label: Text(
        currentId == null
            ? 'Select node'
            : _resolveDisplayName(currentId),
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
      ),
      style: TextButton.styleFrom(
        padding: EdgeInsets.zero,
        alignment: Alignment.centerLeft,
      ),
    );
  }

  Widget _buildDatePicker() {
    final currentId = _relationTargetId();
    return TextButton.icon(
      onPressed: () async {
        final now = DateTime.now();
        final date = await showDatePicker(
          context: context,
          initialDate: now,
          firstDate: DateTime(2000),
          lastDate: DateTime(2100),
        );
        if (date == null) return;
        final nodeId = await widget.onPickDate?.call(date);
        if (nodeId != null) _onChanged({'nodeId': nodeId});
      },
      icon: Icon(MdiIcons.calendar, size: 18),
      label: Text(
        currentId == null
            ? 'Select date'
            : _resolveDisplayName(currentId),
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
      ),
      style: TextButton.styleFrom(
        padding: EdgeInsets.zero,
        alignment: Alignment.centerLeft,
      ),
    );
  }

  // === Read-only display ===

  Widget _buildReadOnly(BuildContext context) {
    final text = _displayText();
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 8),
      child: Text(
        text.isEmpty ? '—' : text,
        style: Theme.of(context).textTheme.bodyMedium,
      ),
    );
  }

  String _displayText() {
    switch (widget.property.type) {
      case 'boolean':
        return _boolValue() ? 'Yes' : 'No';
      case 'select':
      case 'selection':
        final id = _currentSelectionOptionId;
        if (id == null) return '';
        final match = widget.property.options.where(
          (option) => option.uuid == id,
        );
        return match.isNotEmpty ? match.first.name : id;
      case 'multi_select':
        final selected = _currentSelectionOptionIds.toSet();
        return widget.property.options
            .where((option) => selected.contains(option.uuid))
            .map((option) => option.name)
            .join(', ');
      case 'object':
      case 'asset':
      case 'node':
      case 'image':
        final id = _relationTargetId();
        return id == null ? '' : _resolveDisplayName(id);
      case 'date':
      case 'datetime':
        if (_dateRangeMap().isNotEmpty) return _formatDateRange();
        final id = _relationTargetId();
        return id == null ? '' : _resolveDisplayName(id);
      case 'date_range':
        return _formatDateRange();
      default:
        final v = _scalarValue();
        return v == null ? '' : _resolveDisplayName(v);
    }
  }

  // === date_range ===

  String _fmtDate(DateTime? d) => d == null
      ? '—'
      : '${d.year}-${d.month.toString().padLeft(2, '0')}-${d.day.toString().padLeft(2, '0')}';

  /// Parses the stored date_range value (JSON text) into start/end/granularity.
  Map<String, dynamic> _dateRangeMap() {
    if (widget.values.isEmpty) return {};
    final v = widget.values.first;
    dynamic raw;
    if (v is Map<String, dynamic>) {
      raw = v.containsKey('start') || v.containsKey('end')
          ? v
          : v['value'] ?? v['value_text'];
    } else {
      raw = v;
    }
    Map<String, dynamic>? parsed;
    if (raw is String && raw.isNotEmpty) {
      try {
        final decoded = jsonDecode(raw);
        if (decoded is Map<String, dynamic>) parsed = decoded;
      } catch (_) {
        // Not valid JSON — fall through to empty.
      }
    } else if (raw is Map<String, dynamic>) {
      parsed = raw;
    }
    if (parsed == null) return {};
    DateTime? dateOf(dynamic value) {
      final ref = value is Map<String, dynamic> ? value['nodeId'] : value;
      if (ref is! String) return null;
      return journalDateFromUuid(ref) ?? DateTime.tryParse(ref);
    }

    return {
      'start': dateOf(parsed['start']),
      'end': dateOf(parsed['end']),
      'granularity': parsed['granularity']?.toString(),
    };
  }

  String _formatDateRange() {
    final m = _dateRangeMap();
    final start = m['start'] as DateTime?;
    final end = m['end'] as DateTime?;
    if (start == null && end == null) return '';
    final gran = (m['granularity'] as String?) ?? 'day';
    return '${_fmtDate(start)} → ${_fmtDate(end)} ($gran)';
  }

  void _initRange() {
    if (_rangeInitialized) return;
    _rangeInitialized = true;
    final m = _dateRangeMap();
    _rangeStart = m['start'] as DateTime?;
    _rangeEnd = m['end'] as DateTime?;
    _rangeGranularity = (m['granularity'] as String?) ?? 'day';
  }

  Future<void> _emitRange() async {
    final start = _rangeStart;
    final end = _rangeEnd;
    if (start == null || end == null) return;
    final pickDate = widget.onPickDate;
    if (pickDate == null) return;
    final startId = await pickDate(start);
    final endId = await pickDate(end);
    if (startId.isEmpty || endId.isEmpty) return;
    _onChanged({
      'start': {'nodeId': startId},
      'end': {'nodeId': endId},
    });
  }

  Future<void> _pickRangeDate({required bool isStart}) async {
    final initial = (isStart ? _rangeStart : _rangeEnd) ?? DateTime.now();
    final date = await showDatePicker(
      context: context,
      initialDate: initial,
      firstDate: DateTime(2000),
      lastDate: DateTime(2100),
    );
    if (date == null) return;
    if (!mounted) return;
    setState(() {
      if (isStart) {
        _rangeStart = date;
      } else {
        _rangeEnd = date;
      }
    });
    _emitRange();
  }

  Widget _buildDateRange() {
    _initRange();
    return Wrap(
      spacing: 4,
      runSpacing: 4,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        TextButton.icon(
          onPressed: () => _pickRangeDate(isStart: true),
          icon: Icon(MdiIcons.calendar, size: 18),
          label: Text('From ${_fmtDate(_rangeStart)}'),
          style: TextButton.styleFrom(padding: EdgeInsets.zero),
        ),
        TextButton.icon(
          onPressed: () => _pickRangeDate(isStart: false),
          icon: Icon(MdiIcons.calendar, size: 18),
          label: Text('To ${_fmtDate(_rangeEnd)}'),
          style: TextButton.styleFrom(padding: EdgeInsets.zero),
        ),
        DropdownButton<String>(
          value: _rangeGranularity,
          isDense: true,
          underline: const SizedBox.shrink(),
          items: const [
            DropdownMenuItem(value: 'day', child: Text('Day')),
            DropdownMenuItem(value: 'month', child: Text('Month')),
            DropdownMenuItem(value: 'year', child: Text('Year')),
          ],
          onChanged: (g) {
            if (g == null) return;
            setState(() => _rangeGranularity = g);
            _emitRange();
          },
        ),
      ],
    );
  }
}
