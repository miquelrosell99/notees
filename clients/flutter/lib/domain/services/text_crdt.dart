import 'dart:convert';

/// Deterministic RGA sequence CRDT over inline content atoms (lockstep with
/// `packages/domain/src/text-crdt.ts`): Unicode code points (with marks) +
/// atomic rich tokens. Sibling insertions at one origin order by descending
/// `(lamport, replica, index)`; descendants follow their ancestor. Structural
/// `object.update` writes splice against `baseAst` / `baseAnchors` in the
/// reserved `SPLICE_LAMPORT_BASE + hlc.physical * 1000 + hlc.logical` band so
/// `object.update` and `object.text.merge` commute in any arrival order.
const int textCrdtStateVersion = 1;
const String seedReplicaId = '00000000-0000-0000-0000-000000000000';
const int spliceLamportBase = 1000000000000000;

typedef TextElementId = (int, String, int);
typedef TextAtom = Map<String, dynamic>;
typedef ContentAst = List<Map<String, dynamic>>;

String elementKey(TextElementId id) => '${id.$1}:${id.$2}:${id.$3}';

int compareElementIds(TextElementId a, TextElementId b) {
  if (a.$1 != b.$1) return a.$1 < b.$1 ? -1 : 1;
  final c = a.$2.compareTo(b.$2);
  if (c != 0) return c;
  if (a.$3 != b.$3) return a.$3 < b.$3 ? -1 : 1;
  return 0;
}

bool _sameMarks(List<dynamic>? a, List<dynamic>? b) {
  final left = a ?? const [];
  final right = b ?? const [];
  if (left.length != right.length) return false;
  for (var i = 0; i < left.length; i++) {
    if (left[i] != right[i]) return false;
  }
  return true;
}

bool sameTextAtom(TextAtom a, TextAtom b) {
  if (a['kind'] != b['kind']) return false;
  if (a['kind'] == 'text') {
    return a['char'] == b['char'] && _sameMarks(a['marks'] as List?, b['marks'] as List?);
  }
  return jsonEncode(a['token']) == jsonEncode(b['token']);
}

List<TextAtom> contentAstToAtoms(ContentAst ast) {
  final atoms = <TextAtom>[];
  for (final token in ast) {
    if (token['type'] == 'text') {
      final marks = token['marks'] as List?;
      for (final rune in (token['text'] as String).runes) {
        final atom = <String, dynamic>{'kind': 'text', 'char': String.fromCharCode(rune)};
        if (marks != null && marks.isNotEmpty) atom['marks'] = List<dynamic>.from(marks);
        atoms.add(atom);
      }
    } else {
      atoms.add({'kind': 'token', 'token': token});
    }
  }
  return atoms;
}

class TextElement {
  TextElement({required this.id, required this.origin, required this.atom, this.deleted = false});

  final TextElementId id;
  final TextElementId? origin;
  final TextAtom atom;
  bool deleted;

  Map<String, dynamic> toJson() => {
        'id': [id.$1, id.$2, id.$3],
        'origin': origin == null ? null : [origin!.$1, origin!.$2, origin!.$3],
        'atom': atom,
        'deleted': deleted,
      };

  static TextElement fromJson(Map<String, dynamic> json) {
    final rawId = json['id'] as List;
    final rawOrigin = json['origin'] as List?;
    return TextElement(
      id: (rawId[0].toInt(), rawId[1] as String, rawId[2].toInt()),
      origin: rawOrigin == null
          ? null
          : ((rawOrigin[0] as num).toInt(), rawOrigin[1] as String, (rawOrigin[2] as num).toInt()),
      atom: (json['atom'] as Map).cast<String, dynamic>(),
      deleted: json['deleted'] == true,
    );
  }
}

class TextCrdtState {
  TextCrdtState({
    required this.lamport,
    required this.baseAst,
    required this.baseAnchors,
    required this.elements,
  });

  final int lamport;
  final ContentAst baseAst;
  final List<TextElementId> baseAnchors;
  final List<TextElement> elements;

  String toJson() => jsonEncode({
        'v': textCrdtStateVersion,
        'lamport': lamport,
        'baseAst': baseAst,
        'baseAnchors': [for (final a in baseAnchors) [a.$1, a.$2, a.$3]],
        'elements': [for (final el in elements) el.toJson()],
      });

  static TextCrdtState fromJson(String raw) {
    final data = jsonDecode(raw) as Map<String, dynamic>;
    return TextCrdtState(
      lamport: (data['lamport'] as num).toInt(),
      baseAst: (data['baseAst'] as List).map((e) => (e as Map).cast<String, dynamic>()).toList(),
      baseAnchors: [
        for (final a in data['baseAnchors'] as List)
          ((a as List)[0] as num).toInt() == 0
              ? (0, a[1] as String, (a[2] as num).toInt())
              : ((a[0] as num).toInt(), a[1] as String, (a[2] as num).toInt()),
      ],
      elements: [
        for (final e in data['elements'] as List) TextElement.fromJson((e as Map).cast<String, dynamic>()),
      ],
    );
  }
}

TextCrdtState seedTextState(ContentAst ast) {
  final elements = <TextElement>[];
  final anchors = <TextElementId>[];
  TextElementId? origin;
  final atoms = contentAstToAtoms(ast);
  for (var index = 0; index < atoms.length; index++) {
    final id = (0, seedReplicaId, index);
    elements.add(TextElement(id: id, origin: origin, atom: atoms[index]));
    anchors.add(id);
    origin = id;
  }
  return TextCrdtState(lamport: 0, baseAst: ast, baseAnchors: anchors, elements: elements);
}

/// O(N log N) RGA linearization: descending-id sibling buckets + iterative pre-order DFS.
List<TextElement> orderTextElements(List<TextElement> elements) {
  final byId = {for (final el in elements) elementKey(el.id): el};
  final roots = <TextElement>[];
  final children = <String, List<TextElement>>{};
  for (final el in elements) {
    final originKey = el.origin == null ? null : elementKey(el.origin!);
    if (originKey == null || !byId.containsKey(originKey)) {
      roots.add(el);
    } else {
      children.putIfAbsent(originKey, () => []).add(el);
    }
  }
  int byDescendingId(TextElement a, TextElement b) => -compareElementIds(a.id, b.id);
  roots.sort(byDescendingId);
  for (final bucket in children.values) {
    bucket.sort(byDescendingId);
  }

  final out = <TextElement>[];
  final visited = <String>{};
  final stack = <TextElement>[...roots.reversed];
  while (stack.isNotEmpty) {
    final el = stack.removeLast();
    final key = elementKey(el.id);
    if (!visited.add(key)) continue;
    out.add(el);
    final kids = children[key];
    if (kids != null) {
      for (var i = kids.length - 1; i >= 0; i--) {
        stack.add(kids[i]);
      }
    }
  }
  if (out.length < elements.length) {
    final cyclic = elements.where((el) => !visited.contains(elementKey(el.id))).toList()..sort(byDescendingId);
    for (final el in cyclic) {
      if (visited.add(elementKey(el.id))) out.add(el);
    }
  }
  return out;
}

ContentAst materializeText(TextCrdtState state) => materializeOrderedElements(orderTextElements(state.elements));

ContentAst materializeOrderedElements(List<TextElement> orderedLive) {
  final out = <Map<String, dynamic>>[];
  for (final el in orderedLive) {
    if (el.deleted) continue;
    if (el.atom['kind'] == 'token') {
      out.add((el.atom['token'] as Map).cast<String, dynamic>());
      continue;
    }
    final marks = (el.atom['marks'] as List?)?.isNotEmpty == true ? el.atom['marks'] as List : null;
    if (out.isNotEmpty && out.last['type'] == 'text' && _sameMarks(out.last['marks'] as List?, marks)) {
      out.last['text'] = '${out.last['text']}${el.atom['char']}';
    } else {
      out.add({
        'type': 'text',
        'text': el.atom['char'],
        if (marks != null) 'marks': List<dynamic>.from(marks),
      });
    }
  }
  return out;
}

TextCrdtState applyTextMerge(
  TextCrdtState? existing,
  ContentAst currentAst,
  Map<String, dynamic> payload,
  String replicaId,
) {
  final st = existing ?? seedTextState(currentAst);
  final byId = {for (final el in st.elements) elementKey(el.id): el};
  final batchLamport = (payload['lamport'] as num).toInt();
  var lamport = st.lamport > batchLamport ? st.lamport : batchLamport;
  for (final rawEdit in payload['edits'] as List) {
    final edit = (rawEdit as Map).cast<String, dynamic>();
    if (edit['type'] == 'delete') {
      for (final rawTarget in edit['targets'] as List) {
        final t = (rawTarget as List).cast<dynamic>();
        final el = byId[elementKey(((t[0] as num).toInt(), t[1] as String, (t[2] as num).toInt()))];
        if (el != null) el.deleted = true;
      }
      continue;
    }
    final rawAfter = edit['after'] as List?;
    TextElementId? origin = rawAfter == null
        ? null
        : ((rawAfter[0] as num).toInt(), rawAfter[1] as String, (rawAfter[2] as num).toInt());
    final atoms = edit['atoms'] as List;
    for (var index = 0; index < atoms.length; index++) {
      final id = (batchLamport, replicaId, index);
      final key = elementKey(id);
      if (!byId.containsKey(key)) {
        final el = TextElement(id: id, origin: origin, atom: (atoms[index] as Map).cast<String, dynamic>());
        st.elements.add(el);
        byId[key] = el;
      }
      origin = id;
    }
  }
  return TextCrdtState(
    lamport: lamport,
    baseAst: st.baseAst,
    baseAnchors: st.baseAnchors,
    elements: orderTextElements(st.elements),
  );
}

TextCrdtState spliceTextUpdate(
  TextCrdtState? existing,
  ContentAst currentAst,
  ContentAst nextAst,
  String replicaId,
  int hlcPhysical,
  int hlcLogical,
) {
  final st = existing ?? seedTextState(currentAst);
  final baseAtoms = contentAstToAtoms(st.baseAst);
  final nextAtoms = contentAstToAtoms(nextAst);

  var prefix = 0;
  while (prefix < baseAtoms.length && prefix < nextAtoms.length && sameTextAtom(baseAtoms[prefix], nextAtoms[prefix])) {
    prefix++;
  }
  var suffix = 0;
  while (suffix < baseAtoms.length - prefix &&
      suffix < nextAtoms.length - prefix &&
      sameTextAtom(baseAtoms[baseAtoms.length - 1 - suffix], nextAtoms[nextAtoms.length - 1 - suffix])) {
    suffix++;
  }

  final byId = {for (final el in st.elements) elementKey(el.id): el};
  for (var i = prefix; i < baseAtoms.length - suffix; i++) {
    final el = byId[elementKey(st.baseAnchors[i])];
    if (el != null) el.deleted = true;
  }

  final lamport = spliceLamportBase + hlcPhysical * 1000 + hlcLogical;
  final insertedIds = <TextElementId>[];
  TextElementId? origin = prefix > 0 ? st.baseAnchors[prefix - 1] : null;
  final added = nextAtoms.sublist(prefix, nextAtoms.length - suffix);
  for (var offset = 0; offset < added.length; offset++) {
    final id = (lamport, replicaId, offset);
    if (!byId.containsKey(elementKey(id))) {
      final el = TextElement(id: id, origin: origin, atom: added[offset]);
      st.elements.add(el);
      byId[elementKey(id)] = el;
    }
    insertedIds.add(id);
    origin = id;
  }

  final anchors = <TextElementId>[
    ...st.baseAnchors.sublist(0, prefix),
    ...insertedIds,
    if (suffix > 0) ...st.baseAnchors.sublist(baseAtoms.length - suffix),
  ];
  return TextCrdtState(
    lamport: st.lamport,
    baseAst: nextAst,
    baseAnchors: anchors,
    elements: orderTextElements(st.elements),
  );
}
