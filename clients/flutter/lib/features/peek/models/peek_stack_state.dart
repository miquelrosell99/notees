class PeekStackState {
  PeekStackState({
    required List<String> nodeIds,
    required Set<String> collapsedIds,
    required this.isOpen,
    this.maxEntries = 20,
  }) : nodeIds = List.unmodifiable(nodeIds),
       collapsedIds = Set.unmodifiable(
         collapsedIds.where(nodeIds.contains).toSet(),
       );

  final List<String> nodeIds;
  final Set<String> collapsedIds;
  final bool isOpen;
  final int maxEntries;

  bool isCollapsed(String uuid) => collapsedIds.contains(uuid);

  PeekStackState peek(String uuid) {
    if (uuid.isEmpty) return this;
    final next = [uuid, ...nodeIds.where((id) => id != uuid)];
    final capped = next.length > maxEntries
        ? next.sublist(0, maxEntries)
        : next;
    return PeekStackState(
      nodeIds: capped,
      collapsedIds: collapsedIds,
      isOpen: true,
      maxEntries: maxEntries,
    );
  }

  PeekStackState close(String uuid) {
    final next = nodeIds.where((id) => id != uuid).toList(growable: false);
    return PeekStackState(
      nodeIds: next,
      collapsedIds: collapsedIds,
      isOpen: next.isEmpty ? false : isOpen,
      maxEntries: maxEntries,
    );
  }

  PeekStackState closeOthers(String uuid) {
    if (!nodeIds.contains(uuid)) return this;
    return PeekStackState(
      nodeIds: [uuid],
      collapsedIds: collapsedIds,
      isOpen: true,
      maxEntries: maxEntries,
    );
  }

  PeekStackState closeAll() {
    return PeekStackState(
      nodeIds: const [],
      collapsedIds: const {},
      isOpen: false,
      maxEntries: maxEntries,
    );
  }

  PeekStackState toggleCollapsed(String uuid) {
    if (!nodeIds.contains(uuid)) return this;
    final next = collapsedIds.toSet();
    if (!next.add(uuid)) next.remove(uuid);
    return PeekStackState(
      nodeIds: nodeIds,
      collapsedIds: next,
      isOpen: isOpen,
      maxEntries: maxEntries,
    );
  }

  PeekStackState collapseOthers(String uuid) {
    if (!nodeIds.contains(uuid)) return this;
    return PeekStackState(
      nodeIds: nodeIds,
      collapsedIds: nodeIds.where((id) => id != uuid).toSet(),
      isOpen: isOpen,
      maxEntries: maxEntries,
    );
  }

  PeekStackState collapseAll() {
    return PeekStackState(
      nodeIds: nodeIds,
      collapsedIds: nodeIds.toSet(),
      isOpen: isOpen,
      maxEntries: maxEntries,
    );
  }

  PeekStackState expandAll() {
    return PeekStackState(
      nodeIds: nodeIds,
      collapsedIds: const {},
      isOpen: isOpen,
      maxEntries: maxEntries,
    );
  }

  PeekStackState setPanelOpen(bool open) {
    return PeekStackState(
      nodeIds: nodeIds,
      collapsedIds: collapsedIds,
      isOpen: open,
      maxEntries: maxEntries,
    );
  }

  PeekStackState copyWith({
    List<String>? nodeIds,
    Set<String>? collapsedIds,
    bool? isOpen,
  }) {
    return PeekStackState(
      nodeIds: nodeIds ?? this.nodeIds,
      collapsedIds: collapsedIds ?? this.collapsedIds,
      isOpen: isOpen ?? this.isOpen,
      maxEntries: maxEntries,
    );
  }
}
