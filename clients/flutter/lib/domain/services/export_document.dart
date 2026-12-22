import 'dart:convert';

import '../../core/utils/date_uuid.dart';
import '../../core/utils/node_display_name.dart';

class ExportOptions {
  const ExportOptions({
    this.includeEmbedded = false,
    this.includeOutline = true,
    this.hideEmptyProperties = true,
    this.showTypeLabels = false,
    this.pageFormat = 'a4',
    this.layout = 'notes',
    this.includeAssets = false,
    this.includeFrontmatter = true,
    this.maxDepth,
    this.whiteboardMode = 'inline',
    this.filenamePolicy = 'uuid',
    this.refAccessGate,
    this.redactedRefLabel = 'not shared',
  });

  final bool includeEmbedded;
  final bool includeOutline;
  final bool hideEmptyProperties;
  final bool showTypeLabels;
  final String pageFormat;
  final String layout;
  final bool includeAssets;
  final bool includeFrontmatter;
  final int? maxDepth;
  final String whiteboardMode;
  final String filenamePolicy;
  final bool Function(String id)? refAccessGate;
  final String redactedRefLabel;

  ExportOptions copyWith({
    bool? includeEmbedded,
    bool? includeOutline,
    bool? hideEmptyProperties,
    bool? showTypeLabels,
    String? pageFormat,
    String? layout,
    bool? includeAssets,
    bool? includeFrontmatter,
    int? maxDepth,
    String? whiteboardMode,
    String? filenamePolicy,
    bool Function(String id)? refAccessGate,
    String? redactedRefLabel,
  }) => ExportOptions(
    includeEmbedded: includeEmbedded ?? this.includeEmbedded,
    includeOutline: includeOutline ?? this.includeOutline,
    hideEmptyProperties: hideEmptyProperties ?? this.hideEmptyProperties,
    showTypeLabels: showTypeLabels ?? this.showTypeLabels,
    pageFormat: pageFormat ?? this.pageFormat,
    layout: layout ?? this.layout,
    includeAssets: includeAssets ?? this.includeAssets,
    includeFrontmatter: includeFrontmatter ?? this.includeFrontmatter,
    maxDepth: maxDepth ?? this.maxDepth,
    whiteboardMode: whiteboardMode ?? this.whiteboardMode,
    filenamePolicy: filenamePolicy ?? this.filenamePolicy,
    refAccessGate: refAccessGate ?? this.refAccessGate,
    redactedRefLabel: redactedRefLabel ?? this.redactedRefLabel,
  );
}

class ExportPropertyValue {
  const ExportPropertyValue({
    required this.schemaId,
    required this.schemaName,
    this.schemaType,
    this.schemaOptions,
    required this.value,
    this.metadata,
  });

  final String schemaId;
  final String schemaName;
  final String? schemaType;
  final List<Map<String, dynamic>>? schemaOptions;
  final dynamic value;
  final Map<String, dynamic>? metadata;
}

class ExportDocumentProperty extends ExportPropertyValue {
  const ExportDocumentProperty({
    required super.schemaId,
    required super.schemaName,
    super.schemaType,
    super.schemaOptions,
    required super.value,
    super.metadata,
    required this.display,
    this.displayEntries,
    this.resolvedQualifiers,
  });

  final String display;
  final List<String?>? displayEntries;
  final Map<String, String>? resolvedQualifiers;
}

class ExportNode {
  const ExportNode({
    required this.id,
    required this.isClass,
    required this.isEmbedded,
    required this.parentId,
    required this.name,
    required this.contentAst,
    required this.classIds,
    required this.properties,
    this.coverAssetId,
    this.bannerAssetId,
    this.aliasedNodeId,
  });

  final int isClass;
  final int isEmbedded;
  final String id;
  final String? parentId;
  final String? name;
  final List<Map<String, dynamic>> contentAst;
  final List<String> classIds;
  final List<ExportPropertyValue> properties;
  final String? coverAssetId;
  final String? bannerAssetId;
  final String? aliasedNodeId;
}

class ExportContext {
  const ExportContext({
    required this.nameOf,
    this.childrenOf,
    this.nodeOf,
    this.linkTarget,
    this.assetPath,
    this.colorOf,
    this.iconOf,
  });

  final String? Function(String id) nameOf;
  final List<ExportNode> Function(String id)? childrenOf;
  final ExportNode? Function(String id)? nodeOf;
  final ({String path})? Function(String id)? linkTarget;
  final String? Function(String assetId)? assetPath;
  final String? Function(String classId)? colorOf;
  final String? Function(String nodeId)? iconOf;
}

class ExportSpan {
  const ExportSpan({
    required this.kind,
    this.text = '',
    this.marks = const [],
    this.targetNodeId = '',
    this.name = '',
    this.classId = '',
    this.verb = '',
    this.locator,
    this.icon,
    this.linkPath,
  });

  final String kind;
  final String text;
  final List<String> marks;
  final String targetNodeId;
  final String name;
  final String classId;
  final String verb;
  final String? locator;
  final String? icon;
  final String? linkPath;
}

class ExportBlock {
  const ExportBlock({
    required this.kind,
    this.spans = const [],
    this.assetId = '',
    this.assetPath,
    this.nodeId = '',
    this.inlined,
    this.linkName,
    this.linkPath,
    this.redactedLabel,
    this.queryAst,
    this.layout,
  });

  final String kind;
  final List<ExportSpan> spans;
  final String assetId;
  final String? assetPath;
  final String nodeId;
  final ExportDocument? inlined;
  final String? linkName;
  final String? linkPath;
  final String? redactedLabel;
  final dynamic queryAst;
  final Map<String, dynamic>? layout;
}

class ExportDocumentChild {
  const ExportDocumentChild({
    required this.id,
    required this.title,
    required this.isEmbedded,
    required this.classIds,
    required this.classNames,
    required this.properties,
    required this.blocks,
    required this.children,
    this.classColors,
    this.linkPath,
    this.cut,
  });

  final String id;
  final String title;
  final bool isEmbedded;
  final List<String> classIds;
  final List<String> classNames;
  final List<String?>? classColors;
  final String? linkPath;
  final List<ExportDocumentProperty> properties;
  final List<ExportBlock> blocks;
  final List<ExportDocumentChild> children;
  final String? cut;
}

class ExportDocument {
  const ExportDocument({
    required this.nodeId,
    required this.title,
    required this.rendersDocumentChrome,
    required this.isClass,
    required this.isEmbedded,
    required this.parentId,
    required this.blocks,
    required this.properties,
    required this.classIds,
    required this.classNames,
    required this.children,
    required this.assetRefs,
    this.classColors,
  });

  final String nodeId;
  final String title;
  final bool rendersDocumentChrome;
  final bool isClass;
  final bool isEmbedded;
  final String? parentId;
  final List<ExportBlock> blocks;
  final List<ExportDocumentProperty> properties;
  final List<String> classIds;
  final List<String> classNames;
  final List<String?>? classColors;
  final List<ExportDocumentChild> children;
  final List<String> assetRefs;
}

String normalizeInlineName(String name) =>
    name.replaceAll(RegExp(r'\s+'), ' ').trim();

String qualifierDisplayOf(dynamic value) {
  if (value is String) return value;
  if (value is Map && value['nodeId'] is String) {
    final id = value['nodeId'] as String;
    final parsed = parseDateNodeId(id);
    if (parsed != null) {
      final year = parsed.year.toString().padLeft(4, '0');
      final month = parsed.month.toString().padLeft(2, '0');
      return switch (parsed.precision) {
        DateNodePrecision.year => year,
        DateNodePrecision.month => '$year-$month',
        DateNodePrecision.day =>
          '$year-$month-${parsed.day.toString().padLeft(2, '0')}',
      };
    }
    return id;
  }
  return '$value';
}

String qualifierTail(ExportDocumentProperty property) {
  final resolved = property.resolvedQualifiers;
  final entries = resolved != null
      ? [for (final entry in resolved.entries) '${entry.key} ${entry.value}']
      : [
          for (final entry
              in property.metadata?.entries ?? const Iterable.empty())
            '${entry.key} ${qualifierDisplayOf(entry.value)}',
        ];
  return entries.isEmpty ? '' : ' (${entries.join(', ')})';
}

bool isEmptyPropertyValue(dynamic value) {
  if (value == null) return true;
  if (value is String) return value.trim().isEmpty;
  if (value is List) return value.isEmpty;
  return false;
}

String whiteboardSidecarPath(String ownerId, int index) =>
    index == 0 ? '$ownerId.whiteboard.json' : '$ownerId.$index.whiteboard.json';

List<ExportBlock> withoutLeadingTitleBlocks(
  String title,
  List<ExportBlock> blocks,
) {
  final normalized = normalizeInlineName(title);
  if (normalized.isEmpty || blocks.isEmpty) return blocks;
  final first = blocks.first;
  if (first.kind != 'paragraph' || first.spans.isEmpty) return blocks;
  final span = first.spans.first;
  if (span.kind != 'text' || normalizeInlineName(span.text) != normalized) {
    return blocks;
  }
  final remaining = first.spans.sublist(1);
  if (remaining.isEmpty) return blocks.sublist(1);
  return [
    ExportBlock(kind: 'paragraph', spans: remaining),
    ...blocks.sublist(1),
  ];
}

List<ExportBlock> withoutLeadingTitle(ExportDocument document) =>
    document.rendersDocumentChrome
    ? withoutLeadingTitleBlocks(document.title, document.blocks)
    : document.blocks;

ExportDocument buildExportDocument(
  ExportNode node,
  ExportContext ctx,
  ExportOptions options, [
  Set<String>? visited,
  List<String>? assetRefs,
]) {
  final path = visited ?? {node.id};
  final collected = assetRefs ?? <String>[];
  final title = node.name ?? deriveDisplayName(node.contentAst);
  return ExportDocument(
    nodeId: node.id,
    title: title,
    rendersDocumentChrome:
        !(node.isClass == 0 && node.parentId != null && node.isEmbedded == 1),
    isClass: node.isClass == 1,
    isEmbedded: node.isEmbedded == 1,
    parentId: node.parentId,
    blocks: _buildBlocks(node.contentAst, ctx, options, path, collected),
    properties: [
      for (final property in node.properties)
        _resolvePropertyDisplay(property, ctx, options),
    ],
    classIds: node.classIds,
    classNames: [
      for (final id in node.classIds) normalizeInlineName(ctx.nameOf(id) ?? id),
    ],
    classColors: ctx.colorOf == null
        ? null
        : [for (final id in node.classIds) ctx.colorOf!(id)],
    children: options.includeOutline
        ? _buildChildren(node.id, ctx, options, path, 1, collected)
        : const [],
    assetRefs: collected,
  );
}

List<ExportBlock> buildExportBlocks(
  List<Map<String, dynamic>>? ast,
  ExportContext ctx, [
  ExportOptions options = const ExportOptions(),
]) => _buildBlocks(ast, ctx, options, const {}, []);

String? _refNameOf(ExportContext ctx, ExportOptions options, String id) {
  final gate = options.refAccessGate;
  if (gate != null && !gate(id)) return options.redactedRefLabel;
  return ctx.nameOf(id);
}

ExportDocumentProperty _resolvePropertyDisplay(
  ExportPropertyValue property,
  ExportContext ctx,
  ExportOptions options,
) {
  String nodeRefDisplay(String refId) =>
      normalizeInlineName(_refNameOf(ctx, options, refId) ?? refId);

  String? slotDisplay(dynamic slot) {
    final refId = slot is Map && slot['nodeId'] is String
        ? slot['nodeId'] as String
        : slot is String
        ? slot
        : null;
    if (refId == null) return null;
    final label = nodeRefDisplay(refId);
    final time = slot is Map && _validTime(slot['time'])
        ? slot['time'] as String
        : null;
    return time == null ? label : '$label $time';
  }

  String? optionLabel(dynamic entry) {
    if (entry is! String || property.schemaOptions == null) return null;
    for (final option in property.schemaOptions!) {
      if (option['id'] == entry) return option['label'] as String?;
    }
    return null;
  }

  final nodeTyped = const {
    'datetime',
    'object',
    'asset',
  }.contains(property.schemaType);
  String entryText(dynamic entry) {
    final label = optionLabel(entry);
    if (label != null) return label;
    if (entry is String) return nodeTyped ? nodeRefDisplay(entry) : entry;
    if (entry is num) return '$entry';
    if (entry is bool) return entry ? '☑' : '☐';
    if (entry is Map && _isRangeDatetimeValue(entry)) {
      return '${slotDisplay(entry['start']) ?? '…'} → ${slotDisplay(entry['end']) ?? '…'}';
    }
    if (entry is Map && entry['nodeId'] is String) {
      return slotDisplay(entry) ?? '';
    }
    return jsonEncode(entry);
  }

  var display = '';
  List<String?>? entries;
  final value = property.value;
  if (value is Map && value['nodeId'] == null && _isRangeDatetimeValue(value)) {
    entries = [slotDisplay(value['start']), slotDisplay(value['end'])];
    display = '${entries[0] ?? '…'} → ${entries[1] ?? '…'}';
  } else if (value is List) {
    if (value.isEmpty) {
      display = '[]';
    } else {
      entries = [for (final entry in value) entryText(entry)];
      display = entries.join(', ');
    }
  } else if (optionLabel(value) != null) {
    display = optionLabel(value)!;
  } else if (value is String) {
    display = nodeTyped ? nodeRefDisplay(value) : value;
  } else if (value is num) {
    display = '$value';
  } else if (value is bool) {
    display = value ? '☑' : '☐';
  } else if (value == null) {
    display = '';
  } else if (value is Map && value['nodeId'] is String) {
    display = slotDisplay(value) ?? '';
  } else {
    display = jsonEncode(value);
  }

  Map<String, String>? qualifiers;
  if (property.metadata?.isNotEmpty == true) {
    qualifiers = {};
    for (final entry in property.metadata!.entries) {
      final refId = entry.value is Map && entry.value['nodeId'] is String
          ? entry.value['nodeId'] as String
          : entry.value is String
          ? entry.value as String
          : null;
      if (refId != null) {
        final named = _refNameOf(ctx, options, refId);
        if (named != null) {
          qualifiers[entry.key] = normalizeInlineName(named);
        } else {
          qualifiers[entry.key] = qualifierDisplayOf(entry.value);
        }
      } else {
        qualifiers[entry.key] = '${entry.value}';
      }
    }
  }
  return ExportDocumentProperty(
    schemaId: property.schemaId,
    schemaName: property.schemaName,
    schemaType: property.schemaType,
    schemaOptions: property.schemaOptions,
    value: property.value,
    metadata: property.metadata,
    display: display,
    displayEntries: entries,
    resolvedQualifiers: qualifiers,
  );
}

bool _validTime(dynamic value) =>
    value is String && RegExp(r'^([01]\d|2[0-3]):[0-5]\d$').hasMatch(value);

bool _isRangeDatetimeValue(dynamic value) =>
    value is Map &&
    !value.containsKey('nodeId') &&
    (value.containsKey('start') || value.containsKey('end'));

List<ExportBlock> _buildBlocks(
  List<Map<String, dynamic>>? ast,
  ExportContext ctx,
  ExportOptions options,
  Set<String> visited,
  List<String> assetRefs,
) {
  if (ast == null) return const [];
  if (ast.length == 1 &&
      ast.first['type'] == 'text' &&
      ast.first['text'] == '---' &&
      (ast.first['marks'] as List? ?? const []).isEmpty) {
    return const [ExportBlock(kind: 'rule')];
  }
  final out = <ExportBlock>[];
  var spans = <ExportSpan>[];
  void flush() {
    if (spans.isNotEmpty) {
      out.add(ExportBlock(kind: 'paragraph', spans: spans));
      spans = <ExportSpan>[];
    }
  }

  for (final token in ast) {
    final type = token['type'];
    if (type == 'quote' || type == 'heading') {
      flush();
      out.add(
        ExportBlock(
          kind: type as String,
          spans: [
            for (final child in token['children'] as List? ?? const [])
              _buildSpan(child as Map<String, dynamic>, ctx, options),
          ],
        ),
      );
    } else if (type == 'asset_ref') {
      flush();
      final id = token['assetId'] as String;
      if (!assetRefs.contains(id)) assetRefs.add(id);
      out.add(
        ExportBlock(
          kind: 'asset',
          assetId: id,
          assetPath: ctx.assetPath?.call(id),
        ),
      );
    } else if (type == 'embed_ref') {
      flush();
      final id = token['nodeId'] as String;
      final redacted =
          options.refAccessGate != null && !options.refAccessGate!(id);
      final inlined = _resolveEmbed(id, ctx, options, visited, assetRefs);
      final link = !redacted && inlined == null
          ? _resolveEmbedLink(id, ctx, options)
          : null;
      out.add(
        ExportBlock(
          kind: 'embed',
          nodeId: id,
          inlined: inlined,
          linkName: link?.$1,
          linkPath: link?.$2,
          redactedLabel: redacted ? options.redactedRefLabel : null,
        ),
      );
    } else if (type == 'query') {
      flush();
      out.add(ExportBlock(kind: 'query', queryAst: token['queryAst']));
    } else if (type == 'whiteboard') {
      flush();
      out.add(
        ExportBlock(
          kind: 'whiteboard',
          layout: Map<String, dynamic>.from(token['layout'] as Map),
        ),
      );
    } else if (type == 'code_block') {
      flush();
      out.add(
        ExportBlock(
          kind: 'paragraph',
          spans: [
            ExportSpan(
              kind: 'text',
              text: token['text'] as String? ?? '',
              marks: const ['code'],
            ),
          ],
        ),
      );
    } else if (type == 'hr') {
      flush();
    } else {
      spans.add(_buildSpan(token, ctx, options));
    }
  }
  flush();
  return out;
}

ExportDocument? _resolveEmbed(
  String nodeId,
  ExportContext ctx,
  ExportOptions options,
  Set<String> visited,
  List<String> assetRefs,
) {
  if (!options.includeEmbedded ||
      ctx.nodeOf == null ||
      visited.contains(nodeId) ||
      (options.refAccessGate != null && !options.refAccessGate!(nodeId))) {
    return null;
  }
  final target = ctx.nodeOf!(nodeId);
  if (target == null) return null;
  return buildExportDocument(target, ctx, options, {
    ...visited,
    nodeId,
  }, assetRefs);
}

(String, String)? _resolveEmbedLink(
  String nodeId,
  ExportContext ctx,
  ExportOptions options,
) {
  final target = ctx.linkTarget?.call(nodeId);
  if (target == null) return null;
  return (
    normalizeInlineName(_refNameOf(ctx, options, nodeId) ?? nodeId),
    target.path,
  );
}

ExportSpan _buildSpan(
  Map<String, dynamic> token,
  ExportContext ctx,
  ExportOptions options,
) {
  final type = token['type'];
  if (type == 'text') {
    return ExportSpan(
      kind: 'text',
      text: token['text'] as String? ?? '',
      marks: (token['marks'] as List? ?? const []).cast<String>(),
    );
  }
  if (type == 'hard_break') return const ExportSpan(kind: 'hardBreak');
  if (type == 'mention') {
    final id = token['targetNodeId'] as String;
    final gated = options.refAccessGate != null && !options.refAccessGate!(id);
    final raw = token['customLabel'] ?? _refNameOf(ctx, options, id) ?? id;
    final link = ctx.linkTarget?.call(id);
    return ExportSpan(
      kind: 'mention',
      targetNodeId: id,
      name: normalizeInlineName(raw as String),
      icon: ctx.iconOf == null || gated ? null : ctx.iconOf!(id),
      linkPath: link?.path,
    );
  }
  if (type == 'class_link') {
    final id = token['classId'] as String;
    final raw = token['displayText'] ?? _refNameOf(ctx, options, id) ?? id;
    return ExportSpan(
      kind: 'classLink',
      classId: id,
      name: normalizeInlineName(
        raw as String,
      ).replaceAll(RegExp(r'\s+'), '-').replaceFirst(RegExp(r'^#+'), ''),
    );
  }
  if (type == 'typed_link') {
    final verb = token['verb'];
    final renderedVerb = verb is String
        ? verb
        : verb is Map && verb['propertySchemaId'] is String
        ? _refNameOf(ctx, options, verb['propertySchemaId'] as String) ??
              verb['propertySchemaId'] as String
        : '$verb';
    final locator = (token['metadata'] as Map?)?['locator'];
    return ExportSpan(
      kind: 'typedLink',
      verb: normalizeInlineName(renderedVerb),
      text: token['text'] as String? ?? '',
      locator: locator == null ? null : normalizeInlineName('$locator'),
    );
  }
  if (type == 'math') {
    return ExportSpan(kind: 'math', text: token['expression'] as String? ?? '');
  }
  throw ArgumentError('unsupported content token $type');
}

List<ExportDocumentChild> _buildChildren(
  String id,
  ExportContext ctx,
  ExportOptions options,
  Set<String> visited,
  int depth,
  List<String> assetRefs,
) {
  final resolver = ctx.childrenOf;
  if (resolver == null) return const [];
  final rows = resolver(id);
  if (rows.isEmpty) return const [];
  final out = <ExportDocumentChild>[];
  for (final child in rows) {
    if (visited.contains(child.id)) {
      out.add(
        ExportDocumentChild(
          id: child.id,
          title: '',
          isEmbedded: false,
          classIds: const [],
          classNames: const [],
          properties: const [],
          blocks: const [],
          children: const [],
          cut: 'cycle',
        ),
      );
      continue;
    }
    if (options.maxDepth != null && depth > options.maxDepth!) {
      out.add(
        ExportDocumentChild(
          id: child.id,
          title: '',
          isEmbedded: false,
          classIds: const [],
          classNames: const [],
          properties: const [],
          blocks: const [],
          children: const [],
          cut: 'depth',
        ),
      );
      continue;
    }
    final childVisited = {...visited, child.id};
    out.add(
      ExportDocumentChild(
        id: child.id,
        title: child.name ?? deriveDisplayName(child.contentAst),
        isEmbedded: child.isEmbedded == 1,
        classIds: child.classIds,
        classNames: [
          for (final classId in child.classIds)
            normalizeInlineName(ctx.nameOf(classId) ?? classId),
        ],
        classColors: ctx.colorOf == null
            ? null
            : [for (final classId in child.classIds) ctx.colorOf!(classId)],
        linkPath: ctx.linkTarget?.call(child.id)?.path,
        properties: [
          for (final property in child.properties)
            _resolvePropertyDisplay(property, ctx, options),
        ],
        blocks: _buildBlocks(
          child.contentAst,
          ctx,
          options,
          childVisited,
          assetRefs,
        ),
        children: _buildChildren(
          child.id,
          ctx,
          options,
          childVisited,
          depth + 1,
          assetRefs,
        ),
      ),
    );
  }
  return out;
}
