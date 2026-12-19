import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/constants/system.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/models/property.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/domain/services/display_template.dart';

void main() {
  test(
    'dual-key placeholders and multi text resolve in effective-read order',
    () async {
      final backend = _FakeBackend()
        ..templates['source'] = '@{{Citekey}} · {{AUTHORS}}'
        ..properties['node-1'] = [
          _property(
            schemaId: SystemPropertyUuids.citekey,
            name: 'Citekey',
            type: 'text',
            value: 'doe2024',
          ),
          _property(
            schemaId: SystemPropertyUuids.authors,
            name: 'Authors',
            type: 'text',
            value: ['Doe, Jane', 'Lovelace, Ada'],
          ),
        ];
      final node = _node('node-1', classes: ['source']);

      final title = await DisplayTemplateResolver(backend).resolve(node);

      expect(title, '@doe2024 · Doe, Jane, Lovelace, Ada');
    },
  );

  test('select options and object refs flatten to labels and titles', () async {
    final backend = _FakeBackend()
      ..templates['task'] = '{{taskStatus}} in {{project}}'
      ..properties['node-1'] = [
        _property(
          schemaId: SystemPropertyUuids.taskStatus,
          name: 'Status',
          type: 'select',
          value: 'option-1',
        ),
        _property(
          schemaId: SystemPropertyUuids.project,
          name: 'Project',
          type: 'object',
          value: {'nodeId': 'atlas'},
        ),
      ]
      ..schemas[SystemPropertyUuids.taskStatus] = const Property(
        id: 1,
        uuid: SystemPropertyUuids.taskStatus,
        name: 'Status',
        type: 'select',
        options: [SelectionOption(id: 1, uuid: 'option-1', name: 'Doing')],
      )
      ..nodes['atlas'] = _node('atlas', name: 'Atlas');
    final node = _node('node-1', classes: ['task']);

    final title = await DisplayTemplateResolver(backend).resolve(node);

    expect(title, 'Doing in Atlas');
  });

  test(
    'substance-free template results decline to the content title fallback',
    () async {
      final backend = _FakeBackend()
        ..templates['source'] = '@{{citekey}}'
        ..properties['node-1'] = const [];
      final node = _node('node-1', classes: ['source']);

      expect(await DisplayTemplateResolver(backend).resolve(node), isNull);
    },
  );

  test(
    'derived citekeys use metadata and deterministic collision suffixes',
    () async {
      final first = _node(
        'a-source',
        name: 'First source',
        classes: ['source'],
      );
      final second = _node(
        'b-source',
        name: 'Second source',
        classes: ['source'],
      );
      final backend = _FakeBackend()
        ..templates['source'] = '@{{citekey}}'
        ..settings = {
          'citekeyAuthority': 'derived',
          'citekeyPattern': '[auth:lower][year]',
        }
        ..library = [second, first];
      for (final source in backend.library) {
        backend.properties[source.uuid] = [
          _property(
            schemaId: SystemPropertyUuids.authors,
            name: 'Authors',
            type: 'text',
            value: ['Lovelace, Ada'],
          ),
          _property(
            schemaId: SystemPropertyUuids.publicationDate,
            name: 'Publication date',
            type: 'text',
            value: '1843',
          ),
        ];
      }

      expect(
        await DisplayTemplateResolver(backend).resolve(first),
        '@lovelace1843',
      );
      expect(
        await DisplayTemplateResolver(backend).resolve(second),
        '@lovelace1843a',
      );
    },
  );
}

EffectiveProperty _property({
  required String schemaId,
  required String name,
  required String type,
  required dynamic value,
  dynamic metadata,
}) {
  return EffectiveProperty(
    propertySchemaId: schemaId,
    idx: 0,
    elementId: 'value-1',
    schema: EffectivePropertySchema(
      id: schemaId,
      name: name,
      type: type,
      multi: value is List,
    ),
    value: value,
    metadata: metadata,
    source: 'authored',
    boundBy: null,
    hideWhenEmpty: null,
    display: null,
  );
}

Node _node(
  String uuid, {
  String name = 'Node title',
  List<String> classes = const [],
}) {
  return Node(
    id: uuid.hashCode,
    uuid: uuid,
    name: name,
    displayName: name,
    classesUuid: classes,
  );
}

class _FakeBackend implements DisplayTemplateBackend {
  final templates = <String, String?>{};
  final properties = <String, List<EffectiveProperty>>{};
  final schemas = <String, Property>{};
  final nodes = <String, Node>{};
  Map<String, dynamic>? settings;
  List<Node> library = const [];

  @override
  Future<String?> resolveTemplate(String classId) async => templates[classId];

  @override
  Future<List<EffectiveProperty>> effectiveProperties(String nodeId) async =>
      properties[nodeId] ?? const [];

  @override
  Future<Property?> propertySchema(String schemaId) async => schemas[schemaId];

  @override
  Future<Node?> nodeByUuid(String uuid) async => nodes[uuid];

  @override
  Future<Map<String, dynamic>?> sourcesSettings() async => settings;

  @override
  Future<List<Node>> librarySourceNodes() async => library;
}
