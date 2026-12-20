import 'package:flutter_test/flutter_test.dart';
import 'package:notees/domain/services/recurrence_rr5.dart';

void main() {
  group('RR5 grammar', () {
    test('canonical rules round-trip with normalized lists and end bounds', () {
      const cases = <String>[
        'RRULE:FREQ=WEEKLY',
        'RRULE:FREQ=DAILY;INTERVAL=2',
        'RRULE:FREQ=WEEKLY;BYDAY=MO,TU,FR',
        'RRULE:FREQ=MONTHLY;BYMONTHDAY=3,15',
        'RRULE:FREQ=DAILY;COUNT=10',
        'RRULE:FREQ=MONTHLY;UNTIL=20261231',
        'RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=WE;COUNT=10',
      ];
      for (final text in cases) {
        expect(RRule.parse(text).format(), text);
      }
      expect(
        RRule.parse('RRULE:FREQ=WEEKLY;BYDAY=FR,MO,TU,MO').format(),
        'RRULE:FREQ=WEEKLY;BYDAY=MO,TU,FR',
      );
      expect(
        RRule.parse('RRULE:FREQ=MONTHLY;BYMONTHDAY=15,3').format(),
        'RRULE:FREQ=MONTHLY;BYMONTHDAY=3,15',
      );
      expect(
        RRule.parse('  RRULE:FREQ=DAILY;INTERVAL=01  ').format(),
        'RRULE:FREQ=DAILY',
      );
    });

    test('malformed and non-canonical rules fail loud', () {
      const invalid = <Object?>[
        null,
        42,
        'daily',
        'weekly/2',
        'RRULE:',
        'RRULE:INTERVAL=2',
        'RRULE:FREQ=HOURLY',
        'RRULE:FREQ=daily',
        'RRULE:FREQ=DAILY;INTERVAL=0',
        'RRULE:FREQ=DAILY;INTERVAL=1000',
        'RRULE:FREQ=WEEKLY;BYDAY=XX',
        'RRULE:FREQ=MONTHLY;BYMONTHDAY=32',
        'RRULE:FREQ=DAILY;COUNT=0',
        'RRULE:FREQ=DAILY;UNTIL=20260230',
        'RRULE:FREQ=DAILY;COUNT=3;UNTIL=20260101',
        'RRULE:BYDAY=MO;FREQ=WEEKLY',
        'RRULE:FREQ=WEEKLY;COUNT=3;INTERVAL=2',
        'RRULE:FREQ=DAILY;BYSETPOS=1',
        'RRULE:FREQ=DAILY;FREQ=WEEKLY',
      ];
      for (final value in invalid) {
        expect(
          () => RRule.parse(value),
          throwsA(isA<RecurrenceParseException>()),
          reason: '$value',
        );
      }
    });

    test('summaries use the anchor for implicit days and describe ends', () {
      expect(
        RRule.parse('RRULE:FREQ=WEEKLY').summary('2026-10-07'),
        'Weekly on Wed',
      );
      expect(
        RRule.parse(
          'RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR;COUNT=5',
        ).summary('2026-10-07'),
        'Every 2 weeks on Mon, Fri · ends after 5 occurrences',
      );
      expect(
        RRule.parse('RRULE:FREQ=MONTHLY').summary('2026-01-31'),
        'Monthly on day 31',
      );
      expect(
        RRule.parse('RRULE:FREQ=YEARLY;UNTIL=20281231').summary('2024-02-29'),
        'Yearly on 29 Feb · ends 31 Dec 2028',
      );
    });
  });

  group('RR5 expansion', () {
    test('daily and weekly occurrences honor intervals and skipped weeks', () {
      expect(
        occurrenceIsosOf(
          const RRuleSeries(
            rule: RRule(frequency: RRuleFrequency.daily, interval: 2),
            anchorIso: '2026-10-01',
          ),
          '2026-10-01',
          '2026-10-10',
        ),
        ['2026-10-01', '2026-10-03', '2026-10-05', '2026-10-07', '2026-10-09'],
      );
      expect(
        occurrenceIsosOf(
          const RRuleSeries(
            rule: RRule(
              frequency: RRuleFrequency.weekly,
              interval: 2,
              byWeekdays: [DateTime.monday, DateTime.friday],
            ),
            anchorIso: '2026-10-05',
          ),
          '2026-10-05',
          '2026-10-31',
        ),
        ['2026-10-05', '2026-10-09', '2026-10-19', '2026-10-23'],
      );
    });

    test('monthly skips missing days and yearly never clamps leap day', () {
      expect(
        occurrenceIsosOf(
          const RRuleSeries(
            rule: RRule(frequency: RRuleFrequency.monthly),
            anchorIso: '2026-01-31',
          ),
          '2026-01-31',
          '2026-06-30',
        ),
        ['2026-01-31', '2026-03-31', '2026-05-31'],
      );
      expect(
        occurrenceIsosOf(
          const RRuleSeries(
            rule: RRule(frequency: RRuleFrequency.yearly, interval: 2),
            anchorIso: '2024-02-29',
          ),
          '2024-01-01',
          '2032-12-31',
        ),
        ['2024-02-29', '2028-02-29', '2032-02-29'],
      );
    });

    test(
      'COUNT consumes earlier and excluded occurrences without shifting',
      () {
        expect(
          occurrenceIsosOf(
            const RRuleSeries(
              rule: RRule(frequency: RRuleFrequency.daily, count: 3),
              anchorIso: '2026-10-01',
              exdates: ['2026-10-02'],
            ),
            '2026-10-01',
            '2026-10-31',
          ),
          ['2026-10-01', '2026-10-03'],
        );
        expect(
          occurrenceIsosOf(
            const RRuleSeries(
              rule: RRule(frequency: RRuleFrequency.daily, count: 3),
              anchorIso: '2026-10-01',
            ),
            '2026-12-01',
            '2026-12-31',
          ),
          isEmpty,
        );
        expect(
          occurrenceIsosOf(
            const RRuleSeries(
              rule: RRule(
                frequency: RRuleFrequency.weekly,
                byWeekdays: [DateTime.monday, DateTime.wednesday],
                count: 3,
              ),
              anchorIso: '2026-10-07',
            ),
            '2026-10-13',
            '2026-10-31',
          ),
          ['2026-10-14'],
        );
      },
    );

    test('UNTIL and metadata bounds are inclusive and the earliest wins', () {
      expect(
        occurrenceIsosOf(
          const RRuleSeries(
            rule: RRule(frequency: RRuleFrequency.daily, until: '2026-10-02'),
            anchorIso: '2026-10-01',
            until: '2026-10-03',
          ),
          '2026-10-01',
          '2026-10-10',
        ),
        ['2026-10-01', '2026-10-02'],
      );
    });

    test('windows are bounded and invalid inputs fail loud', () {
      final wide = occurrenceIsosOf(
        const RRuleSeries(
          rule: RRule(frequency: RRuleFrequency.daily),
          anchorIso: '2026-01-01',
        ),
        '2026-01-01',
        '2027-12-31',
      );
      expect(wide, hasLength(recurrenceDefaultCap));
      expect(wide.last, '2027-01-01');
      expect(
        () => occurrenceIsosOf(
          const RRuleSeries(
            rule: RRule(frequency: RRuleFrequency.daily),
            anchorIso: '2026-01-01',
          ),
          '2026-01-02',
          '2026-01-01',
        ),
        throwsArgumentError,
      );
      expect(
        () => occurrenceIsosOf(
          const RRuleSeries(
            rule: RRule(frequency: RRuleFrequency.daily),
            anchorIso: 'not-a-date',
          ),
          '2026-01-01',
          '2026-01-02',
        ),
        throwsA(isA<RecurrenceParseException>()),
      );
    });
  });

  test(
    'occurrence completion metadata stays sorted and preserves other keys',
    () {
      const metadata = {
        'until': '2026-11-30',
        'completedOccurrences': ['2026-10-10', '2026-10-03', '2026-10-03'],
      };
      expect(completedOccurrencesOf(metadata), ['2026-10-03', '2026-10-10']);
      final reopened = withCompletedOccurrence(metadata, '2026-10-03', false);
      expect(reopened, {
        'until': '2026-11-30',
        'completedOccurrences': ['2026-10-10'],
      });
      expect(metadata['completedOccurrences'], hasLength(3));
      expect(
        () => completedOccurrencesOf(const {
          'completedOccurrences': ['2026-02-30'],
        }),
        throwsA(isA<RecurrenceParseException>()),
      );
    },
  );
}
