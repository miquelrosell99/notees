import 'package:flutter/services.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../domain/services/recurrence_rr5.dart';

enum _RepeatEnd { never, count, until }

class RepeatEditor extends StatefulWidget {
  const RepeatEditor({
    super.key,
    required this.value,
    required this.anchorDate,
    required this.onChanged,
    this.readOnly = false,
  });

  final String? value;
  final DateTime? anchorDate;
  final ValueChanged<String?> onChanged;
  final bool readOnly;

  @override
  State<RepeatEditor> createState() => _RepeatEditorState();
}

class _RepeatEditorState extends State<RepeatEditor> {
  final _intervalController = TextEditingController(text: '1');
  final _monthDayController = TextEditingController(text: '1');
  final _countController = TextEditingController(text: '10');
  late RRule _rule;
  late _RepeatEnd _end;
  late bool _active;
  DateTime? _until;
  String? _issue;

  String? get _anchorIso =>
      widget.anchorDate == null ? null : recurrenceIsoDate(widget.anchorDate!);

  @override
  void initState() {
    super.initState();
    _rule = const RRule(frequency: RRuleFrequency.daily);
    _end = _RepeatEnd.never;
    _syncValue();
  }

  @override
  void didUpdateWidget(covariant RepeatEditor oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.value != widget.value) _syncValue();
  }

  @override
  void dispose() {
    _intervalController.dispose();
    _monthDayController.dispose();
    _countController.dispose();
    super.dispose();
  }

  void _syncValue() {
    final value = widget.value;
    _active = value != null && value.isNotEmpty;
    _rule = value == null || value.isEmpty
        ? const RRule(frequency: RRuleFrequency.daily)
        : RRule.parse(value);
    final anchor = widget.anchorDate ?? DateTime.utc(1970);
    _intervalController.text = _rule.interval.toString();
    _monthDayController.text = _rule.byMonthDays.isEmpty
        ? anchor.day.toString()
        : _rule.byMonthDays.join(',');
    _countController.text = (_rule.count ?? 10).toString();
    _end = _rule.count != null
        ? _RepeatEnd.count
        : _rule.until != null
        ? _RepeatEnd.until
        : _RepeatEnd.never;
    _until = _rule.until == null ? null : parseStoredDate(_rule.until!);
    _issue = null;
  }

  DateTime? parseStoredDate(String iso) {
    final parts = iso.split('-').map(int.parse).toList();
    return DateTime.utc(parts[0], parts[1], parts[2]);
  }

  bool get _enabled => _active;

  void _toggle(bool enabled) {
    if (widget.readOnly) return;
    HapticFeedback.selectionClick();
    if (!enabled) {
      setState(() {
        _active = false;
        _issue = null;
      });
      widget.onChanged(null);
      return;
    }
    final next = _ruleForAnchor(const RRule(frequency: RRuleFrequency.daily));
    setState(() {
      _active = true;
      _rule = next;
    });
    widget.onChanged(next.format());
  }

  RRule _ruleForAnchor(RRule rule) {
    final anchor = widget.anchorDate;
    if (anchor == null) return rule;
    if (rule.frequency == RRuleFrequency.weekly && rule.byWeekdays.isEmpty) {
      return rule.copyWith(byWeekdays: [anchor.weekday]);
    }
    if (rule.frequency == RRuleFrequency.monthly && rule.byMonthDays.isEmpty) {
      return rule.copyWith(byMonthDays: [anchor.day]);
    }
    return rule;
  }

  void _commit(RRule next, {_RepeatEnd? end, DateTime? until}) {
    final nextEnd = end ?? _end;
    final nextUntil = until ?? _until;
    next = _ruleForAnchor(next);
    if (next.frequency != RRuleFrequency.weekly) {
      next = next.copyWith(byWeekdays: const []);
    }
    if (next.frequency != RRuleFrequency.monthly) {
      next = next.copyWith(byMonthDays: const []);
    }
    next = switch (nextEnd) {
      _RepeatEnd.never => next.copyWith(clearCount: true, clearUntil: true),
      _RepeatEnd.count => next.copyWith(
        count: int.tryParse(_countController.text) ?? 0,
        clearUntil: true,
      ),
      _RepeatEnd.until => next.copyWith(
        until: nextUntil == null ? null : recurrenceIsoDate(nextUntil),
        clearCount: true,
      ),
    };
    final issue =
        next.validationIssue(_anchorIso) ??
        (nextEnd == _RepeatEnd.until && nextUntil == null
            ? 'Choose an end date.'
            : null);
    setState(() {
      _rule = next;
      _end = nextEnd;
      _until = nextUntil;
      _issue = issue;
    });
    if (issue == null) widget.onChanged(next.format());
  }

  Future<void> _pickUntil() async {
    final anchor = widget.anchorDate ?? DateTime.now();
    final picked = await showDatePicker(
      context: context,
      initialDate: _until ?? anchor,
      firstDate: DateTime(anchor.year, anchor.month, anchor.day),
      lastDate: DateTime(anchor.year + 100),
    );
    if (picked != null) _commit(_rule, until: picked);
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final noAnchor = widget.anchorDate == null;
    final disabled = widget.readOnly || noAnchor;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        SizedBox(
          height: 48,
          child: Row(
            children: [
              Icon(MdiIcons.repeat, size: 20, color: colors.onSurfaceVariant),
              const SizedBox(width: 12),
              Expanded(
                child: Text(
                  noAnchor ? 'Set a date first' : 'Repeat',
                  style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                    color: noAnchor ? colors.onSurfaceVariant : null,
                  ),
                ),
              ),
              Switch(
                key: const ValueKey('repeat-enabled'),
                value: _enabled,
                onChanged: disabled ? null : _toggle,
              ),
            ],
          ),
        ),
        if (_enabled) ...[
          const SizedBox(height: 8),
          Row(
            children: [
              const Text('Every'),
              const SizedBox(width: 12),
              SizedBox(
                width: 72,
                child: TextField(
                  key: const ValueKey('repeat-interval'),
                  controller: _intervalController,
                  enabled: !disabled,
                  keyboardType: TextInputType.number,
                  inputFormatters: [FilteringTextInputFormatter.digitsOnly],
                  decoration: const InputDecoration(isDense: true),
                  onChanged: (value) => _commit(
                    _rule.copyWith(interval: int.tryParse(value) ?? 0),
                  ),
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: DropdownButtonFormField<RRuleFrequency>(
                  key: const ValueKey('repeat-frequency'),
                  initialValue: _rule.frequency,
                  decoration: const InputDecoration(isDense: true),
                  items: const [
                    DropdownMenuItem(
                      value: RRuleFrequency.daily,
                      child: Text('days'),
                    ),
                    DropdownMenuItem(
                      value: RRuleFrequency.weekly,
                      child: Text('weeks'),
                    ),
                    DropdownMenuItem(
                      value: RRuleFrequency.monthly,
                      child: Text('months'),
                    ),
                    DropdownMenuItem(
                      value: RRuleFrequency.yearly,
                      child: Text('years'),
                    ),
                  ],
                  onChanged: disabled
                      ? null
                      : (frequency) {
                          if (frequency != null) {
                            _commit(_rule.copyWith(frequency: frequency));
                          }
                        },
                ),
              ),
            ],
          ),
          if (_rule.frequency == RRuleFrequency.weekly) ...[
            const SizedBox(height: 12),
            Wrap(
              spacing: 6,
              runSpacing: 6,
              children: [
                for (var day = DateTime.monday; day <= DateTime.sunday; day++)
                  FilterChip(
                    key: ValueKey('repeat-weekday-$day'),
                    label: Text(
                      const [
                        'Mon',
                        'Tue',
                        'Wed',
                        'Thu',
                        'Fri',
                        'Sat',
                        'Sun',
                      ][day - 1],
                    ),
                    selected: _rule.byWeekdays.contains(day),
                    onSelected: disabled
                        ? null
                        : (selected) {
                            final days = _rule.byWeekdays.toSet();
                            if (selected) {
                              days.add(day);
                            } else {
                              days.remove(day);
                            }
                            _commit(
                              _rule.copyWith(byWeekdays: days.toList()..sort()),
                            );
                          },
                  ),
              ],
            ),
          ],
          if (_rule.frequency == RRuleFrequency.monthly) ...[
            const SizedBox(height: 12),
            TextField(
              key: const ValueKey('repeat-month-days'),
              controller: _monthDayController,
              enabled: !disabled,
              keyboardType: TextInputType.number,
              decoration: const InputDecoration(
                labelText: 'Days of month',
                helperText: 'For example: 1,15',
              ),
              onChanged: (value) => _commit(
                _rule.copyWith(
                  byMonthDays: [
                    for (final part in value.split(','))
                      if (part.trim().isNotEmpty)
                        int.tryParse(part.trim()) ?? 0,
                  ],
                ),
              ),
            ),
          ],
          const SizedBox(height: 12),
          DropdownButtonFormField<_RepeatEnd>(
            key: const ValueKey('repeat-end'),
            initialValue: _end,
            decoration: const InputDecoration(labelText: 'Ends'),
            items: const [
              DropdownMenuItem(value: _RepeatEnd.never, child: Text('Never')),
              DropdownMenuItem(
                value: _RepeatEnd.count,
                child: Text('After occurrences'),
              ),
              DropdownMenuItem(
                value: _RepeatEnd.until,
                child: Text('On a date'),
              ),
            ],
            onChanged: disabled
                ? null
                : (end) {
                    if (end != null) _commit(_rule, end: end);
                  },
          ),
          if (_end == _RepeatEnd.count) ...[
            const SizedBox(height: 8),
            TextField(
              key: const ValueKey('repeat-count'),
              controller: _countController,
              enabled: !disabled,
              keyboardType: TextInputType.number,
              inputFormatters: [FilteringTextInputFormatter.digitsOnly],
              decoration: const InputDecoration(labelText: 'Occurrences'),
              onChanged: (value) => _commit(_rule),
            ),
          ],
          if (_end == _RepeatEnd.until) ...[
            const SizedBox(height: 4),
            TextButton.icon(
              key: const ValueKey('repeat-until'),
              onPressed: disabled ? null : _pickUntil,
              icon: Icon(MdiIcons.calendar, size: 18),
              label: Text(
                _until == null ? 'Choose end date' : recurrenceIsoDate(_until!),
              ),
            ),
          ],
          const SizedBox(height: 8),
          Text(
            _issue ?? _rule.summary(_anchorIso ?? '1970-01-01'),
            key: const ValueKey('repeat-summary'),
            style: Theme.of(context).textTheme.bodySmall?.copyWith(
              color: _issue == null ? colors.onSurfaceVariant : colors.error,
            ),
          ),
          TextButton(
            key: const ValueKey('repeat-clear'),
            onPressed: disabled ? null : () => _toggle(false),
            child: const Text('Does not repeat'),
          ),
        ],
      ],
    );
  }
}
