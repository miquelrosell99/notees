import 'dart:convert';
import 'dart:typed_data';

import 'package:archive/archive.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/domain/services/table_xlsx.dart';

Map<String, String> partsOf(Uint8List bytes) => {
  for (final file in ZipDecoder().decodeBytes(bytes))
    file.name: utf8.decode(file.content as List<int>),
};

Uint8List packageOf(Map<String, String> parts) {
  final archive = Archive();
  for (final entry in parts.entries) {
    final bytes = utf8.encode(entry.value);
    archive.addFile(ArchiveFile(entry.key, bytes.length, bytes));
  }
  return Uint8List.fromList(ZipEncoder().encode(archive)!);
}

void main() {
  test('XLSX writes the five SpreadsheetML parts and a named workbook', () {
    final bytes = renderXlsx(
      ['uuid', 'Name'],
      [
        ['id-1', 'Alpha'],
      ],
      sheetName: 'Books & More',
    );
    final parts = partsOf(bytes);
    expect(parts.keys.toList()..sort(), [
      '[Content_Types].xml',
      '_rels/.rels',
      'xl/_rels/workbook.xml.rels',
      'xl/workbook.xml',
      'xl/worksheets/sheet1.xml',
    ]);
    expect(parts['xl/workbook.xml'], contains('Books &amp; More'));
    expect(
      parts['xl/_rels/workbook.xml.rels'],
      contains('Target="worksheets/sheet1.xml"'),
    );
    expect(
      parts['[Content_Types].xml'],
      contains('spreadsheetml.worksheet+xml'),
    );
  });

  test(
    'XLSX round trip preserves unicode, metacharacters, and empty cells',
    () {
      final bytes = renderXlsx(
        ['uuid', 'Name', 'Pages', 'Note', 'Empty'],
        [
          ['id-1', 'héllo ✓ 🚀', 12, '<tag> & "quote" \'apostrophe\'', null],
          ['id-2', ' padded ', 0, 'line\nbreak', ''],
        ],
      );
      final xml = partsOf(bytes)['xl/worksheets/sheet1.xml']!;
      expect(xml, contains('<c r="C2"><v>12</v></c>'));
      expect(xml, contains('&lt;tag&gt; &amp; &quot;quote&quot;'));
      expect(xml, contains('xml:space="preserve"'));
      expect(parseXlsxTable(bytes), [
        ['uuid', 'Name', 'Pages', 'Note', 'Empty'],
        ['id-1', 'héllo ✓ 🚀', '12', '<tag> & "quote" \'apostrophe\'', ''],
        ['id-2', ' padded ', '0', 'line\nbreak', ''],
      ]);
    },
  );

  test('non-finite numbers degrade to inline display strings', () {
    final xml = partsOf(
      renderXlsx(
        ['Value'],
        [
          [double.infinity],
          [double.nan],
        ],
      ),
    )['xl/worksheets/sheet1.xml']!;
    expect(xml, contains('>Infinity</t>'));
    expect(xml, contains('>NaN</t>'));
    expect(xml, isNot(contains('<v>Infinity</v>')));
  });

  test('column references cover the Excel alphabet in both directions', () {
    for (final entry in {
      0: 'A',
      25: 'Z',
      26: 'AA',
      27: 'AB',
      52: 'BA',
    }.entries) {
      expect(columnRef(entry.key), entry.value);
      expect(columnIndexOf(entry.value), entry.key);
    }
    expect(columnRef(1), 'B');
  });

  test('reader follows workbook relationships and decodes sparse shared strings', () {
    final bytes = packageOf({
      'xl/workbook.xml':
          '<workbook><sheets><sheet r:id="rId7"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels':
          '<Relationships><Relationship Id="rId7" Target="worksheets/custom.xml"/></Relationships>',
      'xl/sharedStrings.xml':
          '<sst><si><t>uuid</t></si><si><r><t>shared</t></r><r><t> value</t></r></si></sst>',
      'xl/worksheets/custom.xml':
          '<worksheet><sheetData>'
          '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>'
          '<row r="2"><c r="A2"><v>42.5</v></c><c r="B2" t="b"><v>1</v></c><c r="C2" t="str"><v>done</v></c></row>'
          '</sheetData></worksheet>',
    });
    expect(parseXlsxTable(bytes), [
      ['uuid', '', 'shared value'],
      ['42.5', 'TRUE', 'done'],
    ]);
  });

  test('header-only sheets and empty inline cells stay position-stable', () {
    final bytes = renderXlsx(['uuid', 'Name'], []);
    expect(parseXlsxTable(bytes), [
      ['uuid', 'Name'],
    ]);
    final withEmpty = renderXlsx(
      ['A', 'B'],
      [
        [null, 'x'],
      ],
    );
    expect(partsOf(withEmpty)['xl/worksheets/sheet1.xml'], contains('></t>'));
    expect(parseXlsxTable(withEmpty), [
      ['A', 'B'],
      ['', 'x'],
    ]);
  });
}
