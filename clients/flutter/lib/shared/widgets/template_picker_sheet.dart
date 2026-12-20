import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../core/utils/node_icon.dart';
import '../../data/models/node.dart';

class TemplatePickerSheet extends StatefulWidget {
  const TemplatePickerSheet({
    super.key,
    required this.onSearch,
    this.title = 'Bind template',
  });

  final Future<List<Node>> Function(String query) onSearch;
  final String title;

  static Future<Node?> show(
    BuildContext context, {
    required Future<List<Node>> Function(String query) onSearch,
    String title = 'Bind template',
  }) => showModalBottomSheet<Node>(
    context: context,
    isScrollControlled: true,
    showDragHandle: true,
    builder: (_) => FractionallySizedBox(
      heightFactor: 0.7,
      child: TemplatePickerSheet(onSearch: onSearch, title: title),
    ),
  );

  @override
  State<TemplatePickerSheet> createState() => _TemplatePickerSheetState();
}

class _TemplatePickerSheetState extends State<TemplatePickerSheet> {
  final _controller = TextEditingController();
  List<Node> _results = const [];
  bool _loading = true;
  int _request = 0;

  @override
  void initState() {
    super.initState();
    _search();
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  Future<void> _search() async {
    final request = ++_request;
    setState(() => _loading = true);
    final results = await widget.onSearch(_controller.text);
    if (!mounted || request != _request) return;
    setState(() {
      _results = results;
      _loading = false;
    });
  }

  @override
  Widget build(BuildContext context) {
    return SafeArea(
      child: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  widget.title,
                  style: Theme.of(context).textTheme.titleLarge,
                ),
                const SizedBox(height: 12),
                TextField(
                  controller: _controller,
                  autofocus: true,
                  decoration: const InputDecoration(
                    hintText: 'Search templates',
                    prefixIcon: Icon(Icons.search),
                  ),
                  onChanged: (_) => _search(),
                ),
              ],
            ),
          ),
          Expanded(
            child: _loading
                ? const Center(child: CircularProgressIndicator())
                : _results.isEmpty
                ? const Center(child: Text('No templates found'))
                : ListView.builder(
                    itemCount: _results.length,
                    itemBuilder: (context, index) {
                      final template = _results[index];
                      return ListTile(
                        key: ValueKey('template-pick-${template.uuid}'),
                        leading: NodeIcon(
                          iconField: template.icon,
                          fallbackIcon: MdiIcons.clipboardTextOutline,
                        ),
                        title: Text(template.displayName),
                        onTap: () => Navigator.of(context).pop(template),
                      );
                    },
                  ),
          ),
        ],
      ),
    );
  }
}
