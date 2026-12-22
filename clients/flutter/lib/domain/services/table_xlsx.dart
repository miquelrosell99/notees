import 'dart:convert';
import 'dart:typed_data';

import 'package:archive/archive.dart';

String escapeXmlText(String value) => value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');

String unescapeXmlText(String value) => value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');

String columnRef(int index) {
  var value = index + 1;
  var ref = '';
  while (value > 0) {
    final remainder = (value - 1) % 26;
    ref = '${String.fromCharCode(65 + remainder)}$ref';
    value = (value - 1) ~/ 26;
  }
  return ref;
}

int columnIndexOf(String ref) {
  var value = 0;
  for (final code in ref.codeUnits) {
    if (code < 65 || code > 90) break;
    value = value * 26 + code - 64;
  }
  return value - 1;
}

String _cellXml(int rowIndex, int columnIndex, Object? cell) {
  final ref = '${columnRef(columnIndex)}${rowIndex + 1}';
  if (cell is num && cell.isFinite) {
    return '<c r="$ref"><v>$cell</v></c>';
  }
  final text = cell == null ? '' : '$cell';
  return '<c r="$ref" t="inlineStr"><is><t xml:space="preserve">${escapeXmlText(text)}</t></is></c>';
}

String _worksheetXml(List<String> header, List<List<Object?>> rows) {
  final body = [header, ...rows].asMap().entries.map((entry) {
    final cells = entry.value.asMap().entries.map(
      (cell) => _cellXml(entry.key, cell.key, cell.value),
    );
    return '<row r="${entry.key + 1}">${cells.join()}</row>';
  }).join();
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      '<sheetData>$body</sheetData></worksheet>';
}

Uint8List renderXlsx(
  List<String> header,
  List<List<Object?>> rows, {
  String sheetName = 'Table',
}) {
  final archive = Archive();
  void add(String name, String content) {
    final bytes = utf8.encode(content);
    archive.addFile(ArchiveFile(name, bytes.length, bytes));
  }

  add(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
        '</Types>',
  );
  add(
    '_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
        '</Relationships>',
  );
  add(
    'xl/workbook.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        '<sheets><sheet name="${escapeXmlText(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>',
  );
  add(
    'xl/_rels/workbook.xml.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
        '</Relationships>',
  );
  add('xl/worksheets/sheet1.xml', _worksheetXml(header, rows));
  return Uint8List.fromList(ZipEncoder().encode(archive)!);
}

String? _attribute(String attributes, String name) =>
    RegExp('\\b$name\\s*=\\s*"([^"]*)"').firstMatch(attributes)?.group(1);

String _decodeTextRuns(String fragment) {
  final text = StringBuffer();
  final pattern = RegExp(r'<t\b(?:\s[^>]*)?(?:/>|>([\s\S]*?)</t>)');
  for (final match in pattern.allMatches(fragment)) {
    text.write(unescapeXmlText(match.group(1) ?? ''));
  }
  return text.toString();
}

List<String> _sharedStrings(Map<String, List<int>> parts) {
  final bytes = parts['xl/sharedStrings.xml'];
  if (bytes == null) return const [];
  final xml = utf8.decode(bytes);
  return [
    for (final match in RegExp(r'<si\b[^>]*>([\s\S]*?)</si>').allMatches(xml))
      _decodeTextRuns(match.group(1)!),
  ];
}

String _worksheetPath(Map<String, List<int>> parts) {
  final workbook = utf8.decode(parts['xl/workbook.xml'] ?? const []);
  final relationships = utf8.decode(
    parts['xl/_rels/workbook.xml.rels'] ?? const [],
  );
  final sheetRelationship = RegExp(
    r'<sheet\b[^>]*\br:id\s*=\s*"([^"]+)"',
  ).firstMatch(workbook)?.group(1);
  if (sheetRelationship != null) {
    final target = RegExp(
      '<Relationship\\b[^>]*\\bId\\s*=\\s*"${RegExp.escape(sheetRelationship)}"[^>]*\\bTarget\\s*=\\s*"([^"]+)"',
    ).firstMatch(relationships)?.group(1);
    if (target != null) {
      final path = 'xl/${target.replaceFirst(RegExp(r'^/'), '')}';
      if (parts.containsKey(path)) return path;
    }
  }
  final fallback =
      parts.keys
          .where(
            (path) => RegExp(r'^xl/worksheets/sheet[^/]*\.xml$').hasMatch(path),
          )
          .toList()
        ..sort();
  if (fallback.isEmpty) {
    throw const FormatException('the XLSX package has no worksheet');
  }
  return fallback.first;
}

List<List<String>> parseXlsxTable(Uint8List bytes) {
  final parts = <String, List<int>>{
    for (final file in ZipDecoder().decodeBytes(bytes))
      file.name: file.content as List<int>,
  };
  final shared = _sharedStrings(parts);
  final xml = utf8.decode(parts[_worksheetPath(parts)]!);
  final matrix = <List<String>>[];
  for (final rowMatch in RegExp(
    r'<row\b[^>]*>([\s\S]*?)</row>',
  ).allMatches(xml)) {
    final cells = <String>[];
    for (final cellMatch in RegExp(
      r'<c\b([^>]*?)(?:/>|>([\s\S]*?)</c>)',
    ).allMatches(rowMatch.group(1)!)) {
      final attributes = cellMatch.group(1)!;
      final body = cellMatch.group(2) ?? '';
      final ref = _attribute(attributes, 'r');
      final column = ref == null ? cells.length : columnIndexOf(ref);
      final type = _attribute(attributes, 't');
      final rawValue =
          RegExp(r'<v\b[^>]*>([\s\S]*?)</v>').firstMatch(body)?.group(1) ?? '';
      final value = switch (type) {
        'inlineStr' => _decodeTextRuns(body),
        's' =>
          shared.elementAtOrNull(num.tryParse(rawValue)?.toInt() ?? -1) ?? '',
        'b' => rawValue == '1' ? 'TRUE' : 'FALSE',
        _ => rawValue,
      };
      while (cells.length < column) {
        cells.add('');
      }
      if (cells.length == column) {
        cells.add(value);
      } else {
        cells[column] = value;
      }
    }
    matrix.add(cells);
  }
  return matrix;
}
