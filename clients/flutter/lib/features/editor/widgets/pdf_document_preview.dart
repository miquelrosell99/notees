import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:printing/printing.dart';

class PdfDocumentPreview extends StatefulWidget {
  const PdfDocumentPreview({super.key, required this.bytes});

  final Uint8List? bytes;

  @override
  State<PdfDocumentPreview> createState() => _PdfDocumentPreviewState();
}

class _PdfDocumentPreviewState extends State<PdfDocumentPreview> {
  final _pages = <Uint8List>[];
  var _generation = 0;
  var _loading = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    _rasterize();
  }

  @override
  void didUpdateWidget(covariant PdfDocumentPreview oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.bytes != widget.bytes) _rasterize();
  }

  Future<void> _rasterize() async {
    final bytes = widget.bytes;
    final generation = ++_generation;
    if (bytes == null) {
      setState(() {
        _loading = true;
        _error = null;
      });
      return;
    }
    setState(() {
      _loading = true;
      _error = null;
    });
    final pages = <Uint8List>[];
    try {
      await for (final page in Printing.raster(bytes, dpi: 96)) {
        pages.add(await page.toPng());
      }
      if (!mounted || generation != _generation) return;
      setState(() {
        _pages
          ..clear()
          ..addAll(pages);
        _loading = false;
      });
    } catch (error) {
      if (!mounted || generation != _generation) return;
      setState(() {
        _loading = false;
        _error = '$error';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_loading && _pages.isEmpty) {
      return const Center(child: CircularProgressIndicator());
    }
    if (_error != null) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Text(
            _error!,
            style: TextStyle(color: Theme.of(context).colorScheme.error),
          ),
        ),
      );
    }
    if (_pages.isEmpty) {
      return const Center(child: Text('No PDF pages'));
    }
    return ColoredBox(
      color: Theme.of(context).colorScheme.surfaceContainerLowest,
      child: ListView.separated(
        padding: const EdgeInsets.all(12),
        itemCount: _pages.length,
        separatorBuilder: (_, _) => const SizedBox(height: 12),
        itemBuilder: (_, index) => Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 600),
            child: Image.memory(_pages[index], fit: BoxFit.contain),
          ),
        ),
      ),
    );
  }
}
