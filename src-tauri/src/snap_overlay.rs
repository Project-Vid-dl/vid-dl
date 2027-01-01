// WIN11 SNAP LAYOUT FLYOUT — traffic-lights maximize button
//
// Windows 11 pops the Snap Layouts flyout when the mouse hovers a caption
// maximize button. The official recipe for frameless desktop apps ("Support
// snap layouts for desktop apps on Windows 11") is answering WM_NCHITTEST
// with HTMAXBUTTON over that button.
//
// Our client area is covered by the WebView2 child HWND, whose hit-testing
// is cross-process: the host window procedure never sees the mouse, so a
// plain WM_NCHITTEST handler on the Tauri window cannot work. Same finding
// as tauri-plugin-custom-titlebar, which plants an in-process child window
// on top of the button to take hit-testing over. We do the same, scoped to
// the green dot only (dragging already works via data-tauri-drag-region,
// and min/close keep receiving their normal DOM clicks):
//
//   - one WS_CHILD window, class "VidDlSnapOverlay", no background brush
//     (never painting keeps the button art visible underneath);
//   - WM_NCHITTEST returns HTMAXBUTTON -> hover shows the snap flyout;
//   - non-client clicks are swallowed and turned into SC_MAXIMIZE /
//     SC_RESTORE sent to the main window, so clicking behaves exactly like
//     the real caption button;
//   - hover state is pushed to the frontend so #max-btn can still play its
//     hover art while the overlay owns the mouse.
//
// HOVER LIFECYCLE (why a leave event is not enough): the flyout is a
// foreign window the cursor reaches by crossing our own client area, so
// "the mouse left the button" fires long before the flyout is dismissed —
// a leave-driven hover would drop the highlight while the flyout is still
// open. Native caption buttons stay highlighted until the flyout closes;
// to match that, a 40 ms poll owns hover-off instead:
//
//   - cursor on the button ............... hover ON (NCHITTEST starts it);
//   - cursor on a foreign window within
//     a generous box around the button ... hover ON (that is the flyout);
//   - cursor on our own content .......... hover OFF, with ~1.4 s grace so
//     a travel-through toward the flyout doesn't flicker, then stop;
//   - cursor on a foreign window outside
//     the box (another app) ............. hover OFF immediately, stop;
//   - desktop is treated as our content (the flyout is gone if the desktop
//     is what's under the cursor).
//
// The frontend reports the button rect in CSS pixels (set_snap_hit_rect);
// the DPI scale is read in Rust, so a DPI change only needs a re-push of
// the same CSS rect. Rect (0,0,0,0) hides the overlay — that is what the
// frontend sends while "Default Windows" (native) controls are active.
//
// Raw user32/kernel32 FFI — zero new Cargo.toml dependencies, same
// approach as the dwm module in main.rs and the io_stats module.

use std::sync::atomic::{AtomicBool, AtomicI32, AtomicIsize, AtomicU32, Ordering};
use std::sync::OnceLock;
use tauri::Emitter;

const WM_SETCURSOR: u32 = 0x0020;
const WM_TIMER: u32 = 0x0113;
const WM_NCHITTEST: u32 = 0x0084;
const WM_SYSCOMMAND: u32 = 0x0112;
const WM_NCLBUTTONDOWN: u32 = 0x00A1;
const WM_NCLBUTTONUP: u32 = 0x00A2;
const WM_NCLBUTTONDBLCLK: u32 = 0x00A3;

const HTMAXBUTTON: usize = 9;
const SC_MAXIMIZE: usize = 0xF030;
const SC_RESTORE: usize = 0xF120;

const WS_CHILD: u32 = 0x4000_0000;
const SWP_NOACTIVATE: u32 = 0x0010;
const HWND_TOP: isize = 0;
const SW_HIDE: i32 = 0;
const SW_SHOWNA: i32 = 8;
const IDC_ARROW: usize = 32512; // MAKEINTRESOURCEW(32512)

const POLL_TIMER_ID: usize = 1;
const POLL_TICK_MS: u32 = 40;
/// Grace ticks for "cursor on our own content" — travel from the button
/// toward the flyout crosses our client area first; 35 x 40 ms ≈ 1.4 s.
const GRACE_TICKS: u32 = 35;
const VK_LBUTTON: i32 = 0x01;
/// Flyout box around the button (client px): the flyout anchors below-left
/// of the button and is a foreign window; anything outside this box while
/// outside our window is another app, not the flyout.
const BOX_L: i32 = 560;
const BOX_T: i32 = 100;
const BOX_R: i32 = 120;
const BOX_B: i32 = 560;

const STATE_CONTENT: u8 = 0; // our own window / desktop (grace, then off)
const STATE_ON_BUTTON: u8 = 1;
const STATE_FLYOUT: u8 = 2; // foreign window inside the box
const STATE_FAR: u8 = 3; // foreign window outside the box

#[repr(C)]
struct WndClassW {
    style: u32,
    lpfn_wnd_proc: isize,
    cb_cls_extra: i32,
    cb_wnd_extra: i32,
    h_instance: isize,
    h_icon: isize,
    h_cursor: isize,
    h_brush_background: isize,
    lpsz_menu_name: *const u16,
    lpsz_class_name: *const u16,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct Point {
    x: i32,
    y: i32,
}

#[link(name = "user32")]
extern "system" {
    fn RegisterClassW(lp_wnd_class: *const WndClassW) -> u16;
    fn CreateWindowExW(
        dw_ex_style: u32,
        lp_class_name: *const u16,
        lp_window_name: *const u16,
        dw_style: u32,
        x: i32,
        y: i32,
        n_width: i32,
        n_height: i32,
        h_wnd_parent: isize,
        h_menu: isize,
        h_instance: isize,
        lp_param: isize,
    ) -> isize;
    fn DefWindowProcW(h_wnd: isize, u_msg: u32, w_param: usize, l_param: isize) -> isize;
    fn SendMessageW(h_wnd: isize, u_msg: u32, w_param: usize, l_param: isize) -> isize;
    fn SetWindowPos(
        h_wnd: isize,
        h_wnd_insert_after: isize,
        x: i32,
        y: i32,
        cx: i32,
        cy: i32,
        u_flags: u32,
    ) -> i32;
    fn ShowWindow(h_wnd: isize, n_cmd_show: i32) -> i32;
    fn IsZoomed(h_wnd: isize) -> i32;
    fn IsChild(h_wnd_parent: isize, h_wnd: isize) -> i32;
    fn LoadCursorW(h_instance: isize, lp_cursor_name: *const u16) -> isize;
    fn SetCursor(h_cursor: isize) -> isize;
    fn GetCursorPos(lp_point: *mut Point) -> i32;
    fn ScreenToClient(h_wnd: isize, lp_point: *mut Point) -> i32;
    fn WindowFromPoint(point: Point) -> isize;
    fn GetDesktopWindow() -> isize;
    fn SetTimer(h_wnd: isize, n_id_event: usize, u_elapse: u32, lp_timer_func: isize) -> usize;
    fn KillTimer(h_wnd: isize, u_id_event: usize) -> i32;
    fn GetAsyncKeyState(n_v_key: i32) -> i16;
}

#[link(name = "kernel32")]
extern "system" {
    fn GetModuleHandleW(lp_module_name: *const u16) -> isize;
}

const fn wide<const N: usize>(s: &[u8; N]) -> [u16; N] {
    let mut out = [0u16; N];
    let mut i = 0;
    while i < N {
        out[i] = s[i] as u16;
        i += 1;
    }
    out
}

static CLASS_NAME: [u16; 17] = wide(b"VidDlSnapOverlay\0");

static OVERLAY: AtomicIsize = AtomicIsize::new(0);
static PARENT: AtomicIsize = AtomicIsize::new(0);
static HOVERING: AtomicBool = AtomicBool::new(false);
static CLASS_REGISTERED: AtomicBool = AtomicBool::new(false);

// Button rect in client physical pixels (for the poll's box checks).
static BTN_X: AtomicI32 = AtomicI32::new(0);
static BTN_Y: AtomicI32 = AtomicI32::new(0);
static BTN_W: AtomicI32 = AtomicI32::new(0);
static BTN_H: AtomicI32 = AtomicI32::new(0);

/// Remaining "cursor on our own content" grace ticks (0 = no grace).
static GRACE: AtomicU32 = AtomicU32::new(0);

/// Click-fallback state (see poll_hover): physical press seen while on the
/// button, and "the real WM_NCLBUTTONUP already handled this click".
static POLL_DOWN: AtomicBool = AtomicBool::new(false);
static POLL_SUPPRESS: AtomicBool = AtomicBool::new(false);

/// Set once from the first set_snap_hit_rect call; reports hover changes
/// ("snap-overlay://hover") so the frontend can animate the covered button.
static ON_HOVER: OnceLock<Box<dyn Fn(bool) + Send + Sync>> = OnceLock::new();

fn emit_hover(on: bool) {
    if HOVERING.swap(on, Ordering::Relaxed) != on {
        if let Some(f) = ON_HOVER.get() {
            f(on);
        }
    }
}

fn in_rect(px: i32, py: i32, l: i32, t: i32, r: i32, b: i32) -> bool {
    px >= l && px < r && py >= t && py < b
}

/// Where the cursor is, relative to the button. Runs on the main thread
/// (window-procedure context), like every other window call here.
unsafe fn cursor_state() -> u8 {
    let parent = PARENT.load(Ordering::Relaxed);
    if parent == 0 {
        return STATE_CONTENT;
    }
    let mut pt = Point { x: 0, y: 0 };
    if GetCursorPos(&mut pt) == 0 {
        return STATE_CONTENT;
    }

    let bx = BTN_X.load(Ordering::Relaxed);
    let by = BTN_Y.load(Ordering::Relaxed);
    let bw = BTN_W.load(Ordering::Relaxed);
    let bh = BTN_H.load(Ordering::Relaxed);
    if bw <= 0 || bh <= 0 {
        return STATE_CONTENT;
    }

    // Button hit first: it is inside our window, so the own-window check
    // below must not swallow it.
    let mut cpt = pt;
    let _ = ScreenToClient(parent, &mut cpt);
    if in_rect(cpt.x, cpt.y, bx, by, bx + bw, by + bh) {
        return STATE_ON_BUTTON;
    }

    let under = WindowFromPoint(pt);
    if under == 0 {
        return STATE_CONTENT;
    }
    if under == parent || IsChild(parent, under) != 0 {
        return STATE_CONTENT;
    }
    // No flyout is up if the bare desktop is what's under the cursor.
    if under == GetDesktopWindow() {
        return STATE_CONTENT;
    }
    if in_rect(
        cpt.x,
        cpt.y,
        bx - BOX_L,
        by - BOX_T,
        bx + bw + BOX_R,
        by + bh + BOX_B,
    ) {
        return STATE_FLYOUT;
    }
    STATE_FAR
}

/// The real caption action: SC_RESTORE when zoomed, SC_MAXIMIZE otherwise.
unsafe fn toggle_maximize() {
    let p = PARENT.load(Ordering::Relaxed);
    if p == 0 {
        return;
    }
    let cmd = if IsZoomed(p) != 0 {
        SC_RESTORE
    } else {
        SC_MAXIMIZE
    };
    let _ = SendMessageW(p, WM_SYSCOMMAND, cmd, 0);
}

/// The hover governor: runs every POLL_TICK_MS while a hover session is
/// active (started by WM_NCHITTEST, stopped when the cursor is clearly
/// gone). Decisions here replace WM_NCMOUSELEAVE — see the header comment.
///
/// It also backs up clicks: while the snap flyout is open, the shell can
/// swallow the button's WM_NCLBUTTONDOWN/UP, so a click would do nothing.
/// Watching the physical left button here means a press+release that lands
/// on the button always toggles — with de-duplication so a click that DID
/// reach the window procedure still only runs once.
unsafe fn poll_hover(h_wnd: isize) {
    match cursor_state() {
        STATE_ON_BUTTON => {
            GRACE.store(0, Ordering::Relaxed);
            emit_hover(true);
            let down = GetAsyncKeyState(VK_LBUTTON) & 0x8000u16 as i16 != 0;
            if down {
                POLL_DOWN.store(true, Ordering::Relaxed);
                // Fresh press: forget any leftover suppression.
                POLL_SUPPRESS.store(false, Ordering::Relaxed);
            } else if POLL_DOWN.swap(false, Ordering::Relaxed)
                && !POLL_SUPPRESS.swap(false, Ordering::Relaxed)
            {
                // Release edge observed on the button and the window
                // procedure didn't already handle it -> act now.
                toggle_maximize();
            }
        }
        STATE_FLYOUT => {
            GRACE.store(0, Ordering::Relaxed);
            emit_hover(true);
            POLL_DOWN.store(false, Ordering::Relaxed);
        }
        STATE_FAR => {
            GRACE.store(0, Ordering::Relaxed);
            emit_hover(false);
            POLL_DOWN.store(false, Ordering::Relaxed);
            let _ = KillTimer(h_wnd, POLL_TIMER_ID);
        }
        _ => {
            emit_hover(false);
            POLL_DOWN.store(false, Ordering::Relaxed);
            let g = GRACE.load(Ordering::Relaxed);
            if g == 0 {
                GRACE.store(GRACE_TICKS, Ordering::Relaxed);
            } else {
                GRACE.store(g - 1, Ordering::Relaxed);
                if g == 1 {
                    let _ = KillTimer(h_wnd, POLL_TIMER_ID);
                }
            }
        }
    }
}

unsafe extern "system" fn overlay_proc(
    h_wnd: isize,
    u_msg: u32,
    w_param: usize,
    l_param: isize,
) -> isize {
    match u_msg {
        // Whole overlay == the maximize button, so the hit code is constant.
        // Hover ON is event-driven; hover OFF is decided by poll_hover.
        WM_NCHITTEST => {
            GRACE.store(0, Ordering::Relaxed);
            emit_hover(true);
            let _ = SetTimer(h_wnd, POLL_TIMER_ID, POLL_TICK_MS, 0);
            HTMAXBUTTON as isize
        }
        WM_TIMER if w_param == POLL_TIMER_ID => {
            poll_hover(h_wnd);
            0
        }
        // Swallow the press; run the real caption behavior on release so a
        // click maximizes/restores exactly like the native button would.
        // Hover is left to the poll, and the poll also backs this up (it
        // de-dupes via POLL_SUPPRESS) if the flyout eats the messages.
        WM_NCLBUTTONDOWN | WM_NCLBUTTONDBLCLK if w_param == HTMAXBUTTON => 0,
        WM_NCLBUTTONUP if w_param == HTMAXBUTTON => {
            toggle_maximize();
            POLL_SUPPRESS.store(true, Ordering::Relaxed);
            0
        }
        WM_SETCURSOR => {
            let cursor = LoadCursorW(0, IDC_ARROW as *const u16);
            if cursor != 0 {
                let _ = SetCursor(cursor);
            }
            1
        }
        _ => DefWindowProcW(h_wnd, u_msg, w_param, l_param),
    }
}

/// Create the overlay child once (main thread only). The class has no
/// background brush and its proc never paints, so the button art below
/// stays visible through it.
unsafe fn ensure_overlay(parent: isize) -> isize {
    let existing = OVERLAY.load(Ordering::Relaxed);
    if existing != 0 {
        return existing;
    }

    if !CLASS_REGISTERED.load(Ordering::Relaxed) {
        let class = WndClassW {
            style: 0,
            lpfn_wnd_proc: overlay_proc as *const () as isize,
            cb_cls_extra: 0,
            cb_wnd_extra: 0,
            h_instance: GetModuleHandleW(std::ptr::null()),
            h_icon: 0,
            h_cursor: LoadCursorW(0, IDC_ARROW as *const u16),
            h_brush_background: 0,
            lpsz_menu_name: std::ptr::null(),
            lpsz_class_name: CLASS_NAME.as_ptr(),
        };
        if RegisterClassW(&class) == 0 {
            return 0;
        }
        CLASS_REGISTERED.store(true, Ordering::Relaxed);
    }

    let h_wnd = CreateWindowExW(
        0,
        CLASS_NAME.as_ptr(),
        std::ptr::null(),
        WS_CHILD,
        0,
        0,
        0,
        0,
        parent,
        0,
        GetModuleHandleW(std::ptr::null()),
        0,
    );
    if h_wnd != 0 {
        OVERLAY.store(h_wnd, Ordering::Relaxed);
    }
    h_wnd
}

unsafe fn end_hover_session(h_wnd: isize) {
    if h_wnd != 0 {
        let _ = KillTimer(h_wnd, POLL_TIMER_ID);
    }
    GRACE.store(0, Ordering::Relaxed);
    POLL_DOWN.store(false, Ordering::Relaxed);
    POLL_SUPPRESS.store(false, Ordering::Relaxed);
    emit_hover(false);
}

/// Position the overlay over the button (client-area physical pixels).
/// Called on the main thread; w/h <= 0 hides it (native titlebar mode).
fn place(parent: isize, x: i32, y: i32, w: i32, h: i32) {
    PARENT.store(parent, Ordering::Relaxed);
    BTN_X.store(x, Ordering::Relaxed);
    BTN_Y.store(y, Ordering::Relaxed);
    BTN_W.store(w, Ordering::Relaxed);
    BTN_H.store(h, Ordering::Relaxed);

    unsafe {
        if w <= 0 || h <= 0 {
            let overlay = OVERLAY.load(Ordering::Relaxed);
            if overlay != 0 {
                end_hover_session(overlay);
                let _ = ShowWindow(overlay, SW_HIDE);
            }
            return;
        }
        let overlay = ensure_overlay(parent);
        if overlay == 0 {
            return;
        }
        // HWND_TOP every time: WebView2 can re-assert its z-order, and the
        // overlay must stay above it to own hit-testing.
        let _ = SetWindowPos(overlay, HWND_TOP, x, y, w, h, SWP_NOACTIVATE);
        let _ = ShowWindow(overlay, SW_SHOWNA);
    }
}

#[tauri::command]
pub fn set_snap_hit_rect(
    window: tauri::WebviewWindow,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
) -> Result<(), String> {
    // Register the hover bridge once (first call wins; later closures drop).
    let _ = ON_HOVER.set(Box::new({
        let win = window.clone();
        move |on: bool| {
            let _ = win.emit("snap-overlay://hover", on);
        }
    }));

    let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as isize;
    let scale = window.scale_factor().unwrap_or(1.0);
    let px = (x * scale).round() as i32;
    let py = (y * scale).round() as i32;
    let pw = (w * scale).round() as i32;
    let ph = (h * scale).round() as i32;

    window
        .run_on_main_thread(move || place(hwnd, px, py, pw, ph))
        .map_err(|e| e.to_string())
}
