String escapeCsvCell(String value) {
  if (RegExp(r'[",\r\n]').hasMatch(value)) {
    return '"${value.replaceAll('"', '""')}"';
  }
  return value;
}

String renderCsv(
  List<String> header,
  List<List<String>> rows, {
  bool bom = true,
  String lineEnding = '\r\n',
}) {
  final body = [
    header,
    ...rows,
  ].map((record) => record.map(escapeCsvCell).join(',')).join(lineEnding);
  final terminated = '$body$lineEnding';
  return bom ? '\uFEFF$terminated' : terminated;
}

List<List<String>> parseCsvTable(String text) {
  final input = text.startsWith('\uFEFF') ? text.substring(1) : text;
  final records = <List<String>>[];
  var field = StringBuffer();
  var record = <String>[];
  var inQuotes = false;
  for (var index = 0; index < input.length; index++) {
    final char = input[index];
    if (inQuotes) {
      if (char == '"') {
        if (index + 1 < input.length && input[index + 1] == '"') {
          field.write('"');
          index++;
        } else {
          inQuotes = false;
        }
      } else {
        field.write(char);
      }
      continue;
    }
    if (char == '"' && field.isEmpty) {
      inQuotes = true;
    } else if (char == ',') {
      record.add(field.toString());
      field = StringBuffer();
    } else if (char == '\n') {
      record.add(field.toString());
      records.add(record);
      record = <String>[];
      field = StringBuffer();
    } else if (char == '\r') {
      if (index + 1 >= input.length || input[index + 1] != '\n') {
        field.write(char);
      }
    } else {
      field.write(char);
    }
  }
  if (field.isNotEmpty || record.isNotEmpty) {
    record.add(field.toString());
    records.add(record);
  }
  return records;
}
