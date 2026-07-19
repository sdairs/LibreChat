use tauri::menu::{AboutMetadata, Menu, MenuBuilder, MenuEvent, MenuItemBuilder, SubmenuBuilder};
use tauri::{AppHandle, Manager, Wry};

use crate::MAIN_WINDOW_LABEL;

const SWITCH_SERVER_ID: &str = "switch-server";

/// Menu item ids that map 1:1 onto SPA `ShortcutActionId`s. The id string is the
/// action id dispatched over the `desktop:action` bridge; the accelerator on each
/// item intentionally wins over the SPA's in-page shortcut for that action.
const NEW_CHAT: &str = "newChat";
const OPEN_SETTINGS: &str = "openSettings";
const TOGGLE_SIDEBAR: &str = "toggleSidebar";
const FOCUS_SEARCH: &str = "focusSearch";
const OPEN_MODEL_SELECTOR: &str = "openModelSelector";

const ACTION_IDS: &[&str] = &[
    NEW_CHAT,
    OPEN_SETTINGS,
    TOGGLE_SIDEBAR,
    FOCUS_SEARCH,
    OPEN_MODEL_SELECTOR,
];

/// Builds the macOS-native menu bar: standard app/edit/window roles (the Edit
/// roles are what make clipboard shortcuts work in the webview at all) plus
/// app-specific items that dispatch into the SPA's shortcut registry.
pub fn build(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let version = app.package_info().version.to_string();
    let about = AboutMetadata {
        name: Some("LibreChat".to_string()),
        version: Some(version),
        ..Default::default()
    };

    let settings = MenuItemBuilder::with_id(OPEN_SETTINGS, "Settings…")
        .accelerator("CmdOrCtrl+,")
        .build(app)?;
    let app_menu = SubmenuBuilder::new(app, "LibreChat")
        .about(Some(about))
        .separator()
        .item(&settings)
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;

    let new_chat = MenuItemBuilder::with_id(NEW_CHAT, "New Chat")
        .accelerator("CmdOrCtrl+N")
        .build(app)?;
    let switch_server = MenuItemBuilder::with_id(SWITCH_SERVER_ID, "Switch Server…").build(app)?;
    let file_menu = SubmenuBuilder::new(app, "File")
        .item(&new_chat)
        .separator()
        .item(&switch_server)
        .separator()
        .close_window()
        .build()?;

    let edit_menu = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;

    let toggle_sidebar = MenuItemBuilder::with_id(TOGGLE_SIDEBAR, "Toggle Sidebar")
        .accelerator("CmdOrCtrl+Shift+S")
        .build(app)?;
    let focus_search = MenuItemBuilder::with_id(FOCUS_SEARCH, "Find in Chats…")
        .accelerator("CmdOrCtrl+/")
        .build(app)?;
    let model_selector = MenuItemBuilder::with_id(OPEN_MODEL_SELECTOR, "Select Model")
        .accelerator("CmdOrCtrl+Shift+M")
        .build(app)?;
    let view_menu = SubmenuBuilder::new(app, "View")
        .item(&toggle_sidebar)
        .item(&focus_search)
        .separator()
        .item(&model_selector)
        .build()?;

    let window_menu = SubmenuBuilder::new(app, "Window")
        .minimize()
        .maximize()
        .build()?;

    MenuBuilder::new(app)
        .items(&[&app_menu, &file_menu, &edit_menu, &view_menu, &window_menu])
        .build()
}

/// Routes a native menu event: the Switch Server item opens the picker, every
/// other app-specific item dispatches its `ShortcutActionId` into the main
/// webview. Predefined role items are handled by the OS and never arrive here.
pub fn on_menu_event(app: &AppHandle, event: MenuEvent) {
    let id = event.id().as_ref();
    if id == SWITCH_SERVER_ID {
        let _ = crate::open_picker(app);
        return;
    }
    dispatch_action(app, id);
}

fn dispatch_action(app: &AppHandle, action_id: &str) {
    if !ACTION_IDS.contains(&action_id) {
        return;
    }
    let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        return;
    };
    let Ok(id) = serde_json::to_string(action_id) else {
        return;
    };
    let script = format!(
        "window.dispatchEvent(new CustomEvent('desktop:action', {{ detail: {{ id: {id} }} }}))"
    );
    let _ = window.eval(&script);
}
