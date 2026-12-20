import 'package:material_ui/material_ui.dart';

import '../../data/models/node.dart';
import '../../data/repositories/node_repository.dart';
import '../../domain/services/template_service.dart';
import '../../features/editor/widgets/template_variable_sheet.dart';

Future<Map<String, String>?> collectTemplateVariables(
  BuildContext context,
  NodeRepository repo,
  Node template, {
  String currentPageName = '',
}) async {
  final names = await repo.extractTemplateVariables(template.uuid);
  if (names.isEmpty) return <String, String>{};
  final dynamicValues = computeDynamicTemplateVariables(
    names,
    currentPageName: currentPageName,
  );
  if (!context.mounted) return null;
  return TemplateVariableSheet.show(
    context,
    templateName: template.displayName,
    variableNames: names,
    dynamicValues: dynamicValues,
  );
}
