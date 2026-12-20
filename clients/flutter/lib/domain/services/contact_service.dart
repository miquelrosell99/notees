import 'package:uuid/uuid.dart';

import '../../core/constants/system.dart';
import '../../core/utils/ast_builder.dart';
import '../../data/repositories/node_cache_repository.dart';
import '../../data/repositories/node_repository.dart';
import '../models/contact_entry.dart';
import '../models/relay/operation_payloads.dart';

class ContactService {
  const ContactService(this._repo);

  final NodeRepository _repo;

  Future<List<ContactEntry>> listContacts() async {
    final nodes = [
      ...await _repo.fetchClassMembers(SystemClassUuids.agent),
      ...await _repo.fetchClassMembers(SystemClassUuids.person),
      ...await _repo.fetchClassMembers(SystemClassUuids.organization),
    ];
    final byId = <String, ContactEntry>{};
    for (final node in nodes) {
      byId[node.uuid] = await _readContact(node.uuid);
    }
    final contacts = byId.values.toList();
    contacts.sort((a, b) {
      final byTitle = a.title.toLowerCase().compareTo(b.title.toLowerCase());
      return byTitle != 0 ? byTitle : a.id.compareTo(b.id);
    });
    return contacts;
  }

  Future<ContactEntry> _readContact(String nodeId) async {
    final node = (await _repo.getCachedNode(nodeId))!;
    final rows = await _repo.fetchEffectiveProperties(nodeId);
    final organizations = <String>[];
    for (final row in rows.where(
      (row) =>
          row.propertySchemaId == SystemPropertyUuids.worksAt &&
          row.source == 'authored',
    )) {
      final ref = row.value is Map ? row.value['nodeId'] : row.value;
      if (ref is! String) continue;
      final organization = await _repo.getCachedNode(ref);
      if (organization != null) organizations.add(organization.displayName);
    }
    final externalRefs = await _repo.fetchExternalRefsOf(nodeId);
    final vcardRef = externalRefs
        .where((ref) => ref.startsWith(vcardRefPrefix))
        .firstOrNull;
    return ContactEntry(
      node: node,
      kind: contactKindOf(node.classesUuid),
      emails: await _channels(rows, SystemPropertyUuids.email),
      phones: await _channels(rows, SystemPropertyUuids.phone),
      addresses: await _channels(rows, SystemPropertyUuids.address),
      organizations: organizations,
      givenName: await _scalar(rows, SystemPropertyUuids.givenName),
      familyName: await _scalar(rows, SystemPropertyUuids.familyName),
      jobTitle: await _scalar(rows, SystemPropertyUuids.jobTitle),
      website: await _scalar(rows, SystemPropertyUuids.website),
      externalKey: vcardRef?.substring(vcardRefPrefix.length),
    );
  }

  Future<List<ContactChannel>> _channels(
    List<EffectiveProperty> rows,
    String schemaId,
  ) async {
    final channels = <ContactChannel>[];
    for (final row in rows.where(
      (row) => row.propertySchemaId == schemaId && row.source == 'authored',
    )) {
      final text = await _repo.resolveRepeatText(row.value);
      if (text == null || text.trim().isEmpty) continue;
      final metadata = row.metadata is Map<String, dynamic>
          ? Map<String, dynamic>.from(row.metadata as Map<String, dynamic>)
          : <String, dynamic>{};
      final kind = metadata['kind'] is String
          ? metadata['kind'] as String
          : null;
      channels.add(
        ContactChannel(
          elementId: row.elementId,
          idx: row.idx,
          text: text,
          kind: kind?.trim().isEmpty == true ? null : kind,
          metadata: metadata,
        ),
      );
    }
    channels.sort(
      (a, b) => a.idx != b.idx
          ? a.idx.compareTo(b.idx)
          : a.elementId.compareTo(b.elementId),
    );
    return channels;
  }

  Future<String?> _scalar(List<EffectiveProperty> rows, String schemaId) async {
    for (final row in rows.where(
      (row) => row.propertySchemaId == schemaId && row.source == 'authored',
    )) {
      final text = await _repo.resolveRepeatText(row.value);
      if (text != null && text.trim().isNotEmpty) return text;
    }
    return null;
  }

  Future<String> createContact({
    required String title,
    required ContactKind kind,
    ContactChannel? email,
    ContactChannel? phone,
  }) async {
    final nodeId = const Uuid().v7();
    final classId = switch (kind) {
      ContactKind.person => SystemClassUuids.person,
      ContactKind.organization => SystemClassUuids.organization,
      ContactKind.agent => SystemClassUuids.agent,
    };
    await _repo.syncService!.emitLocal(
      opType: 'object.create',
      payload: OperationPayloads.objectCreate(
        objectId: nodeId,
        isEmbedded: false,
        classIds: [classId],
        contentAst: AstBuilder.parseInline(title.trim()),
      ),
      affectedNodeIds: [nodeId],
    );
    if (email != null && email.text.trim().isNotEmpty) {
      await setChannel(nodeId, SystemPropertyUuids.email, email);
    }
    if (phone != null && phone.text.trim().isNotEmpty) {
      await setChannel(nodeId, SystemPropertyUuids.phone, phone);
    }
    await _repo.syncService!.flush();
    return nodeId;
  }

  Future<void> setChannel(
    String nodeId,
    String schemaId,
    ContactChannel channel,
  ) async {
    final rows = await _repo.fetchEffectiveProperties(nodeId);
    final existing = rows.where(
      (row) => row.propertySchemaId == schemaId && row.source == 'authored',
    );
    final isNew = channel.elementId.isEmpty;
    final idx = isNew
        ? existing.fold<int>(
                -1,
                (best, row) => row.idx > best ? row.idx : best,
              ) +
              1
        : channel.idx;
    final metadata = Map<String, dynamic>.from(channel.metadata);
    final kind = channel.kind?.trim();
    if (kind == null || kind.isEmpty) {
      metadata.remove('kind');
    } else {
      metadata['kind'] = kind;
    }
    await _repo.syncService!.setPropertyValue(
      objectId: nodeId,
      propertySchemaId: schemaId,
      value: channel.text.trim(),
      idx: idx,
      elementId: isNew ? const Uuid().v7() : channel.elementId,
      metadata: metadata.isEmpty ? null : metadata,
    );
    await _repo.syncService!.flush();
  }

  Future<void> removeChannel(
    String nodeId,
    String schemaId,
    ContactChannel channel,
  ) async {
    await _repo.syncService!.unsetPropertyValue(
      objectId: nodeId,
      propertySchemaId: schemaId,
      elementId: channel.elementId,
      idx: channel.idx,
    );
    await _repo.syncService!.flush();
  }

  Future<VCardExportResult> exportContacts(
    Iterable<ContactEntry> contacts, {
    DateTime? now,
  }) async => serializeContactsVCard(contacts, now: now ?? DateTime.now().toUtc());
}
