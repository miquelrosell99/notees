import 'dart:io';

import 'package:file_selector/file_selector.dart';
import 'package:go_router/go_router.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';
import 'package:provider/provider.dart';
import 'package:share_plus/share_plus.dart' as share_plus;

import '../../../core/constants/system.dart';
import '../../../core/routing/router.dart';
import '../../../data/repositories/node_repository.dart';
import '../../../domain/models/contact_entry.dart';
import '../../../domain/services/contact_service.dart';
import '../../../domain/services/vcard_import.dart';
import '../../../shared/widgets/empty_state.dart';
import '../../../shared/widgets/fleet_card.dart';
import '../../../shared/widgets/skeletons.dart';
import '../../../shared/widgets/wide_constrained.dart';
import '../../auth/providers/auth_provider.dart';

typedef ContactsLoader = Future<List<ContactEntry>> Function();
typedef ContactCreator =
    Future<String> Function({
      required String title,
      required ContactKind kind,
      ContactChannel? email,
      ContactChannel? phone,
    });
typedef ContactChannelSaver =
    Future<void> Function(
      String nodeId,
      String schemaId,
      ContactChannel channel,
    );
typedef ContactChannelRemover =
    Future<void> Function(
      String nodeId,
      String schemaId,
      ContactChannel channel,
    );
typedef ContactOpener = Future<void> Function(ContactEntry contact);
typedef ContactShareHandler =
    Future<void> Function(String text, List<String> losses);
typedef ContactImportPlanner =
    Future<VCardImportPlan> Function(String text, {bool sourceWins});
typedef ContactImportApplier = Future<void> Function(VCardImportPlan plan);

class ContactsScreen extends StatefulWidget {
  const ContactsScreen({
    super.key,
    this.loader,
    this.creator,
    this.channelSaver,
    this.channelRemover,
    this.opener,
    this.shareHandler,
    this.importPlanner,
    this.importApplier,
  });

  @visibleForTesting
  static share_plus.SharePlus? debugShareClient;

  final ContactsLoader? loader;
  final ContactCreator? creator;
  final ContactChannelSaver? channelSaver;
  final ContactChannelRemover? channelRemover;
  final ContactOpener? opener;
  final ContactShareHandler? shareHandler;
  final ContactImportPlanner? importPlanner;
  final ContactImportApplier? importApplier;

  @override
  State<ContactsScreen> createState() => _ContactsScreenState();
}

class _ContactsScreenState extends State<ContactsScreen> {
  final _searchController = TextEditingController();
  List<ContactEntry> _contacts = const [];
  String _query = '';
  ContactKind? _filter;
  bool _loading = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _searchController.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    if (mounted) setState(() => _loading = true);
    try {
      final loader = widget.loader ?? _loadProductionContacts;
      final contacts = await loader();
      if (!mounted) return;
      setState(() {
        _contacts = contacts;
        _error = null;
      });
    } catch (error) {
      if (mounted) setState(() => _error = error.toString());
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<List<ContactEntry>> _loadProductionContacts() {
    final auth = context.read<AuthProvider>();
    return ContactService(
      NodeRepository(dio: auth.dio!, syncService: auth.syncService),
    ).listContacts();
  }

  List<ContactEntry> get _visible => [
    for (final contact in _contacts)
      if (contact.matches(_query, _filter)) contact,
  ];

  Future<void> _create() async {
    final draft = await showModalBottomSheet<_ContactCreateDraft>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (_) => const _ContactCreateSheet(),
    );
    if (draft == null || !mounted) return;
    try {
      final creator = widget.creator ?? _createProductionContact;
      final nodeId = await creator(
        title: draft.title,
        kind: draft.kind,
        email: draft.email,
        phone: draft.phone,
      );
      await _load();
      if (!mounted) return;
      final contact = _contacts
          .where((entry) => entry.id == nodeId)
          .firstOrNull;
      if (contact != null) await _open(contact);
    } catch (error) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Could not create contact: $error')),
        );
      }
    }
  }

  Future<String> _createProductionContact({
    required String title,
    required ContactKind kind,
    ContactChannel? email,
    ContactChannel? phone,
  }) {
    final auth = context.read<AuthProvider>();
    return ContactService(
      NodeRepository(dio: auth.dio!, syncService: auth.syncService),
    ).createContact(title: title, kind: kind, email: email, phone: phone);
  }

  Future<void> _open(ContactEntry contact) async {
    final opener = widget.opener;
    if (opener != null) {
      await opener(contact);
      return;
    }
    await context.push('${Routes.editor}/${contact.id}');
    if (mounted) await _load();
  }

  Future<void> _editChannel(
    ContactEntry contact,
    String schemaId, {
    ContactChannel? channel,
  }) async {
    final draft = await showModalBottomSheet<ContactChannel>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (_) =>
          _ContactChannelSheet(schemaId: schemaId, channel: channel),
    );
    if (draft == null || !mounted) return;
    try {
      final saver = widget.channelSaver ?? _saveProductionChannel;
      await saver(contact.id, schemaId, draft);
      await _load();
    } catch (error) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Could not save channel: $error')),
        );
      }
    }
  }

  Future<void> _saveProductionChannel(
    String nodeId,
    String schemaId,
    ContactChannel channel,
  ) {
    final auth = context.read<AuthProvider>();
    return ContactService(
      NodeRepository(dio: auth.dio!, syncService: auth.syncService),
    ).setChannel(nodeId, schemaId, channel);
  }

  Future<void> _removeChannel(
    ContactEntry contact,
    String schemaId,
    ContactChannel channel,
  ) async {
    try {
      final remover = widget.channelRemover ?? _removeProductionChannel;
      await remover(contact.id, schemaId, channel);
      await _load();
    } catch (error) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Could not remove channel: $error')),
        );
      }
    }
  }

  Future<void> _removeProductionChannel(
    String nodeId,
    String schemaId,
    ContactChannel channel,
  ) {
    final auth = context.read<AuthProvider>();
    return ContactService(
      NodeRepository(dio: auth.dio!, syncService: auth.syncService),
    ).removeChannel(nodeId, schemaId, channel);
  }

  void _showChannels(ContactEntry contact) {
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (sheetContext) => SafeArea(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                contact.title,
                style: Theme.of(context).textTheme.titleLarge,
              ),
              const SizedBox(height: 12),
              Flexible(
                child: ListView(
                  shrinkWrap: true,
                  children: [
                    for (final entry in [
                      (SystemPropertyUuids.email, 'Email', contact.emails),
                      (SystemPropertyUuids.phone, 'Phone', contact.phones),
                    ]) ...[
                      Text(
                        entry.$2,
                        style: Theme.of(context).textTheme.titleSmall,
                      ),
                      for (final channel in entry.$3)
                        ListTile(
                          contentPadding: EdgeInsets.zero,
                          leading: Icon(
                            entry.$1 == SystemPropertyUuids.email
                                ? MdiIcons.emailOutline
                                : MdiIcons.phoneOutline,
                          ),
                          title: Text(channel.text),
                          subtitle: channel.kindLabel.isEmpty
                              ? null
                              : Text(channel.kindLabel),
                          trailing: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              IconButton(
                                tooltip:
                                    'Edit ${entry.$2.toLowerCase()} ${channel.text}',
                                onPressed: () {
                                  Navigator.of(sheetContext).pop();
                                  _editChannel(
                                    contact,
                                    entry.$1,
                                    channel: channel,
                                  );
                                },
                                icon: Icon(MdiIcons.pencilOutline),
                              ),
                              IconButton(
                                tooltip:
                                    'Remove ${entry.$2.toLowerCase()} ${channel.text}',
                                onPressed: () {
                                  Navigator.of(sheetContext).pop();
                                  _removeChannel(contact, entry.$1, channel);
                                },
                                icon: Icon(MdiIcons.deleteOutline),
                              ),
                            ],
                          ),
                        ),
                      TextButton.icon(
                        key: ValueKey(
                          'add-${entry.$2.toLowerCase()}-${contact.id}',
                        ),
                        onPressed: () {
                          Navigator.of(sheetContext).pop();
                          _editChannel(contact, entry.$1);
                        },
                        icon: Icon(MdiIcons.plus),
                        label: Text('Add ${entry.$2.toLowerCase()}'),
                      ),
                      const SizedBox(height: 12),
                    ],
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Future<void> _import() async {
    final files = await openFiles(
      acceptedTypeGroups: const [
        XTypeGroup(label: 'vCard', extensions: ['vcf', 'vcard']),
      ],
    );
    if (files.isEmpty || !mounted) return;
    try {
      final text = await files.first.readAsString();
      final planner = widget.importPlanner ?? _planProductionImport;
      final initial = await planner(text, sourceWins: false);
      if (!mounted) return;
      final plan = await showModalBottomSheet<VCardImportPlan>(
        context: context,
        isScrollControlled: true,
        showDragHandle: true,
        builder: (_) => VCardImportSheet(
          initialPlan: initial,
          sourceText: text,
          planner: planner,
        ),
      );
      if (plan == null || !mounted) return;
      final applier = widget.importApplier ?? _applyProductionImport;
      await applier(plan);
      await _load();
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('${plan.ops.length} vCard writes applied')),
      );
    } catch (error) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Could not import vCard: $error')),
        );
      }
    }
  }

  Future<VCardImportPlan> _planProductionImport(
    String text, {
    bool sourceWins = false,
  }) {
    final auth = context.read<AuthProvider>();
    return VCardImportService(
      NodeRepository(dio: auth.dio!, syncService: auth.syncService),
    ).plan(text, sourceWins: sourceWins);
  }

  Future<void> _applyProductionImport(VCardImportPlan plan) {
    final auth = context.read<AuthProvider>();
    return VCardImportService(
      NodeRepository(dio: auth.dio!, syncService: auth.syncService),
    ).apply(plan);
  }

  Future<void> _export() async {
    final result = serializeContactsVCard(
      _visible,
      now: DateTime.now().toUtc(),
    );
    final handler = widget.shareHandler ?? _shareProductionVCard;
    await handler(result.text, result.losses);
  }

  Future<void> _shareProductionVCard(String text, List<String> losses) async {
    final directory = await getTemporaryDirectory();
    final file = await File(
      p.join(directory.path, 'contacts.vcf'),
    ).writeAsString(text, flush: true);
    await (ContactsScreen.debugShareClient ?? share_plus.SharePlus.instance)
        .share(
          share_plus.ShareParams(
            files: [share_plus.XFile(file.path, mimeType: 'text/vcard')],
            subject: 'Notees contacts',
            fileNameOverrides: const ['contacts.vcf'],
          ),
        );
    if (mounted && losses.isNotEmpty) {
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(losses.join('\n'))));
    }
  }

  @override
  Widget build(BuildContext context) {
    final visible = _visible;
    return Scaffold(
      appBar: AppBar(
        title: const Text('Contacts'),
        actions: [
          IconButton(
            key: const ValueKey('contact-import'),
            tooltip: 'Import vCard',
            onPressed: _import,
            icon: Icon(MdiIcons.import),
          ),
          IconButton(
            key: const ValueKey('contact-export'),
            tooltip: 'Export vCard',
            onPressed: visible.isEmpty ? null : _export,
            icon: Icon(MdiIcons.export),
          ),
          IconButton(
            key: const ValueKey('contact-create'),
            tooltip: 'New contact',
            onPressed: _create,
            icon: Icon(MdiIcons.accountPlusOutline),
          ),
        ],
      ),
      body: WideConstrained(
        maxWidth: 1000,
        child: RefreshIndicator(
          onRefresh: _load,
          child: _loading
              ? const CardListSkeleton(key: ValueKey('contacts-loading'))
              : _error != null
              ? ListView(
                  children: [
                    EmptyState(
                      icon: MdiIcons.alertCircleOutline,
                      title: 'Could not load contacts',
                      subtitle: _error,
                    ),
                    Center(
                      child: FilledButton.tonalIcon(
                        onPressed: _load,
                        icon: Icon(MdiIcons.refresh),
                        label: const Text('Retry'),
                      ),
                    ),
                  ],
                )
              : ListView(
                  padding: const EdgeInsets.fromLTRB(16, 8, 16, 32),
                  children: [
                    TextField(
                      key: const ValueKey('contact-search'),
                      controller: _searchController,
                      onChanged: (value) => setState(() => _query = value),
                      decoration: InputDecoration(
                        hintText: 'Search names, emails, or phones',
                        prefixIcon: Icon(MdiIcons.magnify),
                        suffixIcon: _query.isEmpty
                            ? null
                            : IconButton(
                                tooltip: 'Clear contact search',
                                onPressed: () {
                                  _searchController.clear();
                                  setState(() => _query = '');
                                },
                                icon: const Icon(Icons.close),
                              ),
                      ),
                    ),
                    const SizedBox(height: 12),
                    Wrap(
                      spacing: 8,
                      runSpacing: 8,
                      crossAxisAlignment: WrapCrossAlignment.center,
                      children: [
                        FilterChip(
                          key: const ValueKey('contact-filter-all'),
                          selected: _filter == null,
                          label: const Text('All'),
                          onSelected: (_) => setState(() => _filter = null),
                        ),
                        FilterChip(
                          key: const ValueKey('contact-filter-person'),
                          selected: _filter == ContactKind.person,
                          label: const Text('People'),
                          onSelected: (_) =>
                              setState(() => _filter = ContactKind.person),
                        ),
                        FilterChip(
                          key: const ValueKey('contact-filter-organization'),
                          selected: _filter == ContactKind.organization,
                          label: const Text('Organizations'),
                          onSelected: (_) => setState(
                            () => _filter = ContactKind.organization,
                          ),
                        ),
                        const SizedBox(width: 4),
                        Text(
                          '${visible.length} of ${_contacts.length}',
                          style: Theme.of(context).textTheme.labelMedium,
                        ),
                      ],
                    ),
                    const SizedBox(height: 16),
                    if (visible.isEmpty)
                      EmptyState(
                        icon: _contacts.isEmpty
                            ? MdiIcons.accountGroupOutline
                            : MdiIcons.accountSearchOutline,
                        title: _contacts.isEmpty
                            ? 'No contacts yet'
                            : 'No matching contacts',
                        subtitle: _contacts.isEmpty
                            ? 'Create a person or organization to get started.'
                            : 'Try another name, channel, or kind filter.',
                      )
                    else
                      for (final contact in visible)
                        Padding(
                          padding: const EdgeInsets.only(bottom: 10),
                          child: _ContactCard(
                            contact: contact,
                            onOpen: () => _open(contact),
                            onEdit: () => _showChannels(contact),
                          ),
                        ),
                  ],
                ),
        ),
      ),
    );
  }
}

class _ContactCard extends StatelessWidget {
  const _ContactCard({
    required this.contact,
    required this.onOpen,
    required this.onEdit,
  });

  final ContactEntry contact;
  final VoidCallback onOpen;
  final VoidCallback onEdit;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return FleetCard(
      key: ValueKey('contact-card-${contact.id}'),
      onTap: onOpen,
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            CircleAvatar(
              backgroundColor: colors.primaryContainer,
              foregroundColor: colors.onPrimaryContainer,
              child: Icon(
                contact.kind == ContactKind.organization
                    ? MdiIcons.domain
                    : contact.kind == ContactKind.person
                    ? MdiIcons.accountOutline
                    : MdiIcons.accountGroupOutline,
              ),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Wrap(
                    spacing: 8,
                    runSpacing: 4,
                    crossAxisAlignment: WrapCrossAlignment.center,
                    children: [
                      Text(
                        contact.title,
                        style: Theme.of(context).textTheme.titleMedium,
                      ),
                      Container(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 7,
                          vertical: 2,
                        ),
                        decoration: BoxDecoration(
                          color: colors.surfaceContainerHighest,
                          borderRadius: BorderRadius.circular(8),
                        ),
                        child: Text(
                          contact.kindLabel,
                          style: Theme.of(context).textTheme.labelSmall,
                        ),
                      ),
                    ],
                  ),
                  if (contact.organizations.isNotEmpty) ...[
                    const SizedBox(height: 4),
                    Text(
                      contact.organizations.join(' · '),
                      style: Theme.of(context).textTheme.bodySmall?.copyWith(
                        color: colors.onSurfaceVariant,
                      ),
                    ),
                  ],
                  for (final channel in [
                    ...contact.emails,
                    ...contact.phones,
                  ]) ...[
                    const SizedBox(height: 4),
                    Row(
                      children: [
                        Icon(
                          contact.emails.contains(channel)
                              ? MdiIcons.emailOutline
                              : MdiIcons.phoneOutline,
                          size: 16,
                          color: colors.onSurfaceVariant,
                        ),
                        const SizedBox(width: 6),
                        Expanded(
                          child: Text(
                            channel.text,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: Theme.of(context).textTheme.bodySmall,
                          ),
                        ),
                        if (channel.kindLabel.isNotEmpty)
                          Text(
                            channel.kindLabel,
                            style: Theme.of(context).textTheme.labelSmall
                                ?.copyWith(color: colors.onSurfaceVariant),
                          ),
                      ],
                    ),
                  ],
                ],
              ),
            ),
            IconButton(
              tooltip: 'Edit channels for ${contact.title}',
              onPressed: onEdit,
              icon: Icon(MdiIcons.pencilOutline),
            ),
          ],
        ),
      ),
    );
  }
}

class _ContactCreateDraft {
  const _ContactCreateDraft(this.title, this.kind, this.email, this.phone);

  final String title;
  final ContactKind kind;
  final ContactChannel? email;
  final ContactChannel? phone;
}

class _ContactCreateSheet extends StatefulWidget {
  const _ContactCreateSheet();

  @override
  State<_ContactCreateSheet> createState() => _ContactCreateSheetState();
}

class _ContactCreateSheetState extends State<_ContactCreateSheet> {
  final _title = TextEditingController();
  final _email = TextEditingController();
  final _phone = TextEditingController();
  ContactKind _kind = ContactKind.person;

  @override
  void dispose() {
    _title.dispose();
    _email.dispose();
    _phone.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: EdgeInsets.fromLTRB(
        20,
        8,
        20,
        20 + MediaQuery.of(context).viewInsets.bottom,
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text('New contact', style: Theme.of(context).textTheme.titleLarge),
          const SizedBox(height: 16),
          TextField(
            key: const ValueKey('contact-name-input'),
            controller: _title,
            autofocus: true,
            textCapitalization: TextCapitalization.words,
            decoration: const InputDecoration(labelText: 'Name'),
          ),
          const SizedBox(height: 12),
          DropdownButtonFormField<ContactKind>(
            initialValue: _kind,
            decoration: const InputDecoration(labelText: 'Kind'),
            items: const [
              DropdownMenuItem(
                value: ContactKind.person,
                child: Text('Person'),
              ),
              DropdownMenuItem(
                value: ContactKind.organization,
                child: Text('Organization'),
              ),
              DropdownMenuItem(value: ContactKind.agent, child: Text('Agent')),
            ],
            onChanged: (kind) {
              if (kind != null) setState(() => _kind = kind);
            },
          ),
          const SizedBox(height: 12),
          TextField(
            key: const ValueKey('contact-email-input'),
            controller: _email,
            keyboardType: TextInputType.emailAddress,
            decoration: const InputDecoration(labelText: 'Email (optional)'),
          ),
          const SizedBox(height: 12),
          TextField(
            key: const ValueKey('contact-phone-input'),
            controller: _phone,
            keyboardType: TextInputType.phone,
            decoration: const InputDecoration(labelText: 'Phone (optional)'),
          ),
          const SizedBox(height: 20),
          Row(
            mainAxisAlignment: MainAxisAlignment.end,
            children: [
              TextButton(
                onPressed: () => Navigator.of(context).pop(),
                child: const Text('Cancel'),
              ),
              const SizedBox(width: 8),
              FilledButton(
                key: const ValueKey('contact-create-save'),
                onPressed: () {
                  final title = _title.text.trim();
                  if (title.isEmpty) return;
                  Navigator.of(context).pop(
                    _ContactCreateDraft(
                      title,
                      _kind,
                      _email.text.trim().isEmpty
                          ? null
                          : ContactChannel(
                              elementId: '',
                              idx: 0,
                              text: _email.text.trim(),
                            ),
                      _phone.text.trim().isEmpty
                          ? null
                          : ContactChannel(
                              elementId: '',
                              idx: 0,
                              text: _phone.text.trim(),
                            ),
                    ),
                  );
                },
                child: const Text('Create'),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class _ContactChannelSheet extends StatefulWidget {
  const _ContactChannelSheet({required this.schemaId, this.channel});

  final String schemaId;
  final ContactChannel? channel;

  @override
  State<_ContactChannelSheet> createState() => _ContactChannelSheetState();
}

class _ContactChannelSheetState extends State<_ContactChannelSheet> {
  late final _text = TextEditingController(text: widget.channel?.text ?? '');
  late String? _kind = widget.channel?.kind;

  @override
  void dispose() {
    _text.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final isEmail = widget.schemaId == SystemPropertyUuids.email;
    final currentKind = _kind;
    final kinds = <String>{
      ...contactKindOptions,
      if (currentKind != null && currentKind.isNotEmpty) currentKind,
    }.toList()..sort();
    return Padding(
      padding: EdgeInsets.fromLTRB(
        20,
        8,
        20,
        20 + MediaQuery.of(context).viewInsets.bottom,
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            '${widget.channel == null ? 'Add' : 'Edit'} ${isEmail ? 'email' : 'phone'}',
            style: Theme.of(context).textTheme.titleLarge,
          ),
          const SizedBox(height: 16),
          TextField(
            key: const ValueKey('channel-text-input'),
            controller: _text,
            autofocus: true,
            keyboardType: isEmail
                ? TextInputType.emailAddress
                : TextInputType.phone,
            decoration: InputDecoration(labelText: isEmail ? 'Email' : 'Phone'),
          ),
          const SizedBox(height: 12),
          DropdownButtonFormField<String?>(
            key: const ValueKey('channel-kind-input'),
            initialValue: currentKind,
            decoration: const InputDecoration(labelText: 'Label'),
            items: [
              const DropdownMenuItem<String?>(child: Text('No label')),
              for (final kind in kinds)
                DropdownMenuItem<String?>(
                  value: kind,
                  child: Text(
                    ContactChannel(
                      elementId: '',
                      idx: 0,
                      text: '',
                      kind: kind,
                    ).kindLabel,
                  ),
                ),
            ],
            onChanged: (kind) => setState(() => _kind = kind),
          ),
          const SizedBox(height: 20),
          Row(
            mainAxisAlignment: MainAxisAlignment.end,
            children: [
              TextButton(
                onPressed: () => Navigator.of(context).pop(),
                child: const Text('Cancel'),
              ),
              const SizedBox(width: 8),
              FilledButton(
                key: const ValueKey('channel-save'),
                onPressed: () {
                  final text = _text.text.trim();
                  if (text.isEmpty) return;
                  final current = widget.channel;
                  Navigator.of(context).pop(
                    ContactChannel(
                      elementId: current?.elementId ?? '',
                      idx: current?.idx ?? 0,
                      text: text,
                      kind: _kind,
                      metadata: current?.metadata ?? const {},
                    ),
                  );
                },
                child: const Text('Save'),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class VCardImportSheet extends StatefulWidget {
  const VCardImportSheet({
    super.key,
    required this.initialPlan,
    required this.sourceText,
    required this.planner,
  });

  final VCardImportPlan initialPlan;
  final String sourceText;
  final ContactImportPlanner planner;

  @override
  State<VCardImportSheet> createState() => _VCardImportSheetState();
}

class _VCardImportSheetState extends State<VCardImportSheet> {
  late VCardImportPlan _plan = widget.initialPlan;
  bool _sourceWins = false;
  bool _planning = false;

  Future<void> _replan(bool sourceWins) async {
    setState(() {
      _sourceWins = sourceWins;
      _planning = true;
    });
    final next = await widget.planner(
      widget.sourceText,
      sourceWins: sourceWins,
    );
    if (!mounted) return;
    setState(() {
      _plan = next;
      _planning = false;
    });
  }

  @override
  Widget build(BuildContext context) {
    final plan = _plan;
    return ConstrainedBox(
      constraints: BoxConstraints(
        maxHeight: MediaQuery.of(context).size.height * 0.85,
      ),
      child: SafeArea(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(20, 8, 20, 24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                'Import contacts',
                style: Theme.of(context).textTheme.titleLarge,
              ),
              const SizedBox(height: 4),
              Text(
                '${plan.ops.length} planned writes · review before applying',
                style: Theme.of(context).textTheme.bodySmall,
              ),
              SwitchListTile(
                key: const ValueKey('import-source-wins'),
                contentPadding: EdgeInsets.zero,
                title: const Text('Source wins on conflicts'),
                subtitle: const Text(
                  'Replace differing local values only where shown',
                ),
                value: _sourceWins,
                onChanged: _planning ? null : _replan,
              ),
              Flexible(
                child: ListView(
                  shrinkWrap: true,
                  children: [
                    if (_planning) const LinearProgressIndicator(),
                    if (plan.creates.isNotEmpty)
                      _ImportSection(
                        title: 'New contacts (${plan.creates.length})',
                        entries: [
                          for (final create in plan.creates)
                            '${create.title} · ${create.kind.name}',
                        ],
                      ),
                    if (plan.fills.isNotEmpty)
                      _ImportSection(
                        title: 'Filled fields (${plan.fills.length})',
                        entries: [
                          for (final fill in plan.fills)
                            '${fill.title} · ${fill.fields.join(', ')}',
                        ],
                      ),
                    if (plan.conflicts.isNotEmpty)
                      _ImportSection(
                        title: 'Conflicts (${plan.conflicts.length})',
                        entries: [
                          for (final conflict in plan.conflicts)
                            '${conflict.title} · ${conflict.field}: ${conflict.current} → ${conflict.incoming} · ${conflict.resolution}',
                        ],
                      ),
                    if (plan.duplicates.isNotEmpty)
                      _ImportSection(
                        title:
                            'Possible duplicates (${plan.duplicates.length})',
                        entries: [
                          for (final duplicate in plan.duplicates)
                            '${duplicate.incomingTitle} ↔ ${duplicate.existingTitle} · ${duplicate.reason}',
                        ],
                      ),
                    if (plan.vanished.isNotEmpty)
                      _ImportSection(
                        title:
                            'Vanished from file — kept (${plan.vanished.length})',
                        entries: [
                          for (final entry in plan.vanished) entry.title,
                        ],
                      ),
                    if (plan.malformed.isNotEmpty)
                      _ImportSection(
                        title: 'Malformed cards (${plan.malformed.length})',
                        entries: [
                          for (final issue in plan.malformed)
                            'Card ${issue.index}: ${issue.message}',
                        ],
                      ),
                    if (plan.losses.isNotEmpty)
                      _ImportSection(
                        title: 'Reported losses (${plan.losses.length})',
                        entries: [
                          for (final loss in plan.losses)
                            '${loss.title} · ${loss.entries.join(', ')}',
                        ],
                      ),
                  ],
                ),
              ),
              const SizedBox(height: 16),
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  TextButton(
                    onPressed: () => Navigator.of(context).pop(),
                    child: const Text('Cancel'),
                  ),
                  const SizedBox(width: 8),
                  FilledButton.icon(
                    key: const ValueKey('import-apply'),
                    onPressed: plan.hasChanges && !_planning
                        ? () => Navigator.of(context).pop(plan)
                        : null,
                    icon: Icon(MdiIcons.import),
                    label: Text(plan.hasChanges ? 'Import' : 'No changes'),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _ImportSection extends StatelessWidget {
  const _ImportSection({required this.title, required this.entries});

  final String title;
  final List<String> entries;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(title, style: Theme.of(context).textTheme.titleSmall),
          const SizedBox(height: 4),
          for (final entry in entries)
            Padding(
              padding: const EdgeInsets.only(bottom: 3),
              child: Text(entry, style: Theme.of(context).textTheme.bodySmall),
            ),
        ],
      ),
    );
  }
}
