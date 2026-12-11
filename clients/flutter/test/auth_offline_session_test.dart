import 'dart:convert';

import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/secure/secure_storage.dart';
import 'package:notees/data/models/user.dart';
import 'package:notees/data/repositories/auth_repository.dart';
import 'package:notees/data/repositories/server_repository.dart';
import 'package:notees/features/auth/providers/auth_provider.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// Offline session restore: an unreachable server (network failure, timeout,
/// 5xx) must keep the signed-in session and remembered workspace instead of
/// bouncing to the login screen; only a 401/403 credential rejection or an
/// explicit logout clears the cached profile (the web client's boot law).
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  // No local SQLite target so AuthProvider tests run without sqflite fakes.
  setUpAll(() => debugDefaultTargetPlatformOverride = TargetPlatform.fuchsia);
  tearDownAll(() => debugDefaultTargetPlatformOverride = null);

  TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
      .setMockMethodCallHandler(
        const MethodChannel('plugins.flutter.io/path_provider'),
        (call) async => '/tmp',
      );

  final secureValues = <String, String>{};
  final storage = _MemorySecureStorage(secureValues);

  const serverId = 'server-1';
  const userJson = <String, dynamic>{
    'id': '30000000-0000-4000-8000-000000000001',
    'email': 'owner@example.com',
    'displayName': 'Owner',
    'name': 'Owner',
    'surnames': null,
    'isAdmin': false,
  };

  late SharedPreferences prefs;
  late ServerRepository serverRepository;

  setUp(() async {
    secureValues.clear();
    secureValues['access_token'] = 'tok-1';
    SharedPreferences.setMockInitialValues({});
    prefs = await SharedPreferences.getInstance();
    serverRepository = ServerRepository(prefs: prefs);
  });

  Dio scriptedDio(
    Future<Response<dynamic>> Function(RequestOptions options) handler,
  ) {
    final dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, next) async {
          try {
            final response = await handler(options);
            final status = response.statusCode ?? 200;
            if (status < 200 || status >= 300) {
              next.reject(
                DioException(
                  requestOptions: options,
                  response: response,
                  type: DioExceptionType.badResponse,
                ),
              );
            } else {
              next.resolve(response);
            }
          } on DioException catch (e) {
            next.reject(e);
          }
        },
      ),
    );
    return dio;
  }

  Response<dynamic> ok(RequestOptions options, Object body) =>
      Response(requestOptions: options, data: body, statusCode: 200);

  DioException unreachable(RequestOptions options) => DioException(
    requestOptions: options,
    type: DioExceptionType.connectionError,
    error: 'SocketException: Connection refused',
  );

  group('AuthRepository cached profile', () {
    test(
      'an online check caches the profile; a network failure restores it',
      () async {
        var online = true;
        final repo = AuthRepository(
          dio: scriptedDio((options) async {
            if (!online) throw unreachable(options);
            return ok(options, userJson);
          }),
          secureStorage: storage,
          serverId: serverId,
        );

        final live = await repo.checkSession();
        expect(live?.email, 'owner@example.com');
        expect(secureValues['cached_user_$serverId'], isNotNull);

        online = false;
        final restored = await repo.checkSession();
        expect(restored?.uuid, '30000000-0000-4000-8000-000000000001');
        expect(restored?.email, 'owner@example.com');
        expect(restored?.isLocal, isFalse);
      },
    );

    test('a 5xx response also falls back to the cached profile', () async {
      secureValues['cached_user_$serverId'] = jsonEncode(userJson);
      final repo = AuthRepository(
        dio: scriptedDio(
          (options) async => Response(requestOptions: options, statusCode: 503),
        ),
        secureStorage: storage,
        serverId: serverId,
      );

      final restored = await repo.checkSession();
      expect(restored?.email, 'owner@example.com');
      expect(secureValues['access_token'], 'tok-1');
    });

    test(
      '401 and 403 reject the credential and clear the cached profile',
      () async {
        for (final status in [401, 403]) {
          secureValues['access_token'] = 'tok-1';
          secureValues['cached_user_$serverId'] = jsonEncode(userJson);
          final repo = AuthRepository(
            dio: scriptedDio(
              (options) async =>
                  Response(requestOptions: options, statusCode: status),
            ),
            secureStorage: storage,
            serverId: serverId,
          );

          expect(await repo.checkSession(), isNull);
          expect(secureValues.containsKey('cached_user_$serverId'), isFalse);
        }
      },
    );

    test(
      'cached profiles are scoped per server and reject corrupt JSON',
      () async {
        secureValues['cached_user_$serverId'] = '{not json';
        final repo = AuthRepository(
          dio: scriptedDio((options) async => throw unreachable(options)),
          secureStorage: storage,
          serverId: serverId,
        );
        expect(await repo.checkSession(), isNull);

        secureValues['cached_user_$serverId'] = jsonEncode(userJson);
        final other = AuthRepository(
          dio: scriptedDio((options) async => throw unreachable(options)),
          secureStorage: storage,
          serverId: 'server-2',
        );
        expect(await other.checkSession(), isNull);
      },
    );

    test(
      'logout clears the token and cached profile even when offline',
      () async {
        secureValues['cached_user_$serverId'] = jsonEncode(userJson);
        final repo = AuthRepository(
          dio: scriptedDio((options) async => throw unreachable(options)),
          secureStorage: storage,
          serverId: serverId,
        );

        await expectLater(repo.logout(), throwsA(isA<DioException>()));
        expect(secureValues.containsKey('access_token'), isFalse);
        expect(secureValues.containsKey('cached_user_$serverId'), isFalse);
      },
    );
  });

  test('a cold boot with the relay down restores the session and remembered '
      'workspace instead of routing to login', () async {
    await serverRepository.addServer(
      url: 'https://notees.example.com',
      nickname: 'Test',
    );

    // Boot 1 (online): session + workspace list succeed.
    final server = (await serverRepository.getActiveServer())!;
    await storage.writeAccessToken('tok-1');
    final repo = AuthRepository(
      dio: scriptedDio((options) async {
        if (options.path == '/auth/me') return ok(options, userJson);
        if (options.path == '/workspaces') {
          return ok(options, {
            'workspaces': [
              {'id': 'ws-1', 'name': 'Personal', 'role': 'owner'},
            ],
          });
        }
        throw unreachable(options);
      }),
      secureStorage: storage,
      serverId: server.id,
    );
    final cached = await repo.checkSession();
    expect(cached, isNotNull);
    await prefs.setString(
      'active_workspace_${server.id}_${cached!.uuid}',
      'ws-1',
    );

    // Boot 2 (relay unreachable): the real fetchSession ->
    // AuthRepository.checkSession path restores the cached profile and
    // remembered workspace.
    final offlineAuth = _OfflineHttpAuthProvider(
      serverRepository: serverRepository,
      secureStorage: storage,
      prefs: prefs,
      sessionDio: scriptedDio((options) async => throw unreachable(options)),
      serverId: server.id,
    );
    addTearDown(offlineAuth.dispose);
    await offlineAuth.initialize();

    expect(offlineAuth.isAuthenticated, isTrue);
    expect(offlineAuth.isLocalMode, isFalse);
    expect(offlineAuth.user?.email, 'owner@example.com');
    expect(offlineAuth.activeWorkspaceId, 'ws-1');
    expect(offlineAuth.hasValidWorkspace, isTrue);
    expect(offlineAuth.error, isNull);
  });
}

class _MemorySecureStorage extends SecureStorage {
  _MemorySecureStorage(this.values);

  final Map<String, String> values;

  @override
  Future<void> writeAccessToken(String token) async =>
      values['access_token'] = token;

  @override
  Future<String?> readAccessToken() async => values['access_token'];

  @override
  Future<void> deleteAccessToken() async => values.remove('access_token');

  @override
  Future<String?> readApiKey(String serverId) async => null;

  @override
  Future<void> writeCachedUser(String serverId, String json) async =>
      values['cached_user_$serverId'] = json;

  @override
  Future<String?> readCachedUser(String serverId) async =>
      values['cached_user_$serverId'];

  @override
  Future<void> deleteCachedUser(String serverId) async =>
      values.remove('cached_user_$serverId');
}

class _OfflineHttpAuthProvider extends AuthProvider {
  _OfflineHttpAuthProvider({
    required super.serverRepository,
    required super.secureStorage,
    required super.prefs,
    required this.sessionDio,
    required this.serverId,
  });

  final Dio sessionDio;
  final String serverId;

  @override
  Future<User?> fetchSession() => AuthRepository(
    dio: sessionDio,
    secureStorage: secureStorage,
    serverId: serverId,
  ).checkSession();
}
