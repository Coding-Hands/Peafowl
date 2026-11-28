// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Git runs this same executable as GIT_ASKPASS for app-stored tokens.
    if let Some(code) = chapi_client_lib::askpass_main() {
        std::process::exit(code);
    }
    chapi_client_lib::run()
}
