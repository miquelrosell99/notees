import 'node.dart';

class ClassExtender {
  const ClassExtender({required this.node, this.children = const []});

  final Node node;
  final List<ClassExtender> children;
}
