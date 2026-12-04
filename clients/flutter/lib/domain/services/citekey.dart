/// The citekey contracts — the pattern language AND the generation/collision
/// algorithm, a 1:1 port of the monorepo's `packages/domain/src/citekey.ts`
/// (SCHEMA.md "Sources — shared parity contracts"; the golden vectors at
/// `packages/domain/fixtures/sources/citekey-pattern.json` +
/// `citekey-generate.json` pin `test/citekey_vectors_test.dart` and the
/// TypeScript reference suite to the same bytes).
///
/// Grammar: tokens in square brackets + literal text between them.
///
///  - `[auth]` — the family of the FIRST `authors` element (the text before
///    its first comma, trimmed; an author without a comma contributes the
///    whole string).
///  - `[auth:lower]` — the family, lowercased + ASCII-folded (NFD,
///    diacritics stripped) so "Müller" folds to "muller".
///  - `[year]` — the entry's year; an unknown year renders EMPTY (the token
///    is not an error — the caller may legitimately lack one).
///  - `[title]` — every title word, joined without separators; punctuation
///    inside a word is dropped (a citekey is a citation key, not prose).
///  - `[title:lower]` — the same, lowercased + ASCII-folded.
///  - `[title:lower:N]` / `[title:N]` — the FIRST N words only.
///
/// Anything outside `[...]` passes through as a literal. An unrecognized
/// token name, an unknown modifier, a malformed `:N` (not a positive
/// integer), or an unbalanced bracket FAILS THE COMPILE — the pattern
/// compiles or it doesn't (nothing half-valid ships).
///
/// Generation renders the pattern from the entry (an absent or uncompilable
/// pattern falls back to the workspace default; a valid pattern rendering
/// EMPTY stays empty — no data for the tokens is not an error), then
/// disambiguates against the existing citekeys CASE-INSENSITIVELY with the
/// deterministic a/b/…/z/aa… suffix.
library;

/// The workspace default until the user writes their own (the settings seed).
const String defaultCitekeyPattern = '[auth:lower][year][title:lower:3]';

/// The bibliographic entry the pattern renders from. [authors] carries
/// "Family, Given"-shaped strings (expected, not enforced); [year] is the
/// publication year (an `int`, a verbatim `String`, or null = unknown,
/// renders empty).
class CitekeyEntry {
  const CitekeyEntry({
    required this.authors,
    required this.year,
    required this.title,
  });

  final List<String> authors;
  final Object? year;
  final String title;
}

/// The live-preview sample: first author "Lovelace, Ada", year 1843, title
/// "Notes on the Analytical Engine" — the default pattern renders
/// `lovelace1843notesonthe`.
const CitekeyEntry citekeySampleEntry = CitekeyEntry(
  authors: ['Lovelace, Ada'],
  year: 1843,
  title: 'Notes on the Analytical Engine',
);

/// The compile result: [ok] with a [render] callable, or a failure whose
/// [error] names the offending token.
class CompiledCitekeyPattern {
  const CompiledCitekeyPattern._({required this.ok, this.render, this.error});

  factory CompiledCitekeyPattern.compiled(
    String Function(CitekeyEntry) render,
  ) => CompiledCitekeyPattern._(ok: true, render: render);

  factory CompiledCitekeyPattern.failed(String error) =>
      CompiledCitekeyPattern._(ok: false, error: error);

  final bool ok;
  final String Function(CitekeyEntry)? render;
  final String? error;
}

/// The canonical-decomposition fold table for the Latin script ranges
/// (Latin-1 Supplement, Latin Extended-A/B, Latin Extended Additional):
/// precomposed char → its NFD base with the U+0300–U+036F combining marks
/// stripped, packed as adjacent pairs. Dart has no built-in NFD and the app
/// carries no normalization dependency; the table covers every realistic
/// author-name range, and a letter WITHOUT an NFD decomposition (Ł, ø, …)
/// passes through untouched — exactly the reference behavior. A precomposed
/// letter outside the table's ranges would keep its diacritic where the TS
/// reference folds it (a documented port boundary; every golden vector is
/// inside the covered ranges).
const String _foldPairs =
    'ÀAÁAÂAÃAÄAÅAÇCÈEÉEÊEËEÌIÍIÎIÏIÑNÒOÓOÔOÕOÖOÙUÚUÛUÜUÝYàaáaâaãaäaåaçcèeéeêeëeìiíiîiïiñnòoóoôoõoöoùu'
    'úuûuüuýyÿyĀAāaĂAăaĄAąaĆCćcĈCĉcĊCċcČCčcĎDďdĒEēeĔEĕeĖEėeĘEęeĚEěeĜGĝgĞGğgĠGġgĢGģgĤHĥhĨIĩiĪIīiĬIĭiĮI'
    'įiİIĴJĵjĶKķkĹLĺlĻLļlĽLľlŃNńnŅNņnŇNňnŌOōoŎOŏoŐOőoŔRŕrŖRŗrŘRřrŚSśsŜSŝsŞSşsŠSšsŢTţtŤTťtŨUũuŪUūuŬUŭu'
    'ŮUůuŰUűuŲUųuŴWŵwŶYŷyŸYŹZźzŻZżzŽZžzƠOơoƯUưuǍAǎaǏIǐiǑOǒoǓUǔuǕUǖuǗUǘuǙUǚuǛUǜuǞAǟaǠAǡaǢÆǣæǦGǧgǨKǩkǪO'
    'ǫoǬOǭoǮƷǯʒǰjǴGǵgǸNǹnǺAǻaǼÆǽæǾØǿøȀAȁaȂAȃaȄEȅeȆEȇeȈIȉiȊIȋiȌOȍoȎOȏoȐRȑrȒRȓrȔUȕuȖUȗuȘSșsȚTțtȞHȟhȦAȧa'
    'ȨEȩeȪOȫoȬOȭoȮOȯoȰOȱoȲYȳyḀAḁaḂBḃbḄBḅbḆBḇbḈCḉcḊDḋdḌDḍdḎDḏdḐDḑdḒDḓdḔEḕeḖEḗeḘEḙeḚEḛeḜEḝeḞFḟfḠGḡgḢHḣh'
    'ḤHḥhḦHḧhḨHḩhḪHḫhḬIḭiḮIḯiḰKḱkḲKḳkḴKḵkḶLḷlḸLḹlḺLḻlḼLḽlḾMḿmṀMṁmṂMṃmṄNṅnṆNṇnṈNṉnṊNṋnṌOṍoṎOṏoṐOṑoṒOṓo'
    'ṔPṕpṖPṗpṘRṙrṚRṛrṜRṝrṞRṟrṠSṡsṢSṣsṤSṥsṦSṧsṨSṩsṪTṫtṬTṭtṮTṯtṰTṱtṲUṳuṴUṵuṶUṷuṸUṹuṺUṻuṼVṽvṾVṿvẀWẁwẂWẃw'
    'ẄWẅwẆWẇwẈWẉwẊXẋxẌXẍxẎYẏyẐZẑzẒZẓzẔZẕzẖhẗtẘwẙyẛſẠAạaẢAảaẤAấaẦAầaẨAẩaẪAẫaẬAậaẮAắaẰAằaẲAẳaẴAẵaẶAặaẸE'
    'ẹeẺEẻeẼEẽeẾEếeỀEềeỂEểeỄEễeỆEệeỈIỉiỊIịiỌOọoỎOỏoỐOốoỒOồoỔOổoỖOỗoỘOộoỚOớoỜOờoỞOởoỠOỡoỢOợoỤUụuỦUủuỨU'
    'ứuỪUừuỬUửuỮUữuỰUựuỲYỳyỴYỵyỶYỷyỸYỹy';

final Map<int, int> _foldMap = () {
  final map = <int, int>{};
  for (var i = 0; i + 1 < _foldPairs.length; i += 2) {
    map[_foldPairs.codeUnitAt(i)] = _foldPairs.codeUnitAt(i + 1);
  }
  return map;
}();

/// Lowercase + ASCII-fold (NFD + diacritic strip) — the :lower modifier.
String _foldLower(String value) {
  final buffer = StringBuffer();
  for (var i = 0; i < value.length; i++) {
    final code = value.codeUnitAt(i);
    // A combining diacritical mark surviving without a precomposed base
    // strips exactly like the reference's post-NFD strip.
    if (code >= 0x0300 && code <= 0x036F) continue;
    buffer.writeCharCode(_foldMap[code] ?? code);
  }
  return buffer.toString().toLowerCase();
}

/// The family of an author string: the text before the first comma.
String _familyOf(String author) {
  final comma = author.indexOf(',');
  return (comma == -1 ? author : author.substring(0, comma)).trim();
}

final RegExp _nonWordChars = RegExp(r'[^\p{L}\p{N}]', unicode: true);
final RegExp _whitespaceRun = RegExp(r'\s+');
final RegExp _tokenPattern = RegExp(r'\[([^\]]*)\]', unicode: true);
final RegExp _modifierDigits = RegExp(r'^\d+$');

/// Title words: split on whitespace, drop punctuation from each word (a
/// citekey token is alphanumeric text).
List<String> _titleWords(String title) {
  final words = <String>[];
  for (final word in title.split(_whitespaceRun)) {
    final cleaned = word.replaceAll(_nonWordChars, '');
    if (cleaned.isNotEmpty) words.add(cleaned);
  }
  return words;
}

/// Compile one pattern — ok with `render`, or the error naming the
/// offending token.
CompiledCitekeyPattern compileCitekeyPattern(String pattern) {
  final parts = <String Function(CitekeyEntry)>[];
  var cursor = 0;
  while (cursor < pattern.length) {
    final ch = pattern[cursor];
    if (ch == '[') {
      final match = _tokenPattern.matchAsPrefix(pattern, cursor);
      if (match == null) {
        return CompiledCitekeyPattern.failed(
          'Unbalanced "[" at position ${cursor + 1}',
        );
      }
      final token = _compileToken(match.group(1)!);
      if (!token.ok) return token;
      parts.add(token.render!);
      cursor = match.end;
    } else if (ch == ']') {
      return CompiledCitekeyPattern.failed(
        'Unbalanced "]" at position ${cursor + 1}',
      );
    } else {
      parts.add((_) => ch);
      cursor += 1;
    }
  }
  return CompiledCitekeyPattern.compiled(
    (entry) => parts.map((part) => part(entry)).join(),
  );
}

/// Compile the inside of one `[...]` token.
CompiledCitekeyPattern _compileToken(String spec) {
  final pieces = spec.split(':');
  final name = pieces[0];
  final modifier = pieces.length > 1 ? pieces[1] : null;
  final limit = pieces.length > 2 ? pieces[2] : null;
  if (pieces.length > 3 || name.isEmpty) {
    return CompiledCitekeyPattern.failed('Invalid token "[$spec]"');
  }
  if (name != 'auth' && name != 'year' && name != 'title') {
    return CompiledCitekeyPattern.failed(
      'Unknown token "[$spec]" — use [auth], [year] or [title]',
    );
  }

  var lower = false;
  int? wordLimit;
  if (modifier != null) {
    if (modifier == 'lower') {
      lower = true;
    } else if (_modifierDigits.hasMatch(modifier)) {
      wordLimit = int.parse(modifier);
    } else {
      return CompiledCitekeyPattern.failed(
        'Unknown modifier in "[$spec]" — use :lower or :N',
      );
    }
  }
  if (limit != null) {
    if (modifier != 'lower' || !_modifierDigits.hasMatch(limit)) {
      return CompiledCitekeyPattern.failed(
        'Invalid modifier in "[$spec]" — :N follows :lower',
      );
    }
    wordLimit = int.parse(limit);
  }
  if (name != 'title' && wordLimit != null) {
    return CompiledCitekeyPattern.failed(
      'Token "[$spec]" does not take a word count',
    );
  }
  if (wordLimit != null && wordLimit <= 0) {
    return CompiledCitekeyPattern.failed(
      'Token "[$spec]" needs a word count of at least 1',
    );
  }

  if (name == 'year') {
    if (modifier != null) {
      return CompiledCitekeyPattern.failed(
        'Token "[$spec]" does not take a modifier',
      );
    }
    return CompiledCitekeyPattern.compiled(
      (entry) => entry.year == null ? '' : entry.year.toString(),
    );
  }
  if (name == 'auth') {
    if (modifier != null && modifier != 'lower') {
      return CompiledCitekeyPattern.failed(
        'Unknown modifier in "[$spec]" — auth takes :lower only',
      );
    }
    return CompiledCitekeyPattern.compiled((entry) {
      final family = entry.authors.isEmpty
          ? ''
          : _familyOf(entry.authors.first);
      return lower ? _foldLower(family) : family.replaceAll(_whitespaceRun, '');
    });
  }
  // title
  return CompiledCitekeyPattern.compiled((entry) {
    var words = _titleWords(entry.title);
    if (wordLimit != null) {
      words = words.sublist(
        0,
        wordLimit < words.length ? wordLimit : words.length,
      );
    }
    final joined = words.join();
    return lower ? _foldLower(joined) : joined;
  });
}

/// Render [entry] through [pattern] — null when the pattern does not
/// compile.
String? renderCitekeyPattern(String pattern, CitekeyEntry entry) {
  final compiled = compileCitekeyPattern(pattern);
  final render = compiled.render;
  return compiled.ok && render != null ? render(entry) : null;
}

/// The deterministic collision suffix: 0 → "a", 25 → "z", 26 → "aa", …
String citekeyCollisionSuffix(int index) {
  var n = index;
  var suffix = '';
  do {
    suffix = String.fromCharCode(97 + (n % 26)) + suffix;
    n = n ~/ 26 - 1;
  } while (n >= 0);
  return suffix;
}

/// Auto-citekey generation: render the settings pattern from the entry
/// (first author's family + year + title), then disambiguate against the
/// live citekeys CASE-INSENSITIVELY — the first free a/b/c… suffix appends
/// deterministically ("key", "keya", "keyb", …). An absent or UNCOMPILABLE
/// pattern falls back to the workspace default; a valid pattern that renders
/// EMPTY stays empty (the caller skips the write — no data for the tokens is
/// not an error). A still-uncompilable default renders the empty string,
/// never throws — the settings UI refuses invalid patterns at write time.
String generateCitekey(
  String? pattern,
  CitekeyEntry entry,
  List<String> existing,
) {
  final taken = <String>{};
  for (final key in existing) {
    final trimmed = key.trim();
    if (trimmed.isNotEmpty) taken.add(trimmed.toLowerCase());
  }
  // renderCitekeyPattern returns null ONLY when the pattern does not compile
  // — an empty render is a legitimate answer and must not trigger the
  // default-pattern fallback.
  final stored = pattern != null ? renderCitekeyPattern(pattern, entry) : null;
  final base =
      stored ?? renderCitekeyPattern(defaultCitekeyPattern, entry) ?? '';
  if (base.isEmpty || !taken.contains(base.toLowerCase())) return base;
  var index = 0;
  while (true) {
    final candidate = '$base${citekeyCollisionSuffix(index)}';
    if (!taken.contains(candidate.toLowerCase())) return candidate;
    index += 1;
  }
}
