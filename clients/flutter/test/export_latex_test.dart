import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/constants/system.dart';
import 'package:notees/domain/services/export_document.dart';
import 'package:notees/domain/services/export_latex.dart';
import 'package:notees/domain/services/source_service.dart';

ExportNode _node(
  String id,
  List<Map<String, dynamic>> content, {
  List<String> classIds = const [],
  List<ExportPropertyValue> properties = const [],
}) => ExportNode(
  id: id,
  isClass: 0,
  isEmbedded: 1,
  parentId: 'parent',
  name: null,
  contentAst: content,
  classIds: classIds,
  properties: properties,
);

void main() {
  test('escapes every LaTeX special without re-escaping emitted macros', () {
    expect(
      escapeLatex(r'\ % & _ # $ { } ~ ^'),
      r'\textbackslash{} \% \& \_ \# \$ \{ \} \textasciitilde{} \textasciicircum{}',
    );
    expect(escapeLatex(r'a\_b'), r'a\textbackslash{}\_b');
  });

  test('renders fixed mark nesting, safe links, and verbatim math', () {
    final document = buildExportDocument(
      _node('inline', [
        {
          'type': 'text',
          'text': 'all_x',
          'marks': ['bold', 'italic', 'strike', 'highlight', 'code'],
        },
        {'type': 'text', 'text': '[site](https://example.com/a_b)'},
        {'type': 'hard_break'},
        {'type': 'math', 'expression': r'x_1 \oplus %raw&'},
      ]),
      const ExportContext(nameOf: _noName),
      const ExportOptions(),
    );
    final tex = renderExportDocumentToLatex(
      document,
      const ExportOptions(layout: 'academic'),
    );
    expect(tex, startsWith(r'\documentclass[11pt,twocolumn]{article}'));
    expect(
      tex,
      contains(
        r'\textbf{\emph{\sout{\colorbox{noteeshighlight}{\texttt{all\_x}}}}}'
        r'\href{https://example.com/a\_b}{site}\\'
        '\n'
        r'$x_1 \oplus %raw&$',
      ),
    );
    expect(tex, endsWith('\\end{document}\n'));
  });

  test(
    'collects one linked-author bibliography entry across embed and outline',
    () {
      const sourceId = '10000000-0000-4000-8000-000000000010';
      const yearId = '10000000-0000-4000-8000-000000000011';
      const agentId = '10000000-0000-4000-8000-000000000012';
      final source = _node(
        sourceId,
        [
          {'type': 'text', 'text': 'The Structure of Scientific Revolutions'},
        ],
        classIds: [sourceTypeClassUuids['book']!],
        properties: const [
          ExportPropertyValue(
            schemaId: SystemPropertyUuids.citekey,
            schemaName: 'citekey',
            value: 'kuhn1962',
          ),
          ExportPropertyValue(
            schemaId: SystemPropertyUuids.publicationDate,
            schemaName: 'publicationDate',
            value: {'nodeId': yearId},
          ),
          ExportPropertyValue(
            schemaId: SystemPropertyUuids.linkedAuthors,
            schemaName: 'linkedAuthors',
            value: [
              {'nodeId': agentId},
            ],
          ),
        ],
      );
      final document = buildExportDocument(
        _node('root', [
          {'type': 'text', 'text': 'Reading'},
          {'type': 'embed_ref', 'nodeId': sourceId},
        ]),
        ExportContext(
          nameOf: (id) => switch (id) {
            yearId => '1962',
            agentId => 'Doe, Jane',
            _ => null,
          },
          nodeOf: (id) => id == sourceId ? source : null,
          childrenOf: (id) => id == 'root' ? [source] : const [],
        ),
        const ExportOptions(includeEmbedded: true),
      );
      final tex = renderExportDocumentToLatex(document, const ExportOptions());
      expect(
        tex,
        contains(
          r'\bibitem{kuhn1962} Doe, Jane (1962). '
          r'\emph{The Structure of Scientific Revolutions}.',
        ),
      );
      expect(RegExp(r'\\bibitem\{').allMatches(tex), hasLength(1));
    },
  );
}

String? _noName(String id) => null;
