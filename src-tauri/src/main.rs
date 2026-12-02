// Prevents an extra console window on Windows in release builds (debug
// builds keep the console for `tauri dev` output).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    notees_lib::run();
}
