import 'dart:convert';

import '../../core/constants/system.dart';
import '../../data/models/node.dart';

const vcardRefPrefix = 'vcard:contact:';
const contactKindOptions = ['work', 'home', 'mobile', 'fax', 'pager'];

enum ContactKind { person, organization, agent }

class ContactChannel {
  const ContactChannel({
    required this.elementId,
    required this.idx,
    required this.text,
    this.kind,
    this.metadata = const {},
  });

  final String elementId;
  final int idx;
  final String text;
  final String? kind;
  final Map<String, dynamic> metadata;

  String get kindLabel => switch (kind) {
    'work' => 'Work',
    'home' => 'Home',
    'mobile' => 'Mobile',
    'fax' => 'Fax',
    'pager' => 'Pager',
    null => '',
    _ => kind!,
  };
}

class ContactEntry {
  const ContactEntry({
    required this.node,
    required this.kind,
    this.emails = const [],
    this.phones = const [],
    this.addresses = const [],
    this.organizations = const [],
    this.givenName,
    this.familyName,
    this.jobTitle,
    this.website,
    this.externalKey,
  });

  final Node node;
  final ContactKind kind;
  final List<ContactChannel> emails;
  final List<ContactChannel> phones;
  final List<ContactChannel> addresses;
  final List<String> organizations;
  final String? givenName;
  final String? familyName;
  final String? jobTitle;
  final String? website;
  final String? externalKey;

  String get id => node.uuid;
  String get title => node.displayName.isEmpty ? 'Untitled' : node.displayName;
  String get kindLabel => switch (kind) {
    ContactKind.person => 'Person',
    ContactKind.organization => 'Organization',
    ContactKind.agent => 'Agent',
  };

  bool matches(String query, ContactKind? filter) {
    if (filter != null && kind != filter) return false;
    final needle = query.trim().toLowerCase();
    if (needle.isEmpty) return true;
    return title.toLowerCase().contains(needle) ||
        emails.any((channel) => channel.text.toLowerCase().contains(needle)) ||
        phones.any((channel) => channel.text.toLowerCase().contains(needle)) ||
        organizations.any((name) => name.toLowerCase().contains(needle));
  }
}

ContactKind contactKindOf(Iterable<String> classIds) {
  final ids = classIds.toSet();
  if (ids.contains(SystemClassUuids.organization)) {
    return ContactKind.organization;
  }
  if (ids.contains(SystemClassUuids.person)) return ContactKind.person;
  return ContactKind.agent;
}

class VCardExportResult {
  const VCardExportResult(this.text, this.losses);

  final String text;
  final List<String> losses;
}

VCardExportResult serializeContactsVCard(
  Iterable<ContactEntry> contacts, {
  required DateTime now,
}) {
  final losses = <String>[];
  final cards = <String>[];
  for (final contact in contacts) {
    final title = contact.title.trim();
    if (title.isEmpty) {
      losses.add('${contact.id}: no display title — the card was not exported');
      continue;
    }
    final uid = contact.externalKey?.isNotEmpty == true
        ? contact.externalKey!
        : 'urn:uuid:${contact.id}';
    final lines = <String>[
      _vcardLine('BEGIN', 'VCARD'),
      _vcardLine('VERSION', '4.0'),
      _vcardLine('PRODID', '-//Notees//contacts//EN'),
      _vcardLine('UID', _escapeVCard(uid)),
      _vcardLine('REV', now.toUtc().toIso8601String()),
      _vcardLine('FN', _escapeVCard(title)),
    ];
    if (contact.kind == ContactKind.organization) {
      lines.add(_vcardLine('KIND', 'org'));
    }
    if (contact.givenName != null || contact.familyName != null) {
      lines.add(
        _vcardLine(
          'N',
          '${_escapeVCard(contact.familyName ?? '')};${_escapeVCard(contact.givenName ?? '')};;;',
        ),
      );
    }
    for (final organization in contact.organizations) {
      if (organization.trim().isNotEmpty) {
        lines.add(_vcardLine('ORG', _escapeVCard(organization.trim())));
      }
    }
    if (contact.jobTitle?.trim().isNotEmpty == true) {
      lines.add(_vcardLine('TITLE', _escapeVCard(contact.jobTitle!.trim())));
    }
    lines.addAll(_channelLines('EMAIL', contact.emails, title, losses));
    lines.addAll(_channelLines('TEL', contact.phones, title, losses));
    lines.addAll(_channelLines('ADR', contact.addresses, title, losses));
    if (contact.website?.trim().isNotEmpty == true) {
      lines.add(_vcardLine('URL', _escapeVCard(contact.website!.trim())));
    }
    lines.add(_vcardLine('END', 'VCARD'));
    cards.add(lines.join('\r\n'));
  }
  return VCardExportResult(
    cards.isEmpty ? '' : '${cards.join('\r\n')}\r\n',
    losses,
  );
}

List<String> _channelLines(
  String name,
  List<ContactChannel> channels,
  String title,
  List<String> losses,
) {
  final lines = <String>[];
  for (final channel in channels) {
    final value = channel.text.trim();
    if (value.isEmpty) {
      losses.add('$title: an empty $name value was not exported');
      continue;
    }
    final kind = channel.kind;
    final params = kind == null
        ? const <String, String>{}
        : {'TYPE': kind == 'mobile' ? 'cell' : kind};
    lines.add(
      _vcardLine(
        name,
        name == 'ADR' ? ';;${_escapeVCard(value)};;;;' : _escapeVCard(value),
        params,
      ),
    );
  }
  return lines;
}

String _escapeVCard(String value) => value
    .replaceAll('\\', '\\\\')
    .replaceAll(';', '\\;')
    .replaceAll(',', '\\,')
    .replaceAll(RegExp(r'\r?\n'), '\\n');

String _vcardParamValue(String value) => RegExp(r'[:;,]').hasMatch(value)
    ? '"${value.replaceAll('"', "'")}"'
    : value;

String _vcardLine(
  String name,
  String value, [
  Map<String, String> params = const {},
]) {
  final parameterText = params.entries
      .map((entry) => ';${entry.key}=${_vcardParamValue(entry.value)}')
      .join();
  return _foldVCardLine('$name$parameterText:$value');
}

String _foldVCardLine(String line) {
  if (utf8.encode(line).length <= 75) return line;
  final parts = <String>[];
  var current = '';
  for (final rune in line.runes) {
    final char = String.fromCharCode(rune);
    if (utf8.encode(current + char).length > 75) {
      parts.add(current);
      current = ' $char';
    } else {
      current += char;
    }
  }
  parts.add(current);
  return parts.join('\r\n');
}
