import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/core/constants/system.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/repositories/node_repository.dart';
import 'package:notees/domain/models/contact_entry.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/services/contact_service.dart';
import 'package:notees/domain/services/local_workspace_seed.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:notees/features/contacts/screens/contacts_screen.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

ContactEntry _contact(
  String id,
  String title,
  ContactKind kind, {
  String? email,
  String? emailKind,
  String? organization,
}) => ContactEntry(
  node: Node(
    id: 0,
    uuid: id,
    name: title,
    displayName: title,
    classesUuid: [
      if (kind == ContactKind.person) SystemClassUuids.person,
      if (kind == ContactKind.organization) SystemClassUuids.organization,
      if (kind == ContactKind.agent) SystemClassUuids.agent,
    ],
  ),
  kind: kind,
  emails: email == null
      ? const []
      : [
          ContactChannel(
            elementId: '$id-email',
            idx: 0,
            text: email,
            kind: emailKind,
          ),
        ],
  organizations: organization == null ? const [] : [organization],
);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  group('contact service and vCard', () {
    late AppDatabase database;
    late SyncV2Service sync;
    late ContactService service;

    setUp(() async {
      final ffiDb = await databaseFactoryFfi.openDatabase(
        ':memory:',
        options: OpenDatabaseOptions(singleInstance: false),
      );
      database = AppDatabase.fromDatabase(ffiDb);
      await database.initializeSchema();
      sync = SyncV2Service(
        database: database,
        dio: Dio(),
        clientId: '40000000-0000-4000-8000-000000000001',
        serverless: true,
      );
      await sync.setWorkspaceId('10000000-0000-4000-8000-000000000001');
      await LocalWorkspaceSeed(sync).ensureLocalWorkspace();
      service = ContactService(NodeRepository(dio: Dio(), syncService: sync));
    });

    tearDown(() async {
      await database.close();
      AppDatabase.reset();
    });

    test(
      'contact channels and organizations survive edits and vCard export',
      () async {
        final organizationId = await service.createContact(
          title: 'Notees Lab',
          kind: ContactKind.organization,
        );
        final personId = await service.createContact(
          title: 'Ada Lovelace',
          kind: ContactKind.person,
          email: const ContactChannel(
            elementId: '',
            idx: 0,
            text: 'ada@example.com',
            kind: 'work',
            metadata: {'custom': 42},
          ),
          phone: const ContactChannel(
            elementId: '',
            idx: 0,
            text: '+34 600 000 000',
            kind: 'mobile',
          ),
        );
        await sync.setPropertyValue(
          objectId: personId,
          propertySchemaId: SystemPropertyUuids.worksAt,
          value: {'nodeId': organizationId},
        );
        await sync.setPropertyValue(
          objectId: personId,
          propertySchemaId: SystemPropertyUuids.givenName,
          value: 'Ada',
        );
        await sync.setPropertyValue(
          objectId: personId,
          propertySchemaId: SystemPropertyUuids.familyName,
          value: 'Lovelace',
        );
        await sync.setPropertyValue(
          objectId: personId,
          propertySchemaId: SystemPropertyUuids.jobTitle,
          value: 'Mathematician',
        );
        await sync.setPropertyValue(
          objectId: personId,
          propertySchemaId: SystemPropertyUuids.website,
          value: 'https://example.com',
        );

        final before = (await service.listContacts()).singleWhere(
          (contact) => contact.id == personId,
        );
        final originalEmail = before.emails.single;
        await service.setChannel(
          personId,
          SystemPropertyUuids.email,
          ContactChannel(
            elementId: originalEmail.elementId,
            idx: originalEmail.idx,
            text: 'ada@example.com',
            kind: 'satellite',
            metadata: originalEmail.metadata,
          ),
        );
        final edited = (await service.listContacts()).singleWhere(
          (contact) => contact.id == personId,
        );
        expect(edited.emails.single.kind, 'satellite');
        expect(edited.emails.single.metadata['custom'], 42);
        await service.setChannel(
          personId,
          SystemPropertyUuids.email,
          const ContactChannel(
            elementId: '',
            idx: 0,
            text: 'ada@example.org',
            kind: 'home',
          ),
        );
        await service.removeChannel(
          personId,
          SystemPropertyUuids.email,
          originalEmail,
        );
        await sync.emitLocal(
          opType: 'external_ref.set',
          payload: OperationPayloads.externalRefSet(
            ref: '${vcardRefPrefix}external-ada',
            nodeId: personId,
          ),
          affectedNodeIds: [personId],
        );

        final person = (await service.listContacts()).singleWhere(
          (contact) => contact.id == personId,
        );
        expect(person.kind, ContactKind.person);
        expect(person.organizations, ['Notees Lab']);
        expect(person.emails.single.text, 'ada@example.org');
        expect(person.emails.single.kind, 'home');
        expect(person.emails.single.idx, 1);
        expect(person.phones.single.kindLabel, 'Mobile');
        expect(person.externalKey, 'external-ada');

        final exported = await service.exportContacts([
          person,
        ], now: DateTime.utc(2026, 12, 20, 12));
        expect(exported.losses, isEmpty);
        expect(exported.text, contains('UID:external-ada\r\n'));
        expect(exported.text, contains('FN:Ada Lovelace\r\n'));
        expect(exported.text, contains('N:Lovelace;Ada;;;\r\n'));
        expect(exported.text, contains('ORG:Notees Lab\r\n'));
        expect(exported.text, contains('TITLE:Mathematician\r\n'));
        expect(exported.text, contains('EMAIL;TYPE=home:ada@example.org\r\n'));
        expect(exported.text, contains('TEL;TYPE=cell:+34 600 000 000\r\n'));
        expect(exported.text, contains('URL:https://example.com\r\n'));
      },
    );
  });

  test('vCard uses native UUIDs and folds UTF-8 without splitting runes', () {
    final contact = _contact(
      'person-1',
      'José Álvarez',
      ContactKind.person,
      email: 'jose@example.com',
      emailKind: 'mobile',
      organization: 'Notees Lab',
    );
    final result = serializeContactsVCard([
      contact,
    ], now: DateTime.utc(2026, 12, 20));
    expect(result.text, contains('UID:urn:uuid:person-1\r\n'));
    expect(result.text, isNot(contains('TEL')));
    expect(result.text, contains('EMAIL;TYPE=cell:jose@example.com\r\n'));
    expect(result.text, contains('ORG:Notees Lab\r\n'));
    for (final line in result.text.split('\r\n')) {
      expect(line.length <= 75 || line.startsWith(' '), isTrue);
    }
    expect(result.text.contains('\n'), isTrue);
    expect(result.text.replaceAll('\r\n', '').contains('\n'), isFalse);
  });

  group('ContactsScreen', () {
    testWidgets(
      'search, kind filters, and filtered vCard export work together',
      (tester) async {
        final contacts = [
          _contact(
            'ada',
            'Ada Lovelace',
            ContactKind.person,
            email: 'ada@example.com',
            emailKind: 'work',
            organization: 'Notees Lab',
          ),
          _contact(
            'org',
            'Notees Lab',
            ContactKind.organization,
            email: 'hello@notees.org',
          ),
        ];
        String? exported;
        await tester.pumpWidget(
          MaterialApp(
            home: ContactsScreen(
              loader: () async => contacts,
              shareHandler: (text, losses) async => exported = text,
            ),
          ),
        );
        await tester.pumpAndSettle();
        expect(find.text('Ada Lovelace'), findsOneWidget);
        expect(find.text('Notees Lab'), findsWidgets);

        await tester.enterText(
          find.byKey(const ValueKey('contact-search')),
          'example.com',
        );
        await tester.pumpAndSettle();
        expect(find.text('Ada Lovelace'), findsOneWidget);
        expect(find.byKey(const ValueKey('contact-card-org')), findsNothing);
        await tester.tap(
          find.byKey(const ValueKey('contact-filter-organization')),
        );
        await tester.pumpAndSettle();
        expect(find.text('No matching contacts'), findsOneWidget);
        await tester.tap(find.byTooltip('Clear contact search'));
        await tester.pumpAndSettle();
        expect(find.byKey(const ValueKey('contact-card-org')), findsOneWidget);

        await tester.tap(find.byKey(const ValueKey('contact-export')));
        await tester.pumpAndSettle();
        expect(exported, isNotNull);
        expect(exported, contains('FN:Notees Lab\r\n'));
        expect(exported, contains('KIND:org\r\n'));
        expect(exported, isNot(contains('FN:Ada Lovelace')));
      },
    );

    testWidgets('create and channel edit call the real draft contracts', (
      tester,
    ) async {
      final contacts = <ContactEntry>[];
      String? createdTitle;
      ContactChannel? saved;
      await tester.pumpWidget(
        MaterialApp(
          home: ContactsScreen(
            loader: () async => contacts,
            creator: ({required title, required kind, email, phone}) async {
              createdTitle = title;
              final entry = _contact('new', title, kind, email: email?.text);
              contacts.add(entry);
              return 'new';
            },
            channelSaver: (nodeId, schemaId, channel) async => saved = channel,
            opener: (_) async {},
          ),
        ),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('contact-create')));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const ValueKey('contact-name-input')),
        'Grace Hopper',
      );
      await tester.enterText(
        find.byKey(const ValueKey('contact-email-input')),
        'grace@example.com',
      );
      await tester.tap(find.byKey(const ValueKey('contact-create-save')));
      await tester.pumpAndSettle();
      expect(createdTitle, 'Grace Hopper');

      await tester.tap(find.byTooltip('Edit channels for Grace Hopper'));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('add-email-new')));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const ValueKey('channel-text-input')),
        'grace@example.com',
      );
      await tester.tap(find.byKey(const ValueKey('channel-kind-input')));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Mobile').last);
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('channel-save')));
      await tester.pumpAndSettle();
      expect(saved?.text, 'grace@example.com');
      expect(saved?.kind, 'mobile');
    });
  });
}
