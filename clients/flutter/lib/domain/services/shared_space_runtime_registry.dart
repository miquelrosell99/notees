import 'package:dio/dio.dart';

import 'shared_space_runtime.dart';
import 'sync_v2_service.dart';

class SharedSpaceRuntimeRegistry {
  SharedSpaceRuntimeRegistry._();

  static final _runtimes = <SyncV2Service, SharedSpaceRuntime>{};

  static SharedSpaceRuntime forSource({
    required SyncV2Service source,
    required Dio dio,
    required String ownerUserId,
  }) => _runtimes.putIfAbsent(
    source,
    () =>
        SharedSpaceRuntime(source: source, dio: dio, ownerUserId: ownerUserId),
  );

  static Future<void> closeAll() async {
    final runtimes = _runtimes.values.toList();
    _runtimes.clear();
    for (final runtime in runtimes) {
      await runtime.close();
      runtime.dispose();
    }
  }
}
