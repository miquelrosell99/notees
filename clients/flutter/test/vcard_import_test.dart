import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/constants/system.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_repository.dart';
import 'package:notees/domain/models/contact_entry.dart';
import 'package:notees/domain/services/contact_service.dart';
import 'package:notees/domain/services/local_workspace_seed.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:notees/domain/services/vcard_import.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const _ada = '''BEGIN:VCARD\r
VERSION:4.0\r
UID:ada-1\r
FN:Ada Lovelace\r
N:Lovelace;Ada;;;\r
ORG:Notees Lab\r
TITLE:Mathematician\r
EMAIL;TYPE=work:ada@example.com\r
TEL;TYPE=cell:+34 600 000 000\r
URL:https://example.com\r
END:VCARD\r
''';
const _lab = '''BEGIN:VCARD\r
VERSION:4.0\r
UID:lab-1\r
FN:Notees Lab\r
KIND:org\r
EMAIL;TYPE=work:hello@notees.org\r
END:VCARD\r
''';
const _document = '$_ada$_lab';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  late AppDatabase database;
  late SyncV2Service sync;
  late NodeRepository repo;
  late ContactService contacts;
  late VCardImportService importer;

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
    repo = NodeRepository(dio: Dio(), syncService: sync);
    contacts = ContactService(repo);
    importer = VCardImportService(repo);
  });

  tearDown(() async {
    await database.close();
    AppDatabase.reset();
  });

  test('folded vCards parse channels and custom qualifiers', () {
    final parsed = parseVCardDocument(
      'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:José Álvarez\r\nitem1.EMAIL;TYPE="cell,voice":jose@example.com\r\nTEL;WORK;VOICE:+1 555 0100\r\nNOTE;ENCODING=QUOTED-PRINTABLE;CHARSET=UTF-8:Jos=C3=A9\r\nEND:VCARD\r\n',
    );
    expect(parsed.issues, isEmpty);
    final contact = mapVCardContacts(parsed.cards).single;
    expect(contact.title, 'José Álvarez');
    expect(contact.emails.single.kind, 'mobile');
    expect(contact.phones.single.kind, 'work');
    expect(contact.losses, contains('NOTE not supported — value not imported'));
  });

  test(
    'create and apply is idempotent with organization and external UIDs',
    () async {
      final plan = await importer.plan(_document);
      expect(plan.creates, hasLength(2));
      expect(plan.malformed, isEmpty);
      expect(plan.duplicates, isEmpty);
      await importer.apply(plan);

      final created = await contacts.listContacts();
      expect(created, hasLength(2));
      final ada = created.singleWhere(
        (contact) => contact.title == 'Ada Lovelace',
      );
      final lab = created.singleWhere(
        (contact) => contact.title == 'Notees Lab',
      );
      expect(ada.kind, ContactKind.person);
      expect(ada.organizations, ['Notees Lab']);
      expect(ada.externalKey, 'ada-1');
      expect(ada.emails.single.kind, 'work');
      expect(ada.phones.single.kind, 'mobile');
      expect(lab.kind, ContactKind.organization);

      final second = await importer.plan(_document);
      expect(second.ops, isEmpty);
      expect(second.creates, isEmpty);
      expect(second.fills, isEmpty);
    },
  );

  test('native export UID reconciles onto the original node', () async {
    final id = await contacts.createContact(
      title: 'Native Contact',
      kind: ContactKind.person,
      email: const ContactChannel(
        elementId: '',
        idx: 0,
        text: 'native@example.com',
        kind: 'work',
      ),
    );
    final native = (await contacts.listContacts()).singleWhere(
      (contact) => contact.id == id,
    );
    final exported = await contacts.exportContacts([native]);
    final plan = await importer.plan(exported.text);
    expect(plan.creates, isEmpty);
    expect(plan.fills, isEmpty);
    expect(plan.ops, hasLength(1));
    expect(plan.ops.single.kind, 'setExternalRef');
    await importer.apply(plan);
    expect(await repo.resolveExternalRef('${vcardRefPrefix}urn:uuid:$id'), id);
  });

  test(
    'preview keeps conflicts by default and source-wins replaces explicitly',
    () async {
      await importer.apply(await importer.plan(_document));
      final ada = (await contacts.listContacts()).singleWhere(
        (contact) => contact.title == 'Ada Lovelace',
      );
      await contacts.setChannel(
        ada.id,
        SystemPropertyUuids.email,
        ContactChannel(
          elementId: ada.emails.single.elementId,
          idx: ada.emails.single.idx,
          text: 'local@example.com',
          kind: 'home',
          metadata: ada.emails.single.metadata,
        ),
      );
      await sync.setPropertyValue(
        objectId: ada.id,
        propertySchemaId: SystemPropertyUuids.jobTitle,
        value: 'Local role',
      );

      final conflicted = _document.replaceAll('Ada Lovelace', 'Ada Changed');
      final kept = await importer.plan(conflicted);
      expect(
        kept.conflicts.map((conflict) => conflict.field),
        containsAll(['title', 'jobTitle', 'email']),
      );
      expect(
        kept.conflicts.every((conflict) => conflict.resolution == 'kept'),
        isTrue,
      );

      final replaced = await importer.plan(conflicted, sourceWins: true);
      expect(
        replaced.conflicts.every(
          (conflict) => conflict.resolution == 'replaced',
        ),
        isTrue,
      );
      await importer.apply(replaced);
      final changed = (await contacts.listContacts()).singleWhere(
        (contact) => contact.id == ada.id,
      );
      expect(changed.title, 'Ada Changed');
      expect(changed.jobTitle, 'Mathematician');
      expect(changed.emails.single.text, 'ada@example.com');
      expect(changed.emails.single.kind, 'work');

      final vanished = await importer.plan(_lab);
      expect(
        vanished.vanished.map((entry) => entry.title),
        contains('Ada Changed'),
      );
      expect(
        (await contacts.listContacts()).map((contact) => contact.id),
        contains(ada.id),
      );
    },
  );

  test(
    'changed UID-less identity creates and reports a possible duplicate',
    () async {
      await importer.apply(await importer.plan(_document));
      final duplicate = await importer.plan(
        'BEGIN:VCARD\nVERSION:4.0\nFN:Ada Lovelace\nEMAIL:other@example.com\nEND:VCARD\n',
      );
      expect(duplicate.creates, hasLength(1));
      expect(
        duplicate.duplicates.map((entry) => entry.reason),
        contains('same display name'),
      );
    },
  );
}
