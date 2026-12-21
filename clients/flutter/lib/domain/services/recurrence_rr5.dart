import '../../core/utils/date_uuid.dart';

const recurrenceWeekdays = <String>['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
const recurrenceMaxInterval = 999;
const recurrenceDefaultCap = 366;

enum RRuleFrequency { daily, weekly, monthly, yearly }

class RecurrenceParseException extends FormatException {
  const RecurrenceParseException(super.message);
}

class RRule {
  const RRule({
    required this.frequency,
    this.interval = 1,
    this.byWeekdays = const [],
    this.byMonthDays = const [],
    this.count,
    this.until,
  });

  final RRuleFrequency frequency;
  final int interval;
  final List<int> byWeekdays;
  final List<int> byMonthDays;
  final int? count;
  final String? until;

  RRule copyWith({
    RRuleFrequency? frequency,
    int? interval,
    List<int>? byWeekdays,
    List<int>? byMonthDays,
    int? count,
    String? until,
    bool clearCount = false,
    bool clearUntil = false,
  }) => RRule(
    frequency: frequency ?? this.frequency,
    interval: interval ?? this.interval,
    byWeekdays: byWeekdays ?? this.byWeekdays,
    byMonthDays: byMonthDays ?? this.byMonthDays,
    count: clearCount ? null : count ?? this.count,
    until: clearUntil ? null : until ?? this.until,
  );

  static RRule parse(Object? text) {
    if (text is! String) {
      throw const RecurrenceParseException(
        'invalid recurrence rule: expected an RRULE string',
      );
    }
    final trimmed = text.trim();
    if (!trimmed.startsWith('RRULE:')) {
      throw RecurrenceParseException(
        'invalid recurrence rule: ${jsonQuote(text)} (expected RRULE:FREQ=…)',
      );
    }
    final body = trimmed.substring(6);
    if (body.isEmpty) {
      throw const RecurrenceParseException(
        'invalid recurrence rule: FREQ required',
      );
    }
    const keyOrder = {
      'FREQ': 0,
      'INTERVAL': 1,
      'BYDAY': 2,
      'BYMONTHDAY': 3,
      'COUNT': 4,
      'UNTIL': 4,
    };
    RRuleFrequency? frequency;
    var interval = 1;
    var weekdays = <int>[];
    var monthDays = <int>[];
    int? count;
    String? until;
    var lastOrder = -1;
    for (final segment in body.split(';')) {
      final equals = segment.indexOf('=');
      if (equals <= 0) {
        throw RecurrenceParseException(
          'invalid recurrence rule: malformed segment ${jsonQuote(segment)}',
        );
      }
      final key = segment.substring(0, equals);
      final value = segment.substring(equals + 1);
      final order = keyOrder[key];
      if (order == null) {
        throw RecurrenceParseException(
          'invalid recurrence rule: unknown key ${jsonQuote(key)}',
        );
      }
      if (order <= lastOrder) {
        throw const RecurrenceParseException(
          'invalid recurrence rule: keys are out of canonical order',
        );
      }
      lastOrder = order;
      switch (key) {
        case 'FREQ':
          frequency = switch (value) {
            'DAILY' => RRuleFrequency.daily,
            'WEEKLY' => RRuleFrequency.weekly,
            'MONTHLY' => RRuleFrequency.monthly,
            'YEARLY' => RRuleFrequency.yearly,
            _ => throw RecurrenceParseException(
              'invalid recurrence rule: unknown FREQ ${jsonQuote(value)}',
            ),
          };
        case 'INTERVAL':
          interval = _boundedInteger(value, key, recurrenceMaxInterval);
        case 'BYDAY':
          if (value.isEmpty) {
            throw const RecurrenceParseException(
              'invalid recurrence rule: BYDAY must not be empty',
            );
          }
          weekdays = [
            for (final token in value.split(',')) _weekdayFromCode(token),
          ]..sort();
        case 'BYMONTHDAY':
          if (value.isEmpty) {
            throw const RecurrenceParseException(
              'invalid recurrence rule: BYMONTHDAY must not be empty',
            );
          }
          monthDays = [
            for (final token in value.split(','))
              _boundedInteger(token, key, 31),
          ]..sort();
        case 'COUNT':
          count = _boundedInteger(value, key, 0x7fffffffffffffff);
        case 'UNTIL':
          until = _parseUntil(value);
      }
    }
    if (frequency == null) {
      throw const RecurrenceParseException(
        'invalid recurrence rule: FREQ required, first',
      );
    }
    if (count != null && until != null) {
      throw const RecurrenceParseException(
        'invalid recurrence rule: COUNT and UNTIL are mutually exclusive',
      );
    }
    return RRule(
      frequency: frequency,
      interval: interval,
      byWeekdays: weekdays.toSet().toList()..sort(),
      byMonthDays: monthDays.toSet().toList()..sort(),
      count: count,
      until: until,
    );
  }

  String format() {
    if (count != null && until != null) {
      throw const RecurrenceParseException(
        'invalid recurrence rule: COUNT and UNTIL are mutually exclusive',
      );
    }
    if (interval < 1 || interval > recurrenceMaxInterval) {
      throw const RecurrenceParseException(
        'invalid recurrence rule: INTERVAL must be 1..999',
      );
    }
    final parts = ['FREQ=${frequency.name.toUpperCase()}'];
    if (interval != 1) parts.add('INTERVAL=$interval');
    if (byWeekdays.isNotEmpty) {
      final days = byWeekdays.toSet().toList()..sort();
      if (days.any((day) => day < 1 || day > 7)) {
        throw const RecurrenceParseException(
          'invalid recurrence rule: BYDAY must use DateTime weekdays',
        );
      }
      parts.add('BYDAY=${days.map(_weekdayCode).join(',')}');
    }
    if (byMonthDays.isNotEmpty) {
      final days = byMonthDays.toSet().toList()..sort();
      if (days.any((day) => day < 1 || day > 31)) {
        throw const RecurrenceParseException(
          'invalid recurrence rule: BYMONTHDAY must be 1..31',
        );
      }
      parts.add('BYMONTHDAY=${days.join(',')}');
    }
    if (count != null) {
      if (count! < 1) {
        throw const RecurrenceParseException(
          'invalid recurrence rule: COUNT must be positive',
        );
      }
      parts.add('COUNT=$count');
    } else if (until != null) {
      final date = _requiredIsoDate(until!, 'UNTIL');
      parts.add('UNTIL=${_iso(date).replaceAll('-', '')}');
    }
    return 'RRULE:${parts.join(';')}';
  }

  String summary(String anchorIso) {
    final anchor = _requiredIsoDate(anchorIso, 'anchor');
    final every = switch (frequency) {
      RRuleFrequency.daily => interval == 1 ? 'Daily' : 'Every $interval days',
      RRuleFrequency.weekly =>
        interval == 1 ? 'Weekly' : 'Every $interval weeks',
      RRuleFrequency.monthly =>
        interval == 1 ? 'Monthly' : 'Every $interval months',
      RRuleFrequency.yearly =>
        interval == 1 ? 'Yearly' : 'Every $interval years',
    };
    final base = switch (frequency) {
      RRuleFrequency.daily => every,
      RRuleFrequency.weekly =>
        '$every on ${(byWeekdays.isEmpty ? [anchor.weekday] : byWeekdays).map((day) => _weekdayShort(day)).join(', ')}',
      RRuleFrequency.monthly =>
        '$every on day ${(byMonthDays.isEmpty ? [anchor.day] : byMonthDays).join(', ')}',
      RRuleFrequency.yearly =>
        '$every on ${anchor.day} ${_monthShort(anchor.month)}',
    };
    if (count != null) {
      return '$base · ends after $count ${count == 1 ? 'occurrence' : 'occurrences'}';
    }
    if (until != null) {
      final end = _requiredIsoDate(until!, 'UNTIL');
      return '$base · ends ${end.day} ${_monthShort(end.month)} ${end.year}';
    }
    return base;
  }

  String? validationIssue(String? anchorIso) {
    if (interval < 1 || interval > recurrenceMaxInterval) {
      return 'Interval must be a whole number from 1 to 999.';
    }
    if (frequency == RRuleFrequency.weekly && byWeekdays.isEmpty) {
      return 'Pick at least one weekday.';
    }
    if (frequency == RRuleFrequency.monthly &&
        (byMonthDays.isEmpty ||
            byMonthDays.any((day) => day < 1 || day > 31))) {
      return 'Day of month must be from 1 to 31.';
    }
    if (count != null && until != null) {
      return 'Set either an occurrence count or an end date, not both.';
    }
    if (count != null && count! < 1) {
      return 'Occurrences must be at least 1.';
    }
    if (until != null) {
      final end = parseIsoDateStrict(until!);
      if (end == null) return 'End date is not a valid day.';
      if (anchorIso != null) {
        final anchor = parseIsoDateStrict(anchorIso);
        if (anchor != null && end.isBefore(anchor)) {
          return 'End date must be on or after $anchorIso.';
        }
      }
    }
    return null;
  }
}

class RRuleSeries {
  const RRuleSeries({
    required this.rule,
    required this.anchorIso,
    this.exdates = const [],
    this.until,
  });

  final RRule rule;
  final String anchorIso;
  final List<String> exdates;
  final String? until;
}

List<String> occurrenceIsosOf(
  RRuleSeries series,
  String fromIso,
  String toIso, {
  int cap = recurrenceDefaultCap,
}) {
  if (cap < 1) {
    throw ArgumentError.value(cap, 'cap', 'Expected a positive integer');
  }
  final anchor = _requiredIsoDate(series.anchorIso, 'anchor');
  final from = _requiredIsoDate(fromIso, 'window start');
  final to = _requiredIsoDate(toIso, 'window end');
  if (from.isAfter(to)) {
    throw ArgumentError('invalid recurrence window: $fromIso is after $toIso');
  }
  final bounds = [series.rule.until, series.until].whereType<String>().toList()
    ..sort();
  final bound = bounds.isEmpty ? null : _requiredIsoDate(bounds.first, 'UNTIL');
  if (bound != null && anchor.isAfter(bound)) return const [];
  final start = anchor.isAfter(from) ? anchor : from;
  if (start.isAfter(to)) return const [];
  final weekdays = series.rule.byWeekdays.isEmpty
      ? <int>[anchor.weekday]
      : series.rule.byWeekdays;
  final monthDays = series.rule.byMonthDays.isEmpty
      ? <int>[anchor.day]
      : series.rule.byMonthDays;
  final excluded = series.exdates.toSet();
  var seen = _generatedBefore(series.rule, weekdays, monthDays, anchor, start);
  final output = <String>[];
  var current = start;
  while (!current.isAfter(to) && output.length < cap) {
    if (bound != null && current.isAfter(bound)) break;
    if (_occursOn(series.rule, weekdays, monthDays, anchor, current)) {
      seen += 1;
      final count = series.rule.count;
      if (count != null && seen > count) break;
      final iso = _iso(current);
      if (!excluded.contains(iso)) output.add(iso);
    }
    current = current.add(const Duration(days: 1));
  }
  return output;
}

List<String> completedOccurrencesOf(Object? metadata) {
  return _dateListMetadata(metadata, 'completedOccurrences');
}

List<String> exdatesOf(Object? metadata) =>
    _dateListMetadata(metadata, 'exdates');

String? recurrenceUntilOf(Object? metadata) {
  if (metadata is! Map) return null;
  final raw = metadata['until'];
  if (raw == null) return null;
  if (raw is! String || parseIsoDateStrict(raw) == null) {
    throw const RecurrenceParseException(
      'invalid until: expected a YYYY-MM-DD date',
    );
  }
  return raw;
}

Map<String, dynamic> withCompletedOccurrence(
  Object? metadata,
  String iso,
  bool done,
) {
  _requiredIsoDate(iso, 'occurrence');
  final result = <String, dynamic>{
    if (metadata is Map)
      for (final entry in metadata.entries) entry.key.toString(): entry.value,
  };
  final current = completedOccurrencesOf(metadata);
  final next = done
      ? <String>{...current, iso}.toList()
      : current.where((day) => day != iso).toList();
  next.sort();
  if (next.isEmpty) {
    result.remove('completedOccurrences');
  } else {
    result['completedOccurrences'] = next;
  }
  return result;
}

Map<String, dynamic> withExdate(Object? metadata, String iso) {
  _requiredIsoDate(iso, 'exdate');
  final result = <String, dynamic>{
    if (metadata is Map)
      for (final entry in metadata.entries) entry.key.toString(): entry.value,
  };
  result['exdates'] = <String>{...exdatesOf(metadata), iso}.toList()..sort();
  return result;
}

Map<String, dynamic> withRecurrenceUntil(Object? metadata, String iso) {
  _requiredIsoDate(iso, 'until');
  final result = <String, dynamic>{
    if (metadata is Map)
      for (final entry in metadata.entries) entry.key.toString(): entry.value,
  };
  result['until'] = iso;
  return result;
}

String recurrenceIsoDate(DateTime date) =>
    _iso(DateTime.utc(date.year, date.month, date.day));

String weekdayOfIso(String iso) =>
    _weekdayCode(_requiredIsoDate(iso, 'day').weekday);

String jsonQuote(Object? value) => value is String ? '"$value"' : '$value';

int _boundedInteger(String value, String key, int max) {
  if (!RegExp(r'^\d+$').hasMatch(value)) {
    throw RecurrenceParseException(
      'invalid recurrence rule: $key must be a positive integer',
    );
  }
  final parsed = int.parse(value);
  if (parsed < 1 || parsed > max) {
    throw RecurrenceParseException(
      'invalid recurrence rule: $key must be 1..$max',
    );
  }
  return parsed;
}

int _weekdayFromCode(String code) {
  final index = recurrenceWeekdays.indexOf(code);
  if (index < 0) {
    throw RecurrenceParseException(
      'invalid recurrence rule: unknown BYDAY weekday ${jsonQuote(code)}',
    );
  }
  return index + 1;
}

String _weekdayCode(int weekday) => recurrenceWeekdays[weekday - 1];

String _weekdayShort(int weekday) =>
    const ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][weekday - 1];

String _monthShort(int month) => const [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
][month - 1];

String _parseUntil(String value) {
  final match = RegExp(r'^(\d{4})(\d{2})(\d{2})$').firstMatch(value);
  if (match == null) {
    throw const RecurrenceParseException(
      'invalid recurrence rule: UNTIL must be YYYYMMDD',
    );
  }
  final iso = '${match.group(1)}-${match.group(2)}-${match.group(3)}';
  return _iso(_requiredIsoDate(iso, 'UNTIL'));
}

DateTime _requiredIsoDate(String iso, String label) {
  final parsed = parseIsoDateStrict(iso);
  if (parsed == null) {
    throw RecurrenceParseException(
      'invalid $label: expected a real YYYY-MM-DD day',
    );
  }
  return parsed;
}

String _iso(DateTime date) =>
    '${date.year.toString().padLeft(4, '0')}-${date.month.toString().padLeft(2, '0')}-${date.day.toString().padLeft(2, '0')}';

List<String> _dateListMetadata(Object? metadata, String key) {
  if (metadata is! Map) return const [];
  final raw = metadata[key];
  if (raw == null) return const [];
  if (raw is! List) {
    throw RecurrenceParseException('invalid $key: expected a list of ISO days');
  }
  final days = <String>{};
  for (final value in raw) {
    if (value is! String || parseIsoDateStrict(value) == null) {
      throw RecurrenceParseException('invalid $key entry: ${jsonQuote(value)}');
    }
    days.add(value);
  }
  return days.toList()..sort();
}

bool _occursOn(
  RRule rule,
  List<int> weekdays,
  List<int> monthDays,
  DateTime anchor,
  DateTime day,
) {
  final days = day.difference(anchor).inDays;
  return switch (rule.frequency) {
    RRuleFrequency.daily => days % rule.interval == 0,
    RRuleFrequency.weekly =>
      (days ~/ 7) % rule.interval == 0 && weekdays.contains(day.weekday),
    RRuleFrequency.monthly =>
      ((day.year - anchor.year) * 12 + day.month - anchor.month) %
                  rule.interval ==
              0 &&
          monthDays.contains(day.day),
    RRuleFrequency.yearly =>
      (day.year - anchor.year) % rule.interval == 0 &&
          day.month == anchor.month &&
          day.day == anchor.day,
  };
}

int _generatedBefore(
  RRule rule,
  List<int> weekdays,
  List<int> monthDays,
  DateTime anchor,
  DateTime start,
) {
  if (!start.isAfter(anchor)) return 0;
  return switch (rule.frequency) {
    RRuleFrequency.daily =>
      (anchor.difference(start).inDays.abs() / rule.interval).ceil(),
    RRuleFrequency.weekly => _weeklyGeneratedBefore(
      rule,
      weekdays,
      anchor,
      start,
    ),
    RRuleFrequency.monthly => _monthlyGeneratedBefore(
      rule,
      monthDays,
      anchor,
      start,
    ),
    RRuleFrequency.yearly => _yearlyGeneratedBefore(rule, anchor, start),
  };
}

int _weeklyGeneratedBefore(
  RRule rule,
  List<int> weekdays,
  DateTime anchor,
  DateTime start,
) {
  final diff = start.difference(anchor).inDays;
  final lastWeek = (diff - 1) ~/ 7;
  final weekCount = lastWeek ~/ rule.interval + 1;
  int countInWeek(int week) {
    var count = 0;
    for (final weekday in weekdays) {
      final offset =
          7 * week * rule.interval + ((weekday - anchor.weekday + 7) % 7);
      final day = anchor.add(Duration(days: offset));
      if (!day.isBefore(anchor) && day.isBefore(start)) count += 1;
    }
    return count;
  }

  if (weekCount == 1) return countInWeek(0);
  return countInWeek(0) +
      (weekCount - 2) * weekdays.length +
      countInWeek(weekCount - 1);
}

int _monthlyGeneratedBefore(
  RRule rule,
  List<int> monthDays,
  DateTime anchor,
  DateTime start,
) {
  var count = 0;
  for (var index = 0; ; index += rule.interval) {
    final monthIndex = anchor.year * 12 + anchor.month - 1 + index;
    final year = monthIndex ~/ 12;
    final month = monthIndex % 12 + 1;
    final daysInMonth = DateTime.utc(year, month + 1, 0).day;
    final last = DateTime.utc(year, month, daysInMonth);
    final floor = index == 0 ? anchor.day : 1;
    if (last.isBefore(start)) {
      for (final day in monthDays) {
        if (day >= floor && day <= daysInMonth) count += 1;
      }
      continue;
    }
    for (final day in monthDays) {
      if (day >= floor && day < start.day && day <= daysInMonth) count += 1;
    }
    return count;
  }
}

int _yearlyGeneratedBefore(RRule rule, DateTime anchor, DateTime start) {
  var count = 0;
  for (var year = anchor.year; ; year += rule.interval) {
    if (anchor.day > DateTime.utc(year, anchor.month + 1, 0).day) continue;
    final day = DateTime.utc(year, anchor.month, anchor.day);
    if (!day.isBefore(start)) return count;
    count += 1;
  }
}
