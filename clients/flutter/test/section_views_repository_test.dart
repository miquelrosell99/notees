import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/repositories/section_views_repository.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  late SharedPreferences prefs;
  late Dio dio;
  late List<({String method, String path, Object? data})> calls;
  late SectionViewsRepository repository;

  final viewJson = {
    'id': 'view-1',
    'nodeId': 'node-1',
    'sectionKey': '',
    'name': 'Active',
    'sequence': 0,
    'queryAst': {'version': 2},
    'createdAt': 1,
    'updatedAt': 2,
  };

  setUp(() async {
    SharedPreferences.setMockInitialValues({});
    prefs = await SharedPreferences.getInstance();
    calls = [];
    dio = Dio();
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) {
          calls.add((
            method: options.method,
            path: options.path,
            data: options.data,
          ));
          switch (options.method) {
            case 'GET':
              handler.resolve(
                Response(
                  requestOptions: options,
                  data: {
                    'views': [viewJson],
                  },
                  statusCode: 200,
                ),
              );
            case 'POST':
              handler.resolve(
                Response(
                  requestOptions: options,
                  data: {'view': viewJson},
                  statusCode: 201,
                ),
              );
            case 'PATCH':
              handler.resolve(
                Response(
                  requestOptions: options,
                  data: {'view': viewJson},
                  statusCode: 200,
                ),
              );
            case 'PUT':
              handler.resolve(
                Response(
                  requestOptions: options,
                  data: {
                    'views': [viewJson],
                  },
                  statusCode: 200,
                ),
              );
            case 'DELETE':
              handler.resolve(
                Response(requestOptions: options, statusCode: 204),
              );
          }
        },
      ),
    );
    repository = SectionViewsRepository(dio: dio, prefs: prefs);
  });

  test(
    'the empty section uses the sentinel and all mutations use the hosted API',
    () async {
      await repository.list('node-1', '');
      await repository.create(
        nodeId: 'node-1',
        sectionKey: '',
        name: 'A',
        queryAst: null,
      );
      await repository.patch(
        nodeId: 'node-1',
        sectionKey: '',
        viewId: 'view-1',
        name: 'B',
      );
      await repository.reorder(
        nodeId: 'node-1',
        sectionKey: '',
        orderedIds: ['view-1'],
      );
      await repository.delete(
        nodeId: 'node-1',
        sectionKey: '',
        viewId: 'view-1',
      );

      expect(calls.map((call) => call.method), [
        'GET',
        'POST',
        'PATCH',
        'PUT',
        'DELETE',
      ]);
      expect(calls[0].path, '/nodes/node-1/sections/-/views');
      expect(calls[1].path, '/nodes/node-1/sections/-/views');
      expect(calls[2].path, '/nodes/node-1/sections/-/views/view-1');
      expect(calls[3].path, '/nodes/node-1/sections/-/views/order');
      expect(calls[4].path, '/nodes/node-1/sections/-/views/view-1');
    },
  );

  test('serverless mode reads local cache without a request', () async {
    await repository.list('node-1', '');
    var requested = false;
    final offline = Dio()
      ..interceptors.add(
        InterceptorsWrapper(
          onRequest: (options, handler) {
            requested = true;
            handler.reject(
              DioException(
                requestOptions: options,
                type: DioExceptionType.connectionError,
              ),
            );
          },
        ),
      );
    final cached = await SectionViewsRepository(
      dio: offline,
      prefs: prefs,
      serverless: true,
    ).list('node-1', '');

    expect(cached.single.id, 'view-1');
    expect(requested, isFalse);
  });

  test('offline reads fall back to the last synchronized copy', () async {
    await repository.list('node-1', '');
    final offline = Dio()
      ..interceptors.add(
        InterceptorsWrapper(
          onRequest: (options, handler) {
            handler.reject(
              DioException(
                requestOptions: options,
                type: DioExceptionType.connectionError,
              ),
            );
          },
        ),
      );
    final cached = await SectionViewsRepository(
      dio: offline,
      prefs: prefs,
    ).list('node-1', '');

    expect(cached.single.id, 'view-1');
    expect(cached.single.name, 'Active');
  });
}
