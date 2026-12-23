import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../../../data/models/plugin_manifest.dart';
import '../../../data/repositories/plugin_repository.dart';
import '../../../shared/widgets/fleet_card.dart';
import '../../../shared/widgets/section_title.dart';
import '../../auth/providers/auth_provider.dart';

typedef PluginListLoader = Future<List<PluginListEntry>> Function();
typedef PluginInstaller =
    Future<({PluginListEntry plugin, bool alreadyInstalled})> Function(
      PluginManifest manifest,
    );
typedef PluginEnabledSetter = Future<void> Function(String id, bool enabled);
typedef PluginUninstaller = Future<void> Function(String id);

class PluginsSettingsSection extends StatefulWidget {
  const PluginsSettingsSection({
    super.key,
    this.repository,
    this.listLoader,
    this.installer,
    this.enabledSetter,
    this.uninstaller,
  });

  final PluginRepository? repository;
  final PluginListLoader? listLoader;
  final PluginInstaller? installer;
  final PluginEnabledSetter? enabledSetter;
  final PluginUninstaller? uninstaller;

  @override
  State<PluginsSettingsSection> createState() => _PluginsSettingsSectionState();
}

class _PluginsSettingsSectionState extends State<PluginsSettingsSection> {
  late final PluginListLoader _list;
  late final PluginInstaller _install;
  late final PluginEnabledSetter _setEnabled;
  late final PluginUninstaller _uninstall;
  final _paste = TextEditingController();
  List<PluginListEntry>? _plugins;
  String? _listError;
  String? _busyId;
  bool _installing = false;
  List<String> _installIssues = const [];
  String? _installError;
  String? _installNote;

  @override
  void initState() {
    super.initState();
    final repository =
        widget.repository ??
        (widget.listLoader == null ||
                widget.installer == null ||
                widget.enabledSetter == null ||
                widget.uninstaller == null
            ? PluginRepository(dio: context.read<AuthProvider>().dio!)
            : null);
    _list = widget.listLoader ?? repository!.list;
    _install = widget.installer ?? repository!.install;
    _setEnabled = widget.enabledSetter ?? repository!.setEnabled;
    _uninstall = widget.uninstaller ?? repository!.uninstall;
    _paste.addListener(_pasteChanged);
    _refresh();
  }

  @override
  void dispose() {
    _paste
      ..removeListener(_pasteChanged)
      ..dispose();
    super.dispose();
  }

  void _pasteChanged() => setState(() {});

  Future<void> _refresh() async {
    try {
      final plugins = await _list();
      if (!mounted) return;
      setState(() {
        _plugins = plugins;
        _listError = null;
      });
    } catch (error) {
      if (mounted) setState(() => _listError = error.toString());
    }
  }

  Future<void> _handleInstall() async {
    HapticFeedback.lightImpact();
    setState(() {
      _installIssues = const [];
      _installError = null;
      _installNote = null;
    });
    dynamic json;
    try {
      json = jsonDecode(_paste.text);
    } catch (_) {
      setState(
        () => _installIssues = const ['The pasted text is not valid JSON.'],
      );
      return;
    }
    final PluginManifest manifest;
    try {
      manifest = parsePluginManifest(json);
    } on PluginManifestException catch (error) {
      setState(() => _installIssues = error.issues.take(4).toList());
      return;
    }
    setState(() => _installing = true);
    try {
      final result = await _install(manifest);
      if (!mounted) return;
      setState(() {
        _installNote = result.alreadyInstalled
            ? '"${result.plugin.name}" ${result.plugin.version} was already installed.'
            : 'Installed "${result.plugin.name}" ${result.plugin.version}.';
        _paste.clear();
      });
      await _refresh();
    } catch (error) {
      if (mounted) setState(() => _installError = error.toString());
    } finally {
      if (mounted) setState(() => _installing = false);
    }
  }

  Future<void> _handleToggle(PluginListEntry entry, bool enabled) async {
    if (_busyId != null) return;
    HapticFeedback.selectionClick();
    setState(() => _busyId = entry.id);
    try {
      await _setEnabled(entry.id, enabled);
      await _refresh();
    } catch (error) {
      if (mounted) setState(() => _listError = error.toString());
    } finally {
      if (mounted) setState(() => _busyId = null);
    }
  }

  Future<void> _handleUninstall(PluginListEntry entry) async {
    if (_busyId != null) return;
    final confirmed = await showModalBottomSheet<bool>(
      context: context,
      showDragHandle: true,
      builder: (sheetContext) => SafeArea(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(24, 0, 24, 24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text(
                'Uninstall ${entry.name}?',
                style: Theme.of(sheetContext).textTheme.headlineSmall,
              ),
              const SizedBox(height: 12),
              const Text('This removes the stored manifest and enable flag.'),
              const SizedBox(height: 24),
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  TextButton(
                    onPressed: () => Navigator.of(sheetContext).pop(false),
                    child: const Text('Cancel'),
                  ),
                  const SizedBox(width: 8),
                  FilledButton(
                    key: const ValueKey('plugin-uninstall-confirm'),
                    onPressed: () => Navigator.of(sheetContext).pop(true),
                    child: const Text('Uninstall'),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
    if (confirmed != true || !mounted) return;
    HapticFeedback.lightImpact();
    setState(() => _busyId = entry.id);
    try {
      await _uninstall(entry.id);
      await _refresh();
    } catch (error) {
      if (mounted) setState(() => _listError = error.toString());
    } finally {
      if (mounted) setState(() => _busyId = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        SectionTitle(icon: MdiIcons.puzzleOutline, label: 'Plugins'),
        const SizedBox(height: 8),
        Text(
          'Installed plugin manifests live on the sync server. The plugin runtime that would execute them is not built yet — installing stores a validated manifest and an enable flag, nothing more.',
          style: Theme.of(context).textTheme.bodySmall
              ?.copyWith(color: colors.onSurfaceVariant),
        ),
        const SizedBox(height: 12),
        if (_listError != null)
          Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    _listError!,
                    style: TextStyle(color: colors.error),
                  ),
                ),
                TextButton(onPressed: _refresh, child: const Text('Retry')),
              ],
            ),
          ),
        if (_plugins == null)
          const FleetCard(
            child: Padding(
              padding: EdgeInsets.all(24),
              child: Center(child: CircularProgressIndicator()),
            ),
          )
        else if (_plugins!.isEmpty)
          const FleetCard(
            child: ListTile(
              title: Text('No plugins installed'),
              subtitle: Text('Paste a plugin manifest below to install one.'),
            ),
          )
        else
          for (final entry in _plugins!) _buildPlugin(entry),
        const SizedBox(height: 20),
        Text('Install manifest', style: Theme.of(context).textTheme.titleSmall),
        const SizedBox(height: 8),
        FleetCard(
          child: Padding(
            padding: const EdgeInsets.all(16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Text(
                  'Paste a plugin manifest JSON (manifestVersion 1). It is validated against the protocol grammar before anything is stored.',
                  style: Theme.of(context).textTheme.bodySmall,
                ),
                const SizedBox(height: 12),
                TextField(
                  key: const ValueKey('plugin-manifest-paste'),
                  controller: _paste,
                  minLines: 5,
                  maxLines: 8,
                  decoration: const InputDecoration(
                    hintText:
                        '{"manifestVersion": 1, "id": "com.example.plugin", …}',
                  ),
                ),
                for (final issue in _installIssues)
                  Padding(
                    padding: const EdgeInsets.only(top: 8),
                    child: Text(issue, style: TextStyle(color: colors.error)),
                  ),
                if (_installError != null)
                  Padding(
                    padding: const EdgeInsets.only(top: 8),
                    child: Text(
                      _installError!,
                      style: TextStyle(color: colors.error),
                    ),
                  ),
                if (_installNote != null)
                  Padding(
                    padding: const EdgeInsets.only(top: 8),
                    child: Text(
                      _installNote!,
                      style: TextStyle(color: colors.primary),
                    ),
                  ),
                const SizedBox(height: 12),
                Align(
                  alignment: Alignment.centerRight,
                  child: FilledButton.icon(
                    key: const ValueKey('plugin-install'),
                    onPressed: _installing || _paste.text.trim().isEmpty
                        ? null
                        : _handleInstall,
                    icon: _installing
                        ? const SizedBox(
                            width: 18,
                            height: 18,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : Icon(MdiIcons.plus, size: 18),
                    label: Text(
                      _installing ? 'Installing…' : 'Install manifest',
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ],
    );
  }

  Widget _buildPlugin(PluginListEntry entry) {
    final summary = entry.manifest.capabilitySummary;
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: FleetCard(
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Expanded(
                    child: Text(
                      '${entry.name} ${entry.version}',
                      style: Theme.of(context).textTheme.titleSmall,
                    ),
                  ),
                  Switch(
                    key: ValueKey('plugin-enabled-${entry.id}'),
                    value: entry.enabled,
                    onChanged: _busyId == null
                        ? (enabled) => _handleToggle(entry, enabled)
                        : null,
                  ),
                ],
              ),
              Text(
                '${entry.id}${summary == null ? ' — no capabilities declared' : ' — $summary'}',
                style: Theme.of(context).textTheme.bodySmall,
              ),
              Align(
                alignment: Alignment.centerRight,
                child: TextButton(
                  key: ValueKey('plugin-uninstall-${entry.id}'),
                  onPressed: _busyId == null
                      ? () => _handleUninstall(entry)
                      : null,
                  child: _busyId == entry.id
                      ? const SizedBox(
                          width: 18,
                          height: 18,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        )
                      : const Text('Uninstall'),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
