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

const List<String> builtinMarks = ['bold', 'italic', 'strike', 'highlight', 'code'];
typedef MarkVersion = (int, int, String);
typedef MarkRegisterMap = Map<String, Map<String, dynamic>>;

bool _sameMark(dynamic a, dynamic b) {
  if (a is String || b is String) return a == b;
  final left = (a as Map).cast<String, dynamic>();
  final right = (b as Map).cast<String, dynamic>();
  if (left['type'] != right['type']) return false;
  if (left['type'] == 'link') return left['href'] == right['href'];
  final lv = left['verb'] is String ? left['verb'] : 'schema:${(left['verb'] as Map)['propertySchemaId']}';
  final rv = right['verb'] is String ? right['verb'] : 'schema:${(right['verb'] as Map)['propertySchemaId']}';
  return lv == rv && jsonEncode(left['metadata']) == jsonEncode(right['metadata']);
}

String _markFamily(dynamic mark) => mark is String ? mark : mark['type'] as String;

int _markRank(dynamic mark) {
  if (mark is String) return builtinMarks.indexOf(mark);
  return builtinMarks.length + (mark['type'] == 'link' ? 0 : 1);
}

List<dynamic>? normalizeMarks(List<dynamic>? marks) {
  if (marks == null || marks.isEmpty) return null;
  final sorted = List<dynamic>.from(marks)..sort((a, b) => _markRank(a).compareTo(_markRank(b)));
  final out = <dynamic>[];
  for (final mark in sorted) {
    if (out.isEmpty || !_sameMark(out.last, mark)) out.add(mark);
  }
  return out.isEmpty ? null : out;
}

bool _sameMarks(List<dynamic>? a, List<dynamic>? b) {
  final left = normalizeMarks(a) ?? const [];
  final right = normalizeMarks(b) ?? const [];
  if (left.length != right.length) return false;
  for (var i = 0; i < left.length; i++) {
    if (!_sameMark(left[i], right[i])) return false;
  }
  return true;
}

bool _sameAtomContent(TextAtom a, TextAtom b) {
  if (a['kind'] != b['kind']) return false;
  if (a['kind'] == 'text') return a['char'] == b['char'];
  return jsonEncode(a['token']) == jsonEncode(b['token']);
}

bool sameTextAtom(TextAtom a, TextAtom b) {
  if (!_sameAtomContent(a, b)) return false;
  return a['kind'] != 'text' || _sameMarks(a['marks'] as List?, b['marks'] as List?);
}

List<dynamic> _upsertMark(List<dynamic> marks, dynamic mark) {
  final family = _markFamily(mark);
  return normalizeMarks([...marks.where((m) => _markFamily(m) != family), mark])!;
}

List<dynamic> _removeMark(List<dynamic> marks, String family) =>
    marks.where((m) => _markFamily(m) != family).toList();

List<dynamic>? effectiveTextMarks(List<dynamic>? baseMarks, MarkRegisterMap? regs) {
  var out = List<dynamic>.from(baseMarks ?? const []);
  for (final entry in (regs ?? const {}).entries) {
    final value = entry.value['value'];
    if (entry.key == 'link' || entry.key == 'verb') {
      out = value == null ? _removeMark(out, entry.key) : _upsertMark(out, {'type': entry.key, ...(value as Map).cast<String, dynamic>()});
    } else {
      out = value == false || value == null ? _removeMark(out, entry.key) : _upsertMark(out, entry.key);
    }
  }
  return normalizeMarks(out);
}

int compareMarkVersions(MarkVersion a, MarkVersion? b) {
  if (b == null) return 1;
  if (a.$1 != b.$1) return a.$1 < b.$1 ? -1 : 1;
  if (a.$2 != b.$2) return a.$2 < b.$2 ? -1 : 1;
  if (a.$3 != b.$3) return a.$3.compareTo(b.$3) < 0 ? -1 : 1;
  return 0;
}

MarkVersion markVersionOf(Map<String, dynamic> entry) {
  final v = entry['version'] as List;
  return ((v[0] as num).toInt(), (v[1] as num).toInt(), v[2] as String);
}

void applyMarkRegistersToElement(TextElement el, List<Map<String, dynamic>> ops, MarkVersion version) {
  if (el.atom['kind'] != 'text') return;
  final regs = <String, Map<String, dynamic>>{...(el.markRegs ?? const {})};
  for (final op in ops) {
    final key = op['key'] as String;
    if (compareMarkVersions(version, regs[key] == null ? null : markVersionOf(regs[key]!)) > 0) {
      regs[key] = {'value': op['value'], 'version': [version.$1, version.$2, version.$3]};
    }
  }
  el.markRegs = regs.isEmpty ? null : regs;
}

String serializeMarkRegisters(MarkRegisterMap regs) {
  final keys = regs.keys.toList()..sort();
  return jsonEncode({for (final k in keys) k: regs[k]});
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
  TextElement({required this.id, required this.origin, required this.atom, this.deleted = false, this.markRegs});

  final TextElementId id;
  final TextElementId? origin;
  final TextAtom atom;
  bool deleted;
  MarkRegisterMap? markRegs;

  Map<String, dynamic> toJson() => {
        'id': [id.$1, id.$2, id.$3],
        'origin': origin == null ? null : [origin!.$1, origin!.$2, origin!.$3],
        'atom': atom,
        'deleted': deleted,
        if (markRegs != null) 'markRegs': markRegs,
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
      markRegs: (json['markRegs'] as Map?)?.map((k, v) => MapEntry(k as String, (v as Map).cast<String, dynamic>())),
    );
  }
}

class TextCrdtState {
  TextCrdtState({
    required this.lamport,
    required this.baseAst,
    required this.baseAnchors,
    required this.elements,
    this.pendingMarks = const {},
  });

  final int lamport;
  final ContentAst baseAst;
  final List<TextElementId> baseAnchors;
  final List<TextElement> elements;
  final Map<String, MarkRegisterMap> pendingMarks;

  String toJson() => jsonEncode({
        'v': textCrdtStateVersion,
        'lamport': lamport,
        'baseAst': baseAst,
        'baseAnchors': [for (final a in baseAnchors) [a.$1, a.$2, a.$3]],
        'elements': [for (final el in elements) el.toJson()],
        if (pendingMarks.isNotEmpty) 'pendingMarks': pendingMarks,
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
      pendingMarks: ((data['pendingMarks'] as Map?) ?? const {}).map(
        (k, v) => MapEntry(k as String, (v as Map).map((mk, mv) => MapEntry(mk as String, (mv as Map).cast<String, dynamic>()))),
      ),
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
    final marks = effectiveTextMarks(el.atom['marks'] as List?, el.markRegs);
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
  String replicaId, {
  ({int physical, int logical}) hlc = (physical: 0, logical: 0),
}) {
  final st = existing ?? seedTextState(currentAst);
  final byId = {for (final el in st.elements) elementKey(el.id): el};
  final pending = <String, MarkRegisterMap>{
    for (final e in st.pendingMarks.entries) e.key: {...e.value},
  };
  final version = (hlc.physical, hlc.logical, replicaId);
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
    if (edit['type'] == 'mark') {
      for (final rawTarget in edit['targets'] as List) {
        final t = (rawTarget as List).cast<dynamic>();
        final key = elementKey(((t[0] as num).toInt(), t[1] as String, (t[2] as num).toInt()));
        final ops = (edit['ops'] as List).map((e) => (e as Map).cast<String, dynamic>()).toList();
        final el = byId[key];
        if (el != null) {
          applyMarkRegistersToElement(el, ops, version);
        } else {
          final regs = <String, Map<String, dynamic>>{...(pending[key] ?? const {})};
          for (final op in ops) {
            final mk = op['key'] as String;
            if (compareMarkVersions(version, regs[mk] == null ? null : markVersionOf(regs[mk]!)) > 0) {
              regs[mk] = {'value': op['value'], 'version': [version.$1, version.$2, version.$3]};
            }
          }
          pending[key] = regs;
        }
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
        final el = TextElement(
          id: id,
          origin: origin,
          atom: (atoms[index] as Map).cast<String, dynamic>(),
          markRegs: pending.remove(key),
        );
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
    pendingMarks: pending,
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
    pendingMarks: st.pendingMarks,
  );
}
