import '../../core/utils/node_display_name.dart';
import '../../data/models/node.dart';
import '../../data/models/property.dart';

enum CollectionSortFieldKind { name, page, parent, created, edited, property }

enum CollectionSortDirection { asc, desc }

typedef CollectionSortField = ({
  CollectionSortFieldKind kind,
  String? schemaId,
});

class CollectionSortSpec {
  const CollectionSortSpec({
    required this.field,
    this.direction = CollectionSortDirection.asc,
  });

  final CollectionSortField field;
  final CollectionSortDirection direction;
}

const structuralSortFields = <CollectionSortField>[
  (kind: CollectionSortFieldKind.name, schemaId: null),
  (kind: CollectionSortFieldKind.page, schemaId: null),
  (kind: CollectionSortFieldKind.parent, schemaId: null),
  (kind: CollectionSortFieldKind.created, schemaId: null),
  (kind: CollectionSortFieldKind.edited, schemaId: null),
];

List<CollectionSortField> availableCollectionSortFields(
  List<Node> nodes,
  Map<String, Property> propertySchemas, {
  Set<String>? carriedPropertyKeys,
}) {
  final carried =
      carriedPropertyKeys ??
      {
        for (final node in nodes)
          for (final entry in node.properties.entries)
            if (collectionHasValue(entry.value)) entry.key,
      };
  final properties = propertySchemas.values.where((schema) {
    if (schema.type == 'text') return false;
    return carried.contains(schema.uuid);
  }).toList()..sort((a, b) => compareNaturalText(a.name, b.name));
  return [
    ...structuralSortFields,
    for (final schema in properties)
      (kind: CollectionSortFieldKind.property, schemaId: schema.uuid),
  ];
}

String collectionSortFieldLabel(
  CollectionSortField field,
  Map<String, Property> propertySchemas,
) {
  if (field.kind == CollectionSortFieldKind.property) {
    return propertySchemas[field.schemaId]?.name ?? 'Property';
  }
  return switch (field.kind) {
    CollectionSortFieldKind.name => 'Name',
    CollectionSortFieldKind.page => 'Page',
    CollectionSortFieldKind.parent => 'Parent',
    CollectionSortFieldKind.created => 'Created',
    CollectionSortFieldKind.edited => 'Edited',
    CollectionSortFieldKind.property => 'Property',
  };
}

List<Node> sortCollectionNodes(
  List<Node> nodes,
  List<CollectionSortSpec> specs, {
  Map<String, Property> propertySchemas = const {},
  Map<String, Node> nodeIndex = const {},
  String? dateFormat,
}) {
  if (specs.isEmpty || nodes.length < 2) return List<Node>.of(nodes);
  final indexed = nodes.indexed.toList();
  indexed.sort((a, b) {
    for (final spec in specs) {
      final valueA = _sortValue(
        a.$2,
        spec.field,
        propertySchemas,
        nodeIndex,
        dateFormat,
      );
      final valueB = _sortValue(
        b.$2,
        spec.field,
        propertySchemas,
        nodeIndex,
        dateFormat,
      );
      final emptyA = _isEmpty(valueA);
      final emptyB = _isEmpty(valueB);
      if (emptyA != emptyB) return emptyA ? 1 : -1;
      if (emptyA && emptyB) continue;
      final direction = spec.direction == CollectionSortDirection.asc ? 1 : -1;
      final compared = _compareValues(valueA!, valueB!);
      if (compared != 0) return compared * direction;
    }
    return a.$1.compareTo(b.$1);
  });
  return [for (final entry in indexed) entry.$2];
}

int compareNaturalText(String a, String b) {
  final chunksA = RegExp(r'\d+|\D+').allMatches(a).toList();
  final chunksB = RegExp(r'\d+|\D+').allMatches(b).toList();
  final count = chunksA.length < chunksB.length
      ? chunksA.length
      : chunksB.length;
  for (var index = 0; index < count; index++) {
    final textA = chunksA[index].group(0)!;
    final textB = chunksB[index].group(0)!;
    final numberA = num.tryParse(textA);
    final numberB = num.tryParse(textB);
    if (numberA != null && numberB != null) {
      final compared = numberA.compareTo(numberB);
      if (compared != 0) return compared;
      continue;
    }
    final compared = textA.toLowerCase().compareTo(textB.toLowerCase());
    if (compared != 0) return compared;
  }
  final lengthComparison = chunksA.length.compareTo(chunksB.length);
  if (lengthComparison != 0) return lengthComparison;
  return a.toLowerCase().compareTo(b.toLowerCase());
}

Object? _sortValue(
  Node node,
  CollectionSortField field,
  Map<String, Property> propertySchemas,
  Map<String, Node> nodeIndex,
  String? dateFormat,
) {
  switch (field.kind) {
    case CollectionSortFieldKind.name:
      return resolveNodeDisplayName(node, dateFormat: dateFormat);
    case CollectionSortFieldKind.page:
      final pageId = node.pageUuid ?? (node.isPage ? node.uuid : null);
      return collectionReferenceTitle(pageId, nodeIndex, dateFormat);
    case CollectionSortFieldKind.parent:
      return collectionReferenceTitle(node.parentUuid, nodeIndex, dateFormat);
    case CollectionSortFieldKind.created:
      return collectionDay(node.createDate);
    case CollectionSortFieldKind.edited:
      return collectionDay(node.updatedDate ?? node.writeDate);
    case CollectionSortFieldKind.property:
      final schema = propertySchemas[field.schemaId];
      if (schema == null || schema.type == 'text') return null;
      final authored = collectionValues(node.properties[schema.uuid]);
      final values = authored.isEmpty
          ? collectionValues(schema.defaultValue)
          : authored;
      if (values.isEmpty) return null;
      if (schema.type == 'select' || schema.type == 'multi_select') {
        final options = schema.options.toList()
          ..sort((a, b) => a.sequence.compareTo(b.sequence));
        for (final value in values) {
          if (value is! String) continue;
          final index = options.indexWhere(
            (option) => option.uuid == value || option.name == value,
          );
          if (index >= 0) return index;
        }
        return null;
      }
      if (schema.type == 'number' || schema.type == 'integer') {
        for (final value in values) {
          if (value is num && value.isFinite) return value;
        }
        return null;
      }
      if (schema.type == 'boolean') {
        for (final value in values) {
          if (value is bool) return value ? 1 : 0;
        }
        return null;
      }
      if (schema.type == 'datetime') {
        for (final value in values) {
          final day = collectionDay(value);
          if (day != null) return day;
        }
        return null;
      }
      if (schema.type == 'email') {
        for (final value in values) {
          if (value is String) return value;
        }
        return null;
      }
      for (final value in values) {
        final reference = collectionNodeReference(value);
        if (reference != null) {
          return collectionReferenceTitle(reference, nodeIndex, dateFormat);
        }
      }
      return null;
  }
}

int _compareValues(Object a, Object b) {
  if (a is num && b is num) return a.compareTo(b);
  return compareNaturalText(a.toString(), b.toString());
}

List<dynamic> collectionValues(dynamic value) {
  if (value is List) {
    return [for (final entry in value) ...collectionValues(entry)];
  }
  return collectionHasValue(value) ? [value] : const [];
}

bool collectionHasValue(dynamic value) {
  if (value == null) return false;
  if (value is String) return value.isNotEmpty;
  if (value is List || value is Map) return value.isNotEmpty;
  return true;
}

bool _isEmpty(Object? value) => value == null || value == '';

String? collectionNodeReference(dynamic value) {
  if (value is String) return value;
  if (value is Map) {
    final nodeId = value['nodeId'];
    if (nodeId is String) return nodeId;
  }
  return null;
}

String? collectionReferenceTitle(
  String? uuid,
  Map<String, Node> nodeIndex,
  String? dateFormat,
) {
  if (uuid == null || uuid.isEmpty) return null;
  final target = nodeIndex[uuid];
  return target == null
      ? uuid
      : resolveNodeDisplayName(target, dateFormat: dateFormat);
}

String? collectionDay(dynamic value) {
  if (value is Map) return collectionDay(value['nodeId']);
  if (value is DateTime) return _isoDay(value);
  if (value is! String || value.isEmpty) return null;
  final compact = RegExp(r'^(\d{4})(\d{2})(\d{2})$').firstMatch(value);
  if (compact != null) {
    return '${compact.group(1)}-${compact.group(2)}-${compact.group(3)}';
  }
  final parsed = DateTime.tryParse(value);
  return parsed == null ? null : _isoDay(parsed.toLocal());
}

String _isoDay(DateTime value) =>
    '${value.year.toString().padLeft(4, '0')}-'
    '${value.month.toString().padLeft(2, '0')}-'
    '${value.day.toString().padLeft(2, '0')}';
