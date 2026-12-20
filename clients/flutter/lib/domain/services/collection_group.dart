import '../../data/models/node.dart';
import '../../data/models/property.dart';
import 'collection_sort.dart';

enum CollectionGroupKind {
  page,
  parent,
  tag,
  class_,
  created,
  edited,
  property,
}

enum CollectionDateZoom { year, month, week, day }

typedef CollectionGroupSpec = ({
  CollectionGroupKind kind,
  String? schemaId,
  CollectionDateZoom? zoom,
});

class CollectionGroup {
  const CollectionGroup({
    required this.id,
    required this.label,
    required this.items,
  });

  final String id;
  final String label;
  final List<Node> items;
}

const structuralGroupFields = <CollectionGroupSpec>[
  (kind: CollectionGroupKind.page, schemaId: null, zoom: null),
  (kind: CollectionGroupKind.parent, schemaId: null, zoom: null),
  (kind: CollectionGroupKind.tag, schemaId: null, zoom: null),
  (kind: CollectionGroupKind.class_, schemaId: null, zoom: null),
  (kind: CollectionGroupKind.created, schemaId: null, zoom: null),
  (kind: CollectionGroupKind.edited, schemaId: null, zoom: null),
];

List<CollectionGroupSpec> availableCollectionGroupFields(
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
  final schemas = propertySchemas.values.where((schema) {
    if (schema.type == 'text') return false;
    return carried.contains(schema.uuid);
  }).toList()..sort((a, b) => compareNaturalText(a.name, b.name));
  return [
    ...structuralGroupFields,
    for (final schema in schemas)
      (kind: CollectionGroupKind.property, schemaId: schema.uuid, zoom: null),
  ];
}

String collectionGroupFieldLabel(
  CollectionGroupSpec spec,
  Map<String, Property> propertySchemas,
) {
  if (spec.kind == CollectionGroupKind.property) {
    return propertySchemas[spec.schemaId]?.name ?? 'Property';
  }
  return switch (spec.kind) {
    CollectionGroupKind.page => 'Page',
    CollectionGroupKind.parent => 'Parent',
    CollectionGroupKind.tag => 'Tag',
    CollectionGroupKind.class_ => 'Class',
    CollectionGroupKind.created => 'Created',
    CollectionGroupKind.edited => 'Edited',
    CollectionGroupKind.property => 'Property',
  };
}

bool collectionGroupIsDateAxis(
  CollectionGroupSpec spec,
  Map<String, Property> propertySchemas,
) {
  if (spec.kind == CollectionGroupKind.created ||
      spec.kind == CollectionGroupKind.edited) {
    return true;
  }
  return spec.kind == CollectionGroupKind.property &&
      propertySchemas[spec.schemaId]?.type == 'datetime';
}

String collectionDateZoomLabel(CollectionDateZoom zoom) => switch (zoom) {
  CollectionDateZoom.year => 'Year',
  CollectionDateZoom.month => 'Month',
  CollectionDateZoom.week => 'Week',
  CollectionDateZoom.day => 'Day',
};

List<CollectionGroup> groupCollectionNodes(
  List<Node> nodes,
  CollectionGroupSpec spec, {
  Map<String, Property> propertySchemas = const {},
  Map<String, Node> nodeIndex = const {},
  String? dateFormat,
  bool keepEmpty = false,
}) {
  final buckets = <_Bucket>[];
  final byKey = <String, _Bucket>{};
  _Bucket ensure(String key, String label) {
    final existing = byKey[key];
    if (existing != null) return existing;
    final bucket = _Bucket(key: key, label: label);
    byKey[key] = bucket;
    buckets.add(bucket);
    return bucket;
  }

  const noneKey = '__none__';
  if (spec.kind == CollectionGroupKind.property) {
    final schema = propertySchemas[spec.schemaId];
    if (schema == null || schema.type == 'text') return const [];
    List<dynamic> valuesOf(Node node) {
      final authored = collectionValues(node.properties[schema.uuid]);
      return authored.isEmpty
          ? collectionValues(schema.defaultValue)
          : authored;
    }

    final multi = schema.multi || schema.type == 'multi_select';
    if (schema.type == 'select' || schema.type == 'multi_select') {
      final options = schema.options.toList()
        ..sort((a, b) => a.sequence.compareTo(b.sequence));
      for (final option in options) {
        ensure(option.uuid, option.name);
      }
      final validIds = options.map((option) => option.uuid).toSet();
      final validNames = options.map((option) => option.name).toSet();
      for (final node in nodes) {
        final hits = <String>{};
        for (final value in valuesOf(node)) {
          if (value is! String) continue;
          for (final option in options) {
            if (value == option.uuid || value == option.name) {
              hits.add(option.uuid);
            }
          }
        }
        hits.removeWhere(
          (id) => !validIds.contains(id) && !validNames.contains(id),
        );
        if (hits.isEmpty) {
          ensure(noneKey, 'No ${schema.name}').items.add(node);
        } else {
          for (final hit in multi ? hits : hits.take(1)) {
            ensure(hit, '').items.add(node);
          }
        }
      }
    } else if (schema.type == 'boolean') {
      ensure('true', 'True');
      ensure('false', 'False');
      for (final node in nodes) {
        final value = valuesOf(node).whereType<bool>().firstOrNull;
        if (value == null) {
          ensure(noneKey, 'No ${schema.name}').items.add(node);
        } else {
          ensure(value ? 'true' : 'false', '').items.add(node);
        }
      }
    } else if (schema.type == 'number' || schema.type == 'integer') {
      for (final node in nodes) {
        final hits = valuesOf(
          node,
        ).whereType<num>().where((v) => v.isFinite).toSet().toList();
        if (hits.isEmpty) {
          ensure(noneKey, 'No ${schema.name}').items.add(node);
        } else {
          for (final hit in multi ? hits : hits.take(1)) {
            ensure('$hit', '$hit').items.add(node);
          }
        }
      }
      buckets.sort(
        (a, b) => _noneLast(a.key, b.key, noneKey, () {
          final numberA = num.tryParse(a.key) ?? 0;
          final numberB = num.tryParse(b.key) ?? 0;
          return numberA.compareTo(numberB);
        }),
      );
    } else if (schema.type == 'datetime') {
      final zoom = spec.zoom ?? CollectionDateZoom.month;
      for (final node in nodes) {
        final days = valuesOf(
          node,
        ).map(collectionDay).whereType<String>().toSet().toList();
        if (days.isEmpty) {
          ensure(noneKey, 'No ${schema.name}').items.add(node);
        } else {
          for (final day in multi ? days : days.take(1)) {
            final bucket = _zoomBucket(day, zoom);
            ensure(bucket.key, bucket.label).items.add(node);
          }
        }
      }
      buckets.sort(
        (a, b) =>
            _noneLast(a.key, b.key, noneKey, () => a.key.compareTo(b.key)),
      );
    } else {
      final nodeRefs = schema.type != 'email';
      for (final node in nodes) {
        final hits = <String>{};
        for (final value in valuesOf(node)) {
          final hit = nodeRefs ? collectionNodeReference(value) : value;
          if (hit is String) hits.add(hit);
        }
        if (hits.isEmpty) {
          ensure(noneKey, 'No ${schema.name}').items.add(node);
        } else {
          for (final hit in multi ? hits : hits.take(1)) {
            final label = nodeRefs
                ? collectionReferenceTitle(hit, nodeIndex, dateFormat) ??
                      'Untitled'
                : hit;
            ensure(hit, label).items.add(node);
          }
        }
      }
      buckets.sort(
        (a, b) => _noneLast(
          a.key,
          b.key,
          noneKey,
          () => compareNaturalText(a.label, b.label),
        ),
      );
    }
  } else if (spec.kind == CollectionGroupKind.created ||
      spec.kind == CollectionGroupKind.edited) {
    final zoom = spec.zoom ?? CollectionDateZoom.month;
    for (final node in nodes) {
      final day = collectionDay(
        spec.kind == CollectionGroupKind.created
            ? node.createDate
            : node.updatedDate ?? node.writeDate,
      );
      if (day == null) {
        ensure(noneKey, 'No date').items.add(node);
      } else {
        final bucket = _zoomBucket(day, zoom);
        ensure(bucket.key, bucket.label).items.add(node);
      }
    }
    buckets.sort(
      (a, b) => _noneLast(a.key, b.key, noneKey, () => a.key.compareTo(b.key)),
    );
  } else {
    for (final node in nodes) {
      final hits = switch (spec.kind) {
        CollectionGroupKind.page => [
          ?node.pageUuid ?? (node.isPage ? node.uuid : null),
        ],
        CollectionGroupKind.parent => [?node.parentUuid],
        CollectionGroupKind.tag => node.tagsUuid,
        CollectionGroupKind.class_ => node.classesUuid,
        _ => const <String>[],
      };
      if (hits.isEmpty) {
        final label = switch (spec.kind) {
          CollectionGroupKind.page => 'No page',
          CollectionGroupKind.parent => 'No parent',
          CollectionGroupKind.tag => 'No tag',
          CollectionGroupKind.class_ => 'No class',
          _ => 'No value',
        };
        ensure(noneKey, label).items.add(node);
      } else {
        for (final hit in hits) {
          ensure(
            hit,
            collectionReferenceTitle(hit, nodeIndex, dateFormat) ?? 'Untitled',
          ).items.add(node);
        }
      }
    }
    buckets.sort(
      (a, b) => _noneLast(
        a.key,
        b.key,
        noneKey,
        () => compareNaturalText(a.label, b.label),
      ),
    );
  }

  final prefix = spec.kind == CollectionGroupKind.property
      ? 'prop:${spec.schemaId}'
      : spec.kind.name;
  return [
    for (final bucket in buckets)
      if (keepEmpty || bucket.items.isNotEmpty)
        CollectionGroup(
          id: '$prefix:${bucket.key}',
          label: bucket.label,
          items: bucket.items,
        ),
  ];
}

class _Bucket {
  _Bucket({required this.key, required this.label});
  final String key;
  final String label;
  final items = <Node>[];
}

int _noneLast(String a, String b, String noneKey, int Function() compare) {
  if (a == noneKey) return 1;
  if (b == noneKey) return -1;
  return compare();
}

({String key, String label}) _zoomBucket(
  String isoDay,
  CollectionDateZoom zoom,
) {
  final compact = isoDay.replaceAll('-', '');
  final year = compact.substring(0, 4);
  return switch (zoom) {
    CollectionDateZoom.year => (key: year, label: year),
    CollectionDateZoom.month => (
      key: compact.substring(0, 6),
      label: '${compact.substring(0, 4)}-${compact.substring(4, 6)}',
    ),
    CollectionDateZoom.week => _isoWeekBucket(isoDay),
    CollectionDateZoom.day => (key: compact, label: isoDay),
  };
}

({String key, String label}) _isoWeekBucket(String isoDay) {
  final parts = isoDay.split('-').map(int.parse).toList();
  final date = DateTime(parts[0], parts[1], parts[2], 12);
  final dayNumber = date.weekday - 1;
  final thursday = date.subtract(Duration(days: dayNumber - 3));
  final weekYear = thursday.year;
  final firstThursday = DateTime(weekYear, 1, 4, 12);
  final firstDayNumber = firstThursday.weekday - 1;
  final anchoredFirst = firstThursday.subtract(
    Duration(days: firstDayNumber - 3),
  );
  final week = 1 + (thursday.difference(anchoredFirst).inDays / 7).round();
  final padded = week.toString().padLeft(2, '0');
  return (key: '$weekYear-W$padded', label: 'Week $week, $weekYear');
}
