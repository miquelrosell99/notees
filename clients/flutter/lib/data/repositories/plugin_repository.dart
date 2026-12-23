import 'package:dio/dio.dart';

import '../models/plugin_manifest.dart';

class PluginRepository {
  const PluginRepository({required this.dio});

  final Dio dio;

  Future<List<PluginListEntry>> list() async {
    final response = await dio.get<Map<String, dynamic>>('/plugins');
    final rows = response.data?['plugins'] as List<dynamic>? ?? const [];
    return rows
        .map(
          (row) =>
              PluginListEntry.fromJson((row as Map).cast<String, dynamic>()),
        )
        .toList();
  }

  Future<({PluginListEntry plugin, bool alreadyInstalled})> install(
    PluginManifest manifest,
  ) async {
    final response = await dio.post<Map<String, dynamic>>(
      '/plugins',
      data: manifest.data,
    );
    return (
      plugin: PluginListEntry.fromJson(
        (response.data!['plugin'] as Map).cast<String, dynamic>(),
      ),
      alreadyInstalled: response.data!['alreadyInstalled'] as bool,
    );
  }

  Future<void> setEnabled(String id, bool enabled) async {
    await dio.post<void>(
      '/plugins/${Uri.encodeComponent(id)}/enabled',
      data: {'enabled': enabled},
    );
  }

  Future<void> uninstall(String id) async {
    await dio.delete<void>('/plugins/${Uri.encodeComponent(id)}');
  }
}
