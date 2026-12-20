import 'package:go_router/go_router.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../../../core/routing/router.dart';
import '../../../data/repositories/node_repository.dart';
import '../../../domain/models/source_entry.dart';
import '../../../domain/services/citekey.dart';
import '../../../domain/services/source_service.dart';
import '../../../domain/services/source_settings_service.dart';
import '../../../shared/widgets/fleet_card.dart';
import '../../../shared/widgets/section_title.dart';
import '../../auth/providers/auth_provider.dart';
import '../../library/widgets/add_source_sheet.dart';

typedef SourceSettingsLibraryLoader = Future<SourceLibrary> Function();

class SourcesSettingsSection extends StatefulWidget {
  const SourcesSettingsSection({
    super.key,
    this.service,
    this.libraryLoader,
    this.onOpenNode,
  });

  final SourceSettingsService? service;
  final SourceSettingsLibraryLoader? libraryLoader;
  final void Function(String nodeId)? onOpenNode;

  @override
  State<SourcesSettingsSection> createState() => _SourcesSettingsSectionState();
}

class _SourcesSettingsSectionState extends State<SourcesSettingsSection> {
  late final SourceSettingsService _service;
  late final _pattern = TextEditingController();
  SourceLibrary _library = const SourceLibrary(entries: [], facets: []);
  Map<String, dynamic> _settings = const {};
  bool _loading = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    _service = widget.service ?? _productionService();
    _load();
  }

  SourceSettingsService _productionService() {
    final auth = context.read<AuthProvider>();
    return SourceSettingsService(auth.syncService!);
  }

  @override
  void dispose() {
    _pattern.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final settings = await _service.read();
      final loader = widget.libraryLoader ?? _loadProductionLibrary;
      final library = await loader();
      if (mounted) {
        setState(() {
          _settings = settings;
          _library = library;
          _pattern.text =
              settings['citekeyPattern'] as String? ?? defaultCitekeyPattern;
          _loading = false;
          _error = null;
        });
      }
    } catch (error) {
      if (mounted) {
        setState(() {
          _error = error.toString();
          _loading = false;
        });
      }
    }
  }

  Future<SourceLibrary> _loadProductionLibrary() {
    final auth = context.read<AuthProvider>();
    return SourceService(
      NodeRepository(dio: auth.dio!, syncService: auth.syncService),
    ).load();
  }

  Future<void> _write(Map<String, dynamic> patch) async {
    try {
      await _service.write(patch);
      await _load();
    } catch (error) {
      if (mounted) setState(() => _error = error.toString());
    }
  }

  Future<void> _commitPattern() async {
    final value = _pattern.text.trim();
    if (!compileCitekeyPattern(value).ok) return;
    await _write({'citekeyPattern': value});
  }

  Future<void> _toggleReadingTracker(bool enabled) async {
    if (enabled) await _service.ensureReadingTracker();
    await _write({'readingTracker': enabled});
  }

  Future<void> _addSource() async {
    await showAddSourceSheet(
      context,
      onOpenNode: (nodeId) async {
        if (widget.onOpenNode != null) {
          widget.onOpenNode!(nodeId);
        } else {
          await context.push('${Routes.editor}/$nodeId');
        }
      },
    );
  }

  @override
  Widget build(BuildContext context) {
    if (_loading) return const Center(child: CircularProgressIndicator());
    final compiled = compileCitekeyPattern(_pattern.text);
    final authority = _settings['citekeyAuthority'] == 'derived'
        ? 'computed on read'
        : 'stored and maintained';
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            Expanded(
              child: SectionTitle(icon: MdiIcons.bookshelf, label: 'Sources'),
            ),
            TextButton.icon(
              key: const ValueKey('sources-settings-add'),
              onPressed: _addSource,
              icon: Icon(MdiIcons.bookPlusOutline, size: 18),
              label: const Text('Add source'),
            ),
          ],
        ),
        const SizedBox(height: 8),
        if (_error != null)
          Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: Text(
              _error!,
              style: TextStyle(color: Theme.of(context).colorScheme.error),
            ),
          ),
        FleetCard(
          child: Padding(
            padding: const EdgeInsets.all(16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  'Citekey pattern',
                  style: Theme.of(context).textTheme.titleSmall,
                ),
                const SizedBox(height: 4),
                Text(
                  'Authority: $authority. Unpinned citekeys follow this pattern; pinned values stay fixed.',
                  style: Theme.of(context).textTheme.bodySmall,
                ),
                const SizedBox(height: 12),
                Row(
                  children: [
                    Expanded(
                      child: TextField(
                        key: const ValueKey('sources-citekey-pattern'),
                        controller: _pattern,
                        onChanged: (_) => setState(() {}),
                        onSubmitted: (_) => _commitPattern(),
                        decoration: InputDecoration(
                          hintText: defaultCitekeyPattern,
                          errorText: compiled.ok ? null : compiled.error,
                        ),
                      ),
                    ),
                    IconButton(
                      key: const ValueKey('sources-pattern-save'),
                      tooltip: 'Save citekey pattern',
                      onPressed: compiled.ok ? _commitPattern : null,
                      icon: Icon(MdiIcons.check),
                    ),
                  ],
                ),
                if (compiled.ok)
                  Padding(
                    padding: const EdgeInsets.only(top: 8),
                    child: Text(
                      'Preview ${compiled.render!(citekeySampleEntry)}',
                      key: const ValueKey('sources-pattern-preview'),
                      style: Theme.of(context).textTheme.bodySmall,
                    ),
                  ),
              ],
            ),
          ),
        ),
        const SizedBox(height: 12),
        FleetCard(
          child: Column(
            children: [
              SwitchListTile(
                key: const ValueKey('sources-resolver-enabled'),
                title: const Text('Metadata resolver'),
                subtitle: const Text(
                  'Look up identifiers against public metadata providers. Only the identifier leaves the workspace.',
                ),
                value: _settings['resolverEnabled'] != false,
                onChanged: (value) => _write({'resolverEnabled': value}),
              ),
              const Divider(height: 1),
              SwitchListTile(
                key: const ValueKey('sources-reading-tracker'),
                title: const Text('Reading tracker'),
                subtitle: const Text(
                  'Track reading state and first/last/abandon dates on every source. Turning it off keeps your data.',
                ),
                value: _settings['readingTracker'] == true,
                onChanged: _toggleReadingTracker,
              ),
            ],
          ),
        ),
        const SizedBox(height: 12),
        FleetCard(
          child: Padding(
            padding: const EdgeInsets.symmetric(vertical: 8),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 16),
                  child: Text(
                    'Source types',
                    style: Theme.of(context).textTheme.titleSmall,
                  ),
                ),
                for (final facet in _library.facets)
                  SwitchListTile(
                    key: ValueKey('sources-type-${facet.classKey}'),
                    title: Text(facet.label),
                    subtitle: facet.archived ? const Text('Hidden') : null,
                    value: !facet.archived,
                    onChanged: (value) async {
                      await _service.setTypeActive(
                        sourceTypeClassUuids[facet.classKey]!,
                        value,
                      );
                      await _load();
                    },
                  ),
              ],
            ),
          ),
        ),
      ],
    );
  }
}
