class PluginManifestException implements Exception {
  const PluginManifestException(this.issues);

  final List<String> issues;

  @override
  String toString() => issues.join('\n');
}

class PluginManifest {
  const PluginManifest(this.data);

  final Map<String, dynamic> data;

  String? get capabilitySummary {
    final capabilities = data['capabilities'] as Map<String, dynamic>;
    final parts = <String>[];
    void add(String key, String singular, String plural) {
      final rows = capabilities[key] as List<dynamic>? ?? const [];
      if (rows.isNotEmpty) {
        parts.add('${rows.length} ${rows.length == 1 ? singular : plural}');
      }
    }

    add('exportFormats', 'export format', 'export formats');
    add('importers', 'importer', 'importers');
    add('commands', 'command', 'commands');
    add('widgets', 'widget', 'widgets');
    return parts.isEmpty ? null : parts.join(' · ');
  }
}

class PluginListEntry {
  const PluginListEntry({
    required this.id,
    required this.version,
    required this.name,
    required this.manifest,
    required this.enabled,
    required this.installedAt,
    this.description,
    this.author,
  });

  final String id;
  final String version;
  final String name;
  final PluginManifest manifest;
  final bool enabled;
  final int installedAt;
  final String? description;
  final String? author;

  factory PluginListEntry.fromJson(Map<String, dynamic> json) =>
      PluginListEntry(
        id: json['id'] as String,
        version: json['version'] as String,
        name: json['name'] as String,
        manifest: PluginManifest(
          (json['manifest'] as Map).cast<String, dynamic>(),
        ),
        enabled: json['enabled'] as bool,
        installedAt: (json['installedAt'] as num).toInt(),
        description: json['description'] as String?,
        author: json['author'] as String?,
      );
}

const _pluginPermissions = {
  'objects.read',
  'objects.write',
  'relations.read',
  'relations.write',
  'assets.read',
  'assets.write',
  'annotations',
  'citations',
  'collections.write',
  'search',
  'events.subscribe',
  'network',
  'admin',
};

final _pluginIdPattern = RegExp(r'^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$');
final _uuidPattern = RegExp(
  r'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$',
);
final _semverPattern = RegExp(
  r'^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$',
);
final _slugPattern = RegExp(r'^[a-z][a-z0-9_-]*$');
final _entrypointPattern = RegExp(r'^[^/\\][^\\]*$');

PluginManifest parsePluginManifest(dynamic input) {
  final issues = <String>[];
  if (input is! Map) {
    throw const PluginManifestException(['(root): expected an object']);
  }
  if (input.keys.any((key) => key is! String)) {
    throw const PluginManifestException(['(root): keys must be strings']);
  }
  final manifest = input.cast<String, dynamic>();
  const rootKeys = {
    'manifestVersion',
    'id',
    'name',
    'version',
    'description',
    'author',
    'capabilities',
    'entrypoint',
    'permissions',
  };
  for (final key in manifest.keys) {
    if (!rootKeys.contains(key)) issues.add('$key: unknown key');
  }
  if (manifest['manifestVersion'] != 1) {
    issues.add('manifestVersion: expected literal 1');
  }

  final id = manifest['id'];
  if (id is! String || id.length > 255) {
    issues.add('id: expected a string of at most 255 characters');
  } else if (!_pluginIdPattern.hasMatch(id) && !_uuidPattern.hasMatch(id)) {
    issues.add(
      'id: expected a lowercase reverse-domain id (com.example.notes) or a UUID',
    );
  }

  void validateText(
    String path, {
    required bool required,
    int? min,
    required int max,
    bool trim = false,
  }) {
    final value = manifest[path];
    if (value == null && !required) return;
    if (value is! String) {
      issues.add('$path: expected a string');
      return;
    }
    final candidate = trim ? value.trim() : value;
    if (min != null && candidate.length < min) {
      issues.add('$path: expected at least $min character(s)');
    }
    if (candidate.length > max) {
      issues.add('$path: expected at most $max characters');
    }
  }

  validateText('name', required: true, min: 1, max: 120, trim: true);
  final version = manifest['version'];
  if (version is! String || !_semverPattern.hasMatch(version)) {
    issues.add(
      'version: expected a semver 2.0.0 version (1.2.3, 1.2.3-rc.1, 1.2.3+build)',
    );
  }
  validateText('description', required: false, max: 2000);
  validateText('author', required: false, max: 255);

  final capabilities = manifest['capabilities'];
  if (capabilities is! Map) {
    issues.add('capabilities: expected an object');
  } else {
    const capabilityKeys = {
      'exportFormats',
      'importers',
      'commands',
      'widgets',
    };
    for (final key in capabilities.keys) {
      if (!capabilityKeys.contains(key)) {
        issues.add('capabilities.$key: unknown key');
      }
    }
    for (final kind in capabilityKeys) {
      final rows = capabilities[kind];
      if (rows == null) continue;
      if (rows is! List) {
        issues.add('capabilities.$kind: expected an array');
        continue;
      }
      if (rows.length > 64) {
        issues.add('capabilities.$kind: expected at most 64 entries');
      }
      for (var index = 0; index < rows.length; index++) {
        final row = rows[index];
        final path = 'capabilities.$kind.$index';
        if (row is! Map) {
          issues.add('$path: expected an object');
          continue;
        }
        final allowed = <String>{
          'id',
          'label',
          if (kind == 'exportFormats' || kind == 'importers') 'mime',
          if (kind == 'importers') 'mode',
        };
        for (final key in row.keys) {
          if (!allowed.contains(key)) issues.add('$path.$key: unknown key');
        }
        final slug = row['id'];
        if (slug is! String ||
            slug.length > 64 ||
            !_slugPattern.hasMatch(slug)) {
          issues.add('$path.id: expected a lowercase slug');
        }
        final label = row['label'];
        if (label is! String ||
            label.trim().isEmpty ||
            label.trim().length > 120) {
          issues.add('$path.label: expected 1–120 characters');
        }
        if (kind == 'exportFormats' || kind == 'importers') {
          final mime = row['mime'];
          if (mime is! String ||
              mime.trim().length < 3 ||
              mime.trim().length > 255) {
            issues.add('$path.mime: expected 3–255 characters');
          }
        }
        if (kind == 'importers' &&
            row['mode'] != 'file' &&
            row['mode'] != 'text') {
          issues.add('$path.mode: expected "file" or "text"');
        }
      }
    }
  }

  final entrypoint = manifest['entrypoint'];
  if (entrypoint != null) {
    if (entrypoint is! String || entrypoint.length > 512) {
      issues.add('entrypoint: expected a string of at most 512 characters');
    } else {
      if (!_entrypointPattern.hasMatch(entrypoint)) {
        issues.add('entrypoint: expected a relative path');
      }
      if (entrypoint.split('/').contains('..')) {
        issues.add('entrypoint: path traversal is not allowed');
      }
    }
  }

  final permissions = manifest['permissions'];
  if (permissions != null) {
    if (permissions is! List) {
      issues.add('permissions: expected an array');
    } else {
      if (permissions.length > 32) {
        issues.add('permissions: expected at most 32 entries');
      }
      for (var index = 0; index < permissions.length; index++) {
        final permission = permissions[index];
        if (permission is! String || !_pluginPermissions.contains(permission)) {
          issues.add('permissions.$index: unknown permission');
        }
      }
    }
  }

  if (issues.isNotEmpty) throw PluginManifestException(issues);
  return PluginManifest(manifest);
}
