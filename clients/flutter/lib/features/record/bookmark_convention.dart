import 'dart:convert';

/// The recording-bookmark convention: an embedded block of the ASSET NODE
/// whose text is exactly `⚑ m:ss` plus an optional label (`⚑ 12:34 Key
/// point`). Plain editable content — the player parses it back, the outline
/// edits it like anything else. Shared by the save coordinator (authoring)
/// and the player (reading).
class AudioBookmark {
  const AudioBookmark({required this.seconds, this.label});

  final int seconds;
  final String? label;
}

String formatBookmarkTime(int totalSec) {
  final m = totalSec ~/ 60;
  final s = (totalSec % 60).toString().padLeft(2, '0');
  return '$m:$s';
}

String bookmarkText(AudioBookmark bookmark) =>
    '⚑ ${formatBookmarkTime(bookmark.seconds)}'
    '${bookmark.label != null && bookmark.label!.isNotEmpty ? ' ${bookmark.label}' : ''}';

/// Parse the convention back: "⚑ 12:34 Key point" → a bookmark; anything
/// else → null.
AudioBookmark? parseBookmarkText(String text) {
  final match = RegExp(r'^⚑ (\d{1,2}):(\d{2})(?:\s+(.*))?$').firstMatch(text);
  if (match == null) return null;
  final seconds = int.parse(match.group(1)!) * 60 + int.parse(match.group(2)!);
  final label = match.group(3)?.trim();
  return AudioBookmark(
    seconds: seconds,
    label: label == null || label.isEmpty ? null : label,
  );
}

/// Parse a node's content to its plain text. Title-is-content: a block's
/// stream rides its `name` — a JSON token array when authored with rich
/// content, a plain string for a bare title. Both flatten to text here.
String nodeContentText(String name) {
  final trimmed = name.trim();
  if (!trimmed.startsWith('[')) return trimmed;
  try {
    final tokens = jsonDecode(trimmed) as List<dynamic>;
    final buffer = StringBuffer();
    for (final token in tokens) {
      if (token is Map<String, dynamic> && token['type'] == 'text') {
        buffer.write(token['text'] ?? '');
      }
    }
    return buffer.toString();
  } catch (_) {
    return trimmed;
  }
}
