"""Regression pins for unified command-palette ranking."""

from __future__ import annotations

from notees_gtk.ui.command_palette_model import PaletteCommand, PaletteNode, rank_palette_results


def test_commands_rank_above_nodes_and_specific_matches_win() -> None:
    commands = [
        PaletteCommand("today", "Today", "daily journal"),
        PaletteCommand("table", "Table view", "grid"),
    ]
    nodes = [PaletteNode("node-today", "Today"), PaletteNode("node-other", "Other")]
    assert [result.id for result in rank_palette_results(commands, nodes, "today")] == ["today", "node-today"]
    assert rank_palette_results(commands, nodes, "grid")[0].id == "table"


def test_empty_query_is_bounded_and_stable() -> None:
    commands = [PaletteCommand(str(index), f"Command {index}") for index in range(50)]
    nodes = [PaletteNode("node", "Node")]
    results = rank_palette_results(commands, nodes, "", limit=40)
    assert len(results) == 40 and results[0].kind == "command"
    assert all(result.kind == "command" for result in results)
    assert rank_palette_results(commands, nodes, "no match") == ()
