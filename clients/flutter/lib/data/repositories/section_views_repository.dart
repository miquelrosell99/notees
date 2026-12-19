import 'dart:convert';

import 'package:dio/dio.dart';
import 'package:shared_preferences/shared_preferences.dart';

class SectionView {
  const SectionView({
    required this.id,
    required this.nodeId,
    required this.sectionKey,
    required this.name,
    required this.sequence,
    required this.queryAst,
    required this.createdAt,
    required this.updatedAt,
  });

  final String id;
  final String nodeId;
  final String sectionKey;
  final String name;
  final int sequence;
  final Object? queryAst;
  final int createdAt;
  final int updatedAt;

  SectionView copyWith({String? name, int? sequence, Object? queryAst}) =>
      SectionView(
        id: id,
        nodeId: nodeId,
        sectionKey: sectionKey,
        name: name ?? this.name,
        sequence: sequence ?? this.sequence,
        queryAst: queryAst ?? this.queryAst,
        createdAt: createdAt,
        updatedAt: updatedAt,
      );

  factory SectionView.fromJson(Map<String, dynamic> json) => SectionView(
    id: json['id'] as String,
    nodeId: json['nodeId'] as String,
    sectionKey: json['sectionKey'] as String,
    name: json['name'] as String,
    sequence: json['sequence'] as int,
    queryAst: json['queryAst'],
    createdAt: json['createdAt'] as int,
    updatedAt: json['updatedAt'] as int,
  );

  Map<String, dynamic> toJson() => {
    'id': id,
    'nodeId': nodeId,
    'sectionKey': sectionKey,
    'name': name,
    'sequence': sequence,
    'queryAst': queryAst,
    'createdAt': createdAt,
    'updatedAt': updatedAt,
  };
}

class SectionViewsRepository {
  SectionViewsRepository({
    required this.dio,
    required this.prefs,
    this.serverless = false,
  });

  final Dio dio;
  final SharedPreferences prefs;
  final bool serverless;

  static String sectionPath(String nodeId, String sectionKey) =>
      '/nodes/$nodeId/sections/${sectionKey.isEmpty ? '-' : sectionKey}/views';

  Future<List<SectionView>> list(String nodeId, String sectionKey) async {
    if (serverless) return _cached(nodeId, sectionKey);
    try {
      final response = await dio.get<Map<String, dynamic>>(
        sectionPath(nodeId, sectionKey),
      );
      final views = (response.data?['views'] as List<dynamic>? ?? const [])
          .cast<Map<String, dynamic>>()
          .map(SectionView.fromJson)
          .toList();
      await prefs.setString(_cacheKey(nodeId, sectionKey), jsonEncode(views));
      return views;
    } on DioException {
      final cached = prefs.getString(_cacheKey(nodeId, sectionKey));
      if (cached != null) {
        return (jsonDecode(cached) as List<dynamic>)
            .cast<Map<String, dynamic>>()
            .map(SectionView.fromJson)
            .toList();
      }
      rethrow;
    }
  }

  Future<SectionView> create({
    required String nodeId,
    required String sectionKey,
    required String name,
    required Object? queryAst,
  }) async {
    final response = await dio.post<Map<String, dynamic>>(
      sectionPath(nodeId, sectionKey),
      data: {'name': name, 'queryAst': queryAst},
    );
    return SectionView.fromJson(response.data!['view'] as Map<String, dynamic>);
  }

  Future<SectionView> patch({
    required String nodeId,
    required String sectionKey,
    required String viewId,
    String? name,
    Object? queryAst,
  }) async {
    final response = await dio.patch<Map<String, dynamic>>(
      '${sectionPath(nodeId, sectionKey)}/$viewId',
      data: {
        'name': ?name,
        'queryAst': ?queryAst,
      },
    );
    return SectionView.fromJson(response.data!['view'] as Map<String, dynamic>);
  }

  Future<List<SectionView>> reorder({
    required String nodeId,
    required String sectionKey,
    required List<String> orderedIds,
  }) async {
    final response = await dio.put<Map<String, dynamic>>(
      '${sectionPath(nodeId, sectionKey)}/order',
      data: {'orderedIds': orderedIds},
    );
    return (response.data?['views'] as List<dynamic>? ?? const [])
        .cast<Map<String, dynamic>>()
        .map(SectionView.fromJson)
        .toList();
  }

  Future<void> delete({
    required String nodeId,
    required String sectionKey,
    required String viewId,
  }) async {
    await dio.delete<void>('${sectionPath(nodeId, sectionKey)}/$viewId');
  }

  List<SectionView> _cached(String nodeId, String sectionKey) {
    final cached = prefs.getString(_cacheKey(nodeId, sectionKey));
    if (cached == null) return const [];
    try {
      return (jsonDecode(cached) as List<dynamic>)
          .cast<Map<String, dynamic>>()
          .map(SectionView.fromJson)
          .toList();
    } catch (_) {
      return const [];
    }
  }

  String _cacheKey(String nodeId, String sectionKey) =>
      'notees.sectionViews.v1.$nodeId.$sectionKey';
}
