import 'dart:convert';

import 'package:diacritic/diacritic.dart';
import 'package:uuid/uuid.dart';

import '../../core/constants/system.dart';
import '../../core/utils/ast_builder.dart';
import '../../data/repositories/node_repository.dart';
import '../models/contact_entry.dart';
import '../models/relay/operation_payloads.dart';
import 'undo_journal.dart';
import 'contact_service.dart';

class VCardProperty {
  const VCardProperty(this.name, this.params, this.value);

  final String name;
  final Map<String, List<String>> params;
  final String value;
}

class ParsedVCard {
  const ParsedVCard(this.index, this.version, this.properties);

  final int index;
  final String version;
  final List<VCardProperty> properties;
}

class VCardParseIssue {
  const VCardParseIssue(this.index, this.message);

  final int index;
  final String message;
}

class VCardImportCard {
  const VCardImportCard({
    required this.index,
    required this.kind,
    required this.title,
    required this.givenName,
    required this.familyName,
    required this.jobTitle,
    required this.organization,
    required this.website,
    required this.emails,
    required this.phones,
    required this.addresses,
    required this.uid,
    required this.rev,
    required this.losses,
  });

  final int index;
  final ContactKind kind;
  final String title;
  final String? givenName;
  final String? familyName;
  final String? jobTitle;
  final String? organization;
  final String? website;
  final List<ContactChannel> emails;
  final List<ContactChannel> phones;
  final List<ContactChannel> addresses;
  final String? uid;
  final String? rev;
  final List<String> losses;

  String get externalKey =>
      uid?.isNotEmpty == true ? uid! : 'fp:${contactFingerprint(this)}';
}

class VCardParseResult {
  const VCardParseResult(this.cards, this.issues);

  final List<ParsedVCard> cards;
  final List<VCardParseIssue> issues;
}

VCardParseResult parseVCardDocument(String text) {
  final unfolded = <String>[];
  for (final line in text.split(RegExp(r'\r\n|\r|\n'))) {
    if ((line.startsWith(' ') || line.startsWith('\t')) &&
        unfolded.isNotEmpty) {
      unfolded[unfolded.length - 1] += line.substring(1);
    } else {
      unfolded.add(line);
    }
  }
  final cards = <ParsedVCard>[];
  final issues = <VCardParseIssue>[];
  var current = <VCardProperty>[];
  var inside = false;
  var index = 0;
  for (var lineNumber = 0; lineNumber < unfolded.length; lineNumber++) {
    final line = unfolded[lineNumber];
    if (line.trim().isEmpty) continue;
    final property = _parseVCardLine(line);
    if (property == null) {
      if (inside) {
        issues.add(
          VCardParseIssue(index, 'unparseable line ${lineNumber + 1}'),
        );
      }
      continue;
    }
    if (property.name == 'BEGIN' && property.value.toUpperCase() == 'VCARD') {
      if (inside) {
        issues.add(
          VCardParseIssue(
            index,
            'nested BEGIN:VCARD — previous card truncated',
          ),
        );
      }
      inside = true;
      index += 1;
      current = <VCardProperty>[];
      continue;
    }
    if (property.name == 'END' && property.value.toUpperCase() == 'VCARD') {
      if (inside) {
        final version = _first(current, 'VERSION')?.value.trim() ?? '';
        if (version == '4.0' || version.startsWith('3.')) {
          cards.add(ParsedVCard(index, version, current));
        } else {
          issues.add(
            VCardParseIssue(
              index,
              version.isEmpty
                  ? 'missing VERSION — only vCard 3.x and 4.0 import'
                  : 'unsupported VERSION $version — only vCard 3.x and 4.0 import',
            ),
          );
        }
        inside = false;
      }
      continue;
    }
    if (inside) current.add(property);
  }
  if (inside) {
    issues.add(VCardParseIssue(index, 'unterminated card — missing END:VCARD'));
  }
  return VCardParseResult(cards, issues);
}

VCardProperty? _parseVCardLine(String line) {
  final split = _splitOutsideQuotes(line, ':', limit: 1);
  if (split.length < 2) return null;
  final head = _splitOutsideQuotes(split[0], ';');
  if (head.isEmpty || head.first.trim().isEmpty) return null;
  final rawName = head.first.trim();
  final name = rawName.substring(rawName.lastIndexOf('.') + 1).toUpperCase();
  final params = <String, List<String>>{};
  for (final segment in head.skip(1)) {
    final equals = segment.indexOf('=');
    if (equals < 0) {
      final bare = segment.trim().replaceAll('"', '');
      if (bare.isNotEmpty) (params['TYPE'] ??= []).add(bare);
      continue;
    }
    final key = segment.substring(0, equals).trim().toUpperCase();
    final raw = segment.substring(equals + 1);
    final values = _splitOutsideQuotes(raw, ',')
        .expand((part) => part.trim().replaceAll('"', '').split(','))
        .map((value) => value.trim())
        .where((value) => value.isNotEmpty)
        .toList();
    (params[key] ??= []).addAll(values);
  }
  final encoding = params['ENCODING'] ?? const [];
  final value =
      encoding.any((value) => value.toUpperCase() == 'QUOTED-PRINTABLE')
      ? _decodeQuotedPrintable(
          split[1],
          (params['CHARSET']?.firstOrNull ?? '').toLowerCase(),
        )
      : _unescapeVCard(split[1]);
  return VCardProperty(name, params, value);
}

List<String> _splitOutsideQuotes(String input, String separator, {int? limit}) {
  final parts = <String>[];
  var current = '';
  var quoted = false;
  for (var index = 0; index < input.length; index++) {
    final char = input[index];
    if (char == '"') {
      quoted = !quoted;
      current += char;
    } else if (char == separator &&
        !quoted &&
        (limit == null || parts.length < limit)) {
      parts.add(current);
      current = '';
    } else {
      current += char;
    }
  }
  parts.add(current);
  return parts;
}

String _unescapeVCard(String value) {
  final out = StringBuffer();
  for (var index = 0; index < value.length; index++) {
    final char = value[index];
    if (char == '\\' && index + 1 < value.length) {
      final next = value[index + 1];
      if (next == 'n' || next == 'N') {
        out.write('\n');
        index++;
        continue;
      }
      if (next == ',' || next == ';' || next == '\\' || next == ':') {
        out.write(next);
        index++;
        continue;
      }
    }
    out.write(char);
  }
  return out.toString();
}

String _decodeQuotedPrintable(String value, String charset) {
  final joined = value.replaceAll(RegExp(r'=\r?\n'), '');
  final bytes = <int>[];
  for (var index = 0; index < joined.length; index++) {
    if (joined[index] == '=' && index + 2 < joined.length) {
      final hex = joined.substring(index + 1, index + 3);
      if (RegExp(r'^[0-9A-Fa-f]{2}$').hasMatch(hex)) {
        bytes.add(int.parse(hex, radix: 16));
        index += 2;
        continue;
      }
    }
    bytes.add(joined.codeUnitAt(index) & 0xff);
  }
  return charset == 'iso-8859-1' ? latin1.decode(bytes) : utf8.decode(bytes);
}

List<VCardImportCard> mapVCardContacts(List<ParsedVCard> cards) {
  return [for (final card in cards) _mapVCardContact(card)];
}

VCardImportCard _mapVCardContact(ParsedVCard card) {
  final losses = <String>[];
  final kindValue =
      _first(card.properties, 'KIND')?.value.trim().toLowerCase() ?? '';
  final kind = kindValue == 'org'
      ? ContactKind.organization
      : kindValue.isEmpty || kindValue == 'individual' || kindValue == 'person'
      ? ContactKind.person
      : ContactKind.agent;
  if (kind == ContactKind.agent) {
    losses.add(
      'KIND "$kindValue" has no contact class — imported as a bare agent',
    );
  }
  String? givenName;
  String? familyName;
  final n = _first(card.properties, 'N');
  if (n != null) {
    final parts = n.value.split(';').map((part) => part.trim()).toList();
    familyName = parts.isEmpty || parts[0].isEmpty ? null : parts[0];
    givenName = parts.length < 2 || parts[1].isEmpty ? null : parts[1];
    if (parts.length > 2 && parts[2].isNotEmpty) {
      losses.add('N additional name "${parts[2]}" not mapped');
    }
    if (parts.length > 3 && parts[3].isNotEmpty) {
      losses.add('N prefix "${parts[3]}" not mapped');
    }
    if (parts.length > 4 && parts[4].isNotEmpty) {
      losses.add('N suffix "${parts[4]}" not mapped');
    }
  }
  final org = _first(card.properties, 'ORG');
  final organization = org == null || _components(org.value).first.isEmpty
      ? null
      : _components(org.value).first;
  if (org != null &&
      _components(org.value).length > 1 &&
      _components(org.value)[1].isNotEmpty) {
    losses.add('ORG department "${_components(org.value)[1]}" not mapped');
  }
  final emails = _channels(card.properties, 'EMAIL', losses);
  final phones = _channels(card.properties, 'TEL', losses);
  final addresses = _channels(card.properties, 'ADR', losses);
  final urls = _all(card.properties, 'URL')
      .map((property) => property.value.trim())
      .where((value) => value.isNotEmpty)
      .toList();
  final website = urls.isEmpty ? null : urls.first;
  for (final extra in urls.skip(1)) {
    losses.add('URL "$extra" not mapped (Website is single-value)');
  }
  final fn = _first(card.properties, 'FN')?.value.trim() ?? '';
  final splitName = [givenName, familyName].whereType<String>().join(' ');
  final title = fn.isNotEmpty
      ? fn
      : splitName.isNotEmpty
      ? splitName
      : kind == ContactKind.organization && organization != null
      ? organization
      : emails.isEmpty
      ? ''
      : emails.first.text;
  if (fn.isEmpty) {
    losses.add(
      title.isEmpty
          ? 'FN missing and nothing to derive a title from'
          : 'FN missing — title derived ("$title")',
    );
  }
  const mapped = {
    'FN',
    'N',
    'ORG',
    'TITLE',
    'EMAIL',
    'TEL',
    'ADR',
    'URL',
    'UID',
    'REV',
    'KIND',
    'VERSION',
    'PRODID',
  };
  final unsupported = <String>{};
  for (final property in card.properties) {
    if (!mapped.contains(property.name) && unsupported.add(property.name)) {
      losses.add('${property.name} not supported — value not imported');
    }
  }
  return VCardImportCard(
    index: card.index,
    kind: kind,
    title: title,
    givenName: givenName,
    familyName: familyName,
    jobTitle: _first(card.properties, 'TITLE')?.value.trim(),
    organization: kind == ContactKind.organization ? null : organization,
    website: website,
    emails: emails,
    phones: phones,
    addresses: addresses,
    uid: _first(card.properties, 'UID')?.value.trim(),
    rev: _first(card.properties, 'REV')?.value.trim(),
    losses: losses,
  );
}

VCardProperty? _first(List<VCardProperty> properties, String name) {
  for (final property in properties) {
    if (property.name == name) return property;
  }
  return null;
}

List<VCardProperty> _all(List<VCardProperty> properties, String name) =>
    properties.where((property) => property.name == name).toList();

List<String> _components(String value) =>
    value.split(';').map((part) => part.trim()).toList();

List<ContactChannel> _channels(
  List<VCardProperty> properties,
  String name,
  List<String> losses,
) {
  final channels = <ContactChannel>[];
  for (final property in _all(properties, name)) {
    final value = name == 'ADR'
        ? _components(
            property.value,
          ).where((part) => part.isNotEmpty).join(', ')
        : property.value.trim();
    if (value.isEmpty) continue;
    String? kind;
    for (final token in property.params['TYPE'] ?? const <String>[]) {
      final lower = token.toLowerCase();
      if (lower == 'cell' || lower == 'mobile') {
        kind ??= 'mobile';
      } else if (lower == 'work' ||
          lower == 'home' ||
          lower == 'fax' ||
          lower == 'pager') {
        kind ??= lower;
      } else if (lower == 'internet' ||
          lower == 'x400' ||
          lower == 'voice' ||
          lower == 'pref') {
        continue;
      } else if (kind == null) {
        kind = token;
      } else {
        losses.add(
          '$name: custom TYPE "$token" dropped (qualifier "$kind" kept)',
        );
      }
    }
    channels.add(
      ContactChannel(elementId: '', idx: 0, text: value, kind: kind),
    );
  }
  return channels;
}

String normalizeFingerprintField(String value) => removeDiacritics(
  value,
).toLowerCase().replaceAll(RegExp(r'\s+'), ' ').trim();

String contactFingerprint(VCardImportCard contact) {
  final emails =
      contact.emails
          .map((channel) => normalizeFingerprintField(channel.text))
          .toList()
        ..sort();
  final phones =
      contact.phones
          .map((channel) => channel.text.replaceAll(RegExp(r'\D'), ''))
          .where((digits) => digits.isNotEmpty)
          .toList()
        ..sort();
  final material = [
    normalizeFingerprintField(contact.title),
    normalizeFingerprintField(contact.familyName ?? ''),
    normalizeFingerprintField(contact.givenName ?? ''),
    normalizeFingerprintField(contact.organization ?? ''),
    emails.join('\u001f'),
    phones.join('\u001f'),
  ].join('\u001e');
  var hash = BigInt.parse('cbf29ce484222325', radix: 16);
  final prime = BigInt.parse('100000001b3', radix: 16);
  final mask = BigInt.parse('ffffffffffffffff', radix: 16);
  for (final unit in material.codeUnits) {
    hash = ((hash ^ BigInt.from(unit & 0xff)) * prime) & mask;
    hash = ((hash ^ BigInt.from(unit >> 8)) * prime) & mask;
  }
  return hash.toRadixString(16).padLeft(16, '0');
}

class VCardPlanOp {
  const VCardPlanOp.create(this.nodeId, this.classKind, this.title)
    : kind = 'create',
      propertySchemaId = null,
      value = null,
      idx = null,
      metadata = null,
      elementId = null,
      ref = null;

  const VCardPlanOp.updateTitle(this.nodeId, this.title)
    : kind = 'updateTitle',
      classKind = null,
      propertySchemaId = null,
      value = null,
      idx = null,
      metadata = null,
      elementId = null,
      ref = null;

  const VCardPlanOp.setProperty(
    this.nodeId,
    this.propertySchemaId,
    this.value, {
    required this.idx,
    this.metadata,
    this.elementId,
  }) : kind = 'setProperty',
       classKind = null,
       title = null,
       ref = null;

  const VCardPlanOp.unsetProperty(
    this.nodeId,
    this.propertySchemaId, {
    required this.idx,
    this.elementId,
  }) : kind = 'unsetProperty',
       classKind = null,
       title = null,
       value = null,
       metadata = null,
       ref = null;

  const VCardPlanOp.setExternalRef(this.ref, this.nodeId)
    : kind = 'setExternalRef',
      classKind = null,
      title = null,
      propertySchemaId = null,
      value = null,
      idx = null,
      metadata = null,
      elementId = null;

  final String kind;
  final String nodeId;
  final ContactKind? classKind;
  final String? title;
  final String? propertySchemaId;
  final dynamic value;
  final int? idx;
  final Map<String, dynamic>? metadata;
  final String? elementId;
  final String? ref;
}

class VCardPlannedCreate {
  const VCardPlannedCreate(this.nodeId, this.title, this.kind, this.rev);

  final String nodeId;
  final String title;
  final ContactKind kind;
  final String? rev;
}

class VCardPlannedFill {
  const VCardPlannedFill(this.nodeId, this.title, this.fields, this.rev);

  final String nodeId;
  final String title;
  final List<String> fields;
  final String? rev;
}

class VCardPlannedConflict {
  const VCardPlannedConflict(
    this.nodeId,
    this.title,
    this.field,
    this.current,
    this.incoming,
    this.resolution,
    this.rev,
  );

  final String nodeId;
  final String title;
  final String field;
  final String current;
  final String incoming;
  final String resolution;
  final String? rev;
}

class VCardPossibleDuplicate {
  const VCardPossibleDuplicate(
    this.incomingTitle,
    this.existingTitle,
    this.reason,
  );

  final String incomingTitle;
  final String existingTitle;
  final String reason;
}

class VCardVanishedEntry {
  const VCardVanishedEntry(this.ref, this.nodeId, this.title);

  final String ref;
  final String nodeId;
  final String title;
}

class VCardImportPlan {
  const VCardImportPlan({
    required this.creates,
    required this.fills,
    required this.conflicts,
    required this.duplicates,
    required this.losses,
    required this.vanished,
    required this.malformed,
    required this.ops,
  });

  final List<VCardPlannedCreate> creates;
  final List<VCardPlannedFill> fills;
  final List<VCardPlannedConflict> conflicts;
  final List<VCardPossibleDuplicate> duplicates;
  final List<({String title, List<String> entries})> losses;
  final List<VCardVanishedEntry> vanished;
  final List<VCardParseIssue> malformed;
  final List<VCardPlanOp> ops;

  bool get hasChanges => ops.isNotEmpty;
}

class VCardImportService {
  const VCardImportService(this._repo);

  final NodeRepository _repo;

  Future<VCardImportPlan> plan(String text, {bool sourceWins = false}) async {
    final parsed = parseVCardDocument(text);
    final imported = mapVCardContacts(parsed.cards);
    final existingContacts = await ContactService(_repo).listContacts();
    final byId = <String, ContactEntry>{};
    for (final contact in existingContacts) {
      if (byId.containsKey(contact.id)) {
        final current = byId[contact.id]!;
        byId[contact.id] = ContactEntry(
          node: current.node,
          kind: current.kind,
          emails: [...current.emails, ...contact.emails],
          phones: [...current.phones, ...contact.phones],
          addresses: [...current.addresses, ...contact.addresses],
          organizations: [...current.organizations, ...contact.organizations],
          givenName: current.givenName ?? contact.givenName,
          familyName: current.familyName ?? contact.familyName,
          jobTitle: current.jobTitle ?? contact.jobTitle,
          website: current.website ?? contact.website,
          externalKey: current.externalKey ?? contact.externalKey,
        );
      } else {
        byId[contact.id] = contact;
      }
    }
    final mappedRefs = await _repo.fetchExternalRefsByPrefix(vcardRefPrefix);
    final refNodeIds = <String, String>{};
    for (final entry in mappedRefs) {
      refNodeIds[entry.ref] = entry.nodeId;
    }
    final creates = <VCardPlannedCreate>[];
    final fills = <VCardPlannedFill>[];
    final conflicts = <VCardPlannedConflict>[];
    final duplicates = <VCardPossibleDuplicate>[];
    final losses = <({String title, List<String> entries})>[];
    final vanished = <VCardVanishedEntry>[];
    final malformed = <VCardParseIssue>[...parsed.issues];
    final ops = <VCardPlanOp>[];
    final resolved = <String, String>{};
    final seenRefs = <String>{};
    final orgByName = <String, String>{
      for (final contact in byId.values)
        if (contact.kind == ContactKind.organization)
          normalizeFingerprintField(contact.title): contact.id,
    };
    final duplicateIndex = <({String id, String title, Set<String> emails})>[
      for (final contact in byId.values)
        (
          id: contact.id,
          title: contact.title,
          emails: contact.emails
              .map((channel) => normalizeFingerprintField(channel.text))
              .toSet(),
        ),
    ];

    void reportDuplicates(VCardImportCard contact, String selfId) {
      final title = normalizeFingerprintField(contact.title);
      final emails = contact.emails
          .map((channel) => normalizeFingerprintField(channel.text))
          .toSet();
      for (final candidate in duplicateIndex) {
        if (candidate.id == selfId) continue;
        if (title.isNotEmpty &&
            normalizeFingerprintField(candidate.title) == title) {
          duplicates.add(
            VCardPossibleDuplicate(
              contact.title,
              candidate.title,
              'same display name',
            ),
          );
          return;
        }
        final shared = emails.where(candidate.emails.contains).firstOrNull;
        if (shared != null) {
          duplicates.add(
            VCardPossibleDuplicate(
              contact.title,
              candidate.title,
              'shared email $shared',
            ),
          );
          return;
        }
      }
    }

    String resolveOrganization(String name) {
      final normalized = normalizeFingerprintField(name);
      final existing = orgByName[normalized];
      if (existing != null) return existing;
      final id = const Uuid().v7();
      orgByName[normalized] = id;
      creates.add(VCardPlannedCreate(id, name, ContactKind.organization, null));
      ops.add(VCardPlanOp.create(id, ContactKind.organization, name));
      duplicateIndex.add((id: id, title: name, emails: <String>{}));
      return id;
    }

    void addScalar(
      VCardImportCard contact,
      ContactEntry? existing,
      String schemaId,
      String? value,
      String field,
      List<String> filled,
    ) {
      if (value == null) return;
      final current = switch (schemaId) {
        SystemPropertyUuids.givenName => existing?.givenName,
        SystemPropertyUuids.familyName => existing?.familyName,
        SystemPropertyUuids.jobTitle => existing?.jobTitle,
        SystemPropertyUuids.website => existing?.website,
        _ => null,
      };
      if (existing == null || current == null || current.trim().isEmpty) {
        ops.add(
          VCardPlanOp.setProperty(
            existing?.id ?? resolved[contact.externalKey]!,
            schemaId,
            value,
            idx: 0,
          ),
        );
        filled.add(field);
      } else if (normalizeFingerprintField(current) !=
          normalizeFingerprintField(value)) {
        conflicts.add(
          VCardPlannedConflict(
            existing.id,
            existing.title,
            field,
            current,
            value,
            sourceWins ? 'replaced' : 'kept',
            contact.rev,
          ),
        );
        if (sourceWins) {
          ops.add(
            VCardPlanOp.setProperty(existing.id, schemaId, value, idx: 0),
          );
        }
      }
    }

    void addChannels(
      VCardImportCard contact,
      ContactEntry? existing,
      String schemaId,
      List<ContactChannel> incoming,
      String field,
      List<String> filled,
    ) {
      if (incoming.isEmpty) return;
      final nodeId = existing?.id ?? resolved[contact.externalKey]!;
      final current = switch (schemaId) {
        SystemPropertyUuids.email =>
          existing?.emails ?? const <ContactChannel>[],
        SystemPropertyUuids.phone =>
          existing?.phones ?? const <ContactChannel>[],
        _ => existing?.addresses ?? const <ContactChannel>[],
      };
      String key(ContactChannel channel) =>
          '${schemaId == SystemPropertyUuids.phone ? channel.text.replaceAll(RegExp(r'\D'), '') : normalizeFingerprintField(channel.text)}${channel.kind ?? ''}';
      final currentKeys = current.map(key).toList()..sort();
      final incomingKeys = incoming.map(key).toList()..sort();
      if (current.isNotEmpty &&
          currentKeys.join('|') == incomingKeys.join('|')) {
        return;
      }
      if (current.isNotEmpty) {
        String summarize(List<ContactChannel> channels) => channels
            .map(
              (channel) => channel.kind == null
                  ? channel.text
                  : '${channel.text} (${channel.kind})',
            )
            .join(', ');
        conflicts.add(
          VCardPlannedConflict(
            nodeId,
            existing!.title,
            field,
            summarize(current),
            summarize(incoming),
            sourceWins ? 'replaced' : 'kept',
            contact.rev,
          ),
        );
        if (!sourceWins) return;
        for (final channel in current) {
          ops.add(
            VCardPlanOp.unsetProperty(
              nodeId,
              schemaId,
              idx: channel.idx,
              elementId: channel.elementId,
            ),
          );
        }
      }
      for (var index = 0; index < incoming.length; index++) {
        final channel = incoming[index];
        ops.add(
          VCardPlanOp.setProperty(
            nodeId,
            schemaId,
            channel.text,
            idx: index,
            metadata: channel.kind == null ? null : {'kind': channel.kind},
            elementId: const Uuid().v7(),
          ),
        );
      }
      if (current.isEmpty) filled.add('$field ×${incoming.length}');
    }

    for (final contact in imported) {
      final ref = '$vcardRefPrefix${contact.externalKey}';
      seenRefs.add(ref);
      if (contact.losses.isNotEmpty) {
        losses.add((
          title: contact.title.isEmpty
              ? 'card ${contact.index}'
              : contact.title,
          entries: contact.losses,
        ));
      }
      final priorInFile = resolved[contact.externalKey];
      var mappedId = priorInFile ?? refNodeIds[ref];
      var existing = mappedId == null ? null : byId[mappedId];
      if (mappedId != null && existing == null) {
        final selfMatch = RegExp(
          r'^urn:uuid:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$',
          caseSensitive: false,
        ).firstMatch(contact.uid ?? '');
        if (selfMatch != null && byId.containsKey(selfMatch.group(1))) {
          mappedId = selfMatch.group(1)!;
          existing = byId[mappedId];
          ops.add(VCardPlanOp.setExternalRef(ref, mappedId));
        }
      } else if (mappedId == null && contact.uid != null) {
        final selfMatch = RegExp(
          r'^urn:uuid:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$',
          caseSensitive: false,
        ).firstMatch(contact.uid!);
        if (selfMatch != null && byId.containsKey(selfMatch.group(1))) {
          mappedId = selfMatch.group(1)!;
          existing = byId[mappedId];
          ops.add(VCardPlanOp.setExternalRef(ref, mappedId));
        }
      }
      if (mappedId == null &&
          contact.kind == ContactKind.organization &&
          contact.title.isNotEmpty) {
        final byName = orgByName[normalizeFingerprintField(contact.title)];
        if (byName != null) {
          mappedId = byName;
          existing = byId[mappedId];
          ops.add(VCardPlanOp.setExternalRef(ref, mappedId));
        }
      }
      if (mappedId == null && contact.title.isEmpty) {
        malformed.add(
          VCardParseIssue(
            contact.index,
            'no usable title (FN/N/email all empty) — skipped',
          ),
        );
        continue;
      }
      if (mappedId == null) {
        mappedId = const Uuid().v7();
        creates.add(
          VCardPlannedCreate(
            mappedId,
            contact.title,
            contact.kind,
            contact.rev,
          ),
        );
        ops.add(VCardPlanOp.create(mappedId, contact.kind, contact.title));
        ops.add(VCardPlanOp.setExternalRef(ref, mappedId));
      }
      resolved[contact.externalKey] = mappedId;
      if (priorInFile != null) {
        duplicates.add(
          VCardPossibleDuplicate(
            contact.title,
            existing?.title ?? mappedId,
            'duplicate card in the same file',
          ),
        );
      }

      final filled = <String>[];
      if (existing != null) {
        if (contact.kind != ContactKind.agent &&
            existing.kind != ContactKind.agent &&
            contact.kind != existing.kind) {
          losses.add((
            title: contact.title,
            entries: [
              'card kind "${contact.kind}" disagrees with node class "${existing.kind}" — class left unchanged',
            ],
          ));
        }
        if (contact.title.isNotEmpty &&
            existing.title.isNotEmpty &&
            existing.title != 'Untitled' &&
            normalizeFingerprintField(existing.title) !=
                normalizeFingerprintField(contact.title)) {
          conflicts.add(
            VCardPlannedConflict(
              existing.id,
              existing.title,
              'title',
              existing.title,
              contact.title,
              sourceWins ? 'replaced' : 'kept',
              contact.rev,
            ),
          );
          if (sourceWins) {
            ops.add(VCardPlanOp.updateTitle(existing.id, contact.title));
          }
        } else if (contact.title.isNotEmpty &&
            (existing.title.isEmpty || existing.title == 'Untitled')) {
          ops.add(VCardPlanOp.updateTitle(existing.id, contact.title));
          filled.add('title');
        }
      }
      addScalar(
        contact,
        existing,
        SystemPropertyUuids.givenName,
        contact.givenName,
        'givenName',
        filled,
      );
      addScalar(
        contact,
        existing,
        SystemPropertyUuids.familyName,
        contact.familyName,
        'familyName',
        filled,
      );
      addScalar(
        contact,
        existing,
        SystemPropertyUuids.jobTitle,
        contact.jobTitle,
        'jobTitle',
        filled,
      );
      addScalar(
        contact,
        existing,
        SystemPropertyUuids.website,
        contact.website,
        'website',
        filled,
      );
      addChannels(
        contact,
        existing,
        SystemPropertyUuids.email,
        contact.emails,
        'email',
        filled,
      );
      addChannels(
        contact,
        existing,
        SystemPropertyUuids.phone,
        contact.phones,
        'phone',
        filled,
      );
      addChannels(
        contact,
        existing,
        SystemPropertyUuids.address,
        contact.addresses,
        'address',
        filled,
      );
      if (contact.organization != null) {
        final hasOrg =
            existing?.organizations.any(
              (title) =>
                  normalizeFingerprintField(title) ==
                  normalizeFingerprintField(contact.organization!),
            ) ??
            false;
        if (!hasOrg) {
          if (existing != null && existing.organizations.isNotEmpty) {
            conflicts.add(
              VCardPlannedConflict(
                existing.id,
                existing.title,
                'worksAt',
                existing.organizations.join(', '),
                contact.organization!,
                sourceWins ? 'replaced' : 'kept',
                contact.rev,
              ),
            );
            if (!sourceWins) continue;
          }
          final organizationId = resolveOrganization(contact.organization!);
          ops.add(
            VCardPlanOp.setProperty(
              mappedId,
              SystemPropertyUuids.worksAt,
              {'nodeId': organizationId},
              idx: existing?.organizations.length ?? 0,
              elementId: const Uuid().v7(),
            ),
          );
          filled.add('worksAt ${contact.organization}');
        }
      }
      if (filled.isNotEmpty) {
        fills.add(
          VCardPlannedFill(
            mappedId,
            existing?.title ?? contact.title,
            filled,
            contact.rev,
          ),
        );
      }
      if (existing == null) {
        reportDuplicates(contact, mappedId);
        duplicateIndex.add((
          id: mappedId,
          title: contact.title,
          emails: contact.emails
              .map((channel) => normalizeFingerprintField(channel.text))
              .toSet(),
        ));
      }
    }

    for (final entry in mappedRefs) {
      if (seenRefs.contains(entry.ref)) continue;
      vanished.add(
        VCardVanishedEntry(
          entry.ref,
          entry.nodeId,
          byId[entry.nodeId]?.title ?? entry.nodeId,
        ),
      );
    }
    return VCardImportPlan(
      creates: creates,
      fills: fills,
      conflicts: conflicts,
      duplicates: duplicates,
      losses: losses,
      vanished: vanished,
      malformed: malformed,
      ops: ops,
    );
  }

  Future<void> apply(VCardImportPlan plan) async {
    if (plan.ops.isEmpty) return;
    final specs = <UndoOpSpec>[];
    for (final op in plan.ops) {
      specs.add(switch (op.kind) {
        'create' => UndoOpSpec(
          opType: 'object.create',
          payload: OperationPayloads.objectCreate(
            objectId: op.nodeId,
            isEmbedded: false,
            classIds: [
              switch (op.classKind!) {
                ContactKind.person => SystemClassUuids.person,
                ContactKind.organization => SystemClassUuids.organization,
                ContactKind.agent => SystemClassUuids.agent,
              },
            ],
            contentAst: AstBuilder.parseInline(op.title!),
          ),
          affectedNodeIds: [op.nodeId],
        ),
        'updateTitle' => UndoOpSpec(
          opType: 'object.update',
          payload: OperationPayloads.objectUpdate(
            objectId: op.nodeId,
            contentAst: AstBuilder.parseInline(op.title!),
            textSplice: await _repo.syncService!.cache.buildTextSplice(
              op.nodeId,
              AstBuilder.parseInline(op.title!),
            ),
          ),
          affectedNodeIds: [op.nodeId],
        ),
        'setProperty' => UndoOpSpec(
          opType: 'property.set',
          payload: OperationPayloads.propertySet(
            objectId: op.nodeId,
            propertySchemaId: op.propertySchemaId!,
            value: op.value,
            idx: op.idx ?? 0,
            elementId: op.elementId,
            metadata: op.metadata,
          ),
          affectedNodeIds: [op.nodeId],
        ),
        'unsetProperty' => UndoOpSpec(
          opType: 'property.unset',
          payload: OperationPayloads.propertyUnset(
            objectId: op.nodeId,
            propertySchemaId: op.propertySchemaId!,
            idx: op.idx ?? 0,
            elementId: op.elementId,
          ),
          affectedNodeIds: [op.nodeId],
        ),
        'setExternalRef' => UndoOpSpec(
          opType: 'external_ref.set',
          payload: OperationPayloads.externalRefSet(
            ref: op.ref!,
            nodeId: op.nodeId,
          ),
          affectedNodeIds: [op.nodeId],
        ),
        _ => throw StateError('unknown vCard op ${op.kind}'),
      });
    }
    await _repo.syncService!.emitLocalBatch(verb: 'import vCard', ops: specs);
    await _repo.syncService!.flush();
  }
}
