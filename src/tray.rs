#![allow(unsafe_op_in_unsafe_fn)]

use std::{
    collections::HashMap,
    ffi::OsStr,
    os::windows::ffi::OsStrExt,
    sync::{Arc, Mutex, OnceLock},
    thread,
};

use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM},
    System::LibraryLoader::GetModuleHandleW,
    UI::{
        Shell::{
            NIF_ICON, NIF_MESSAGE, NIF_TIP, NIM_ADD, NIM_DELETE, NOTIFYICONDATAW,
            Shell_NotifyIconW, ShellExecuteW,
        },
        WindowsAndMessaging::{
            AppendMenuW, CS_HREDRAW, CS_VREDRAW, CreatePopupMenu, CreateWindowExW, DefWindowProcW,
            DestroyMenu, DestroyWindow, DispatchMessageW, GetCursorPos, GetMessageW, HMENU,
            IDI_APPLICATION, IMAGE_ICON, LR_DEFAULTSIZE, LR_LOADFROMFILE, LoadIconW, LoadImageW,
            MF_STRING, MessageBoxW, PostMessageW, PostQuitMessage, RegisterClassW, SW_SHOWNORMAL,
            SetForegroundWindow, TPM_BOTTOMALIGN, TPM_LEFTALIGN, TPM_RETURNCMD, TrackPopupMenu,
            TranslateMessage, WM_CLOSE, WM_COMMAND, WM_DESTROY, WM_LBUTTONUP, WM_RBUTTONUP,
            WM_USER, WNDCLASSW, WS_OVERLAPPEDWINDOW,
        },
    },
};

const TRAY_MESSAGE: u32 = WM_USER + 1;
const MENU_OPEN: usize = 1001;
const MENU_EXIT: usize = 1002;
#[allow(clippy::manual_dangling_ptr)]
const APP_ICON_ID: *const u16 = 1 as *const u16;

#[derive(Debug, Clone, Copy)]
pub enum Event {
    Open,
    ExitRequested,
}

struct TrayState {
    events: UnboundedSender<Event>,
}

static STATES: OnceLock<Mutex<HashMap<isize, TrayState>>> = OnceLock::new();

fn states() -> &'static Mutex<HashMap<isize, TrayState>> {
    STATES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn wide(value: &str) -> Vec<u16> {
    OsStr::new(value)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

fn send(hwnd: HWND, event: Event) {
    if let Ok(states) = states().lock() {
        if let Some(state) = states.get(&hwnd) {
            let _ = state.events.send(event);
        }
    }
}

unsafe extern "system" fn window_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match message {
        TRAY_MESSAGE if (lparam as u32) == WM_LBUTTONUP => {
            send(hwnd, Event::Open);
            return 0;
        }
        TRAY_MESSAGE if (lparam as u32) == WM_RBUTTONUP => {
            let mut point = POINT { x: 0, y: 0 };
            if GetCursorPos(&mut point) != 0 {
                SetForegroundWindow(hwnd);
                let menu: HMENU = CreatePopupMenu();
                if menu != 0 {
                    let open = wide("打开管理页面");
                    let exit = wide("退出");
                    AppendMenuW(menu, MF_STRING, MENU_OPEN, open.as_ptr());
                    AppendMenuW(menu, MF_STRING, MENU_EXIT, exit.as_ptr());
                    let selected = TrackPopupMenu(
                        menu,
                        TPM_LEFTALIGN | TPM_BOTTOMALIGN | TPM_RETURNCMD,
                        point.x,
                        point.y,
                        0,
                        hwnd,
                        std::ptr::null(),
                    );
                    DestroyMenu(menu);
                    match selected as usize {
                        MENU_OPEN => send(hwnd, Event::Open),
                        MENU_EXIT => send(hwnd, Event::ExitRequested),
                        _ => {}
                    }
                }
            }
            return 0;
        }
        WM_COMMAND => {
            match wparam & 0xffff {
                MENU_OPEN => send(hwnd, Event::Open),
                MENU_EXIT => send(hwnd, Event::ExitRequested),
                _ => {}
            }
            return 0;
        }
        WM_CLOSE => {
            DestroyWindow(hwnd);
            return 0;
        }
        WM_DESTROY => {
            if let Ok(mut states) = states().lock() {
                states.remove(&hwnd);
            }
            PostQuitMessage(0);
            return 0;
        }
        _ => {}
    }
    DefWindowProcW(hwnd, message, wparam, lparam)
}

pub struct Handle {
    hwnd: Arc<Mutex<Option<HWND>>>,
    thread: Option<thread::JoinHandle<()>>,
}

impl Handle {
    pub fn stop(mut self) {
        let hwnd = self.hwnd.lock().ok().and_then(|hwnd| *hwnd);
        if let Some(hwnd) = hwnd {
            unsafe {
                PostMessageW(hwnd, WM_CLOSE, 0, 0);
            }
        }
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

pub fn start(title: &str) -> Result<(Handle, UnboundedReceiver<Event>), String> {
    let (events, receiver) = unbounded_channel();
    let title = title.to_owned();
    let hwnd_slot: Arc<Mutex<Option<HWND>>> = Arc::new(Mutex::new(None));
    let thread_slot = Arc::clone(&hwnd_slot);
    let (ready_tx, ready_rx) = std::sync::mpsc::channel();

    let thread = thread::spawn(move || unsafe {
        let module = GetModuleHandleW(std::ptr::null());
        let class_name = wide("ShareMyWindowTray");
        let window_title = wide(&title);
        let class = WNDCLASSW {
            style: CS_HREDRAW | CS_VREDRAW,
            lpfnWndProc: Some(window_proc),
            hInstance: module,
            lpszClassName: class_name.as_ptr(),
            ..std::mem::zeroed()
        };
        if RegisterClassW(&class) == 0 {
            let _ = ready_tx.send(Err(format!(
                "无法注册系统托盘窗口类（Windows 错误码 {}）",
                std::io::Error::last_os_error()
            )));
            return;
        }
        let hwnd = CreateWindowExW(
            0,
            class_name.as_ptr(),
            window_title.as_ptr(),
            WS_OVERLAPPEDWINDOW,
            0,
            0,
            0,
            0,
            0,
            0,
            module,
            std::ptr::null(),
        );
        if hwnd == 0 {
            let _ = ready_tx.send(Err(format!(
                "无法创建系统托盘窗口（Windows 错误码 {}）",
                std::io::Error::last_os_error()
            )));
            return;
        }

        let embedded_icon = LoadIconW(module, APP_ICON_ID);
        let icon_path = std::env::current_exe().ok().map(|mut path| {
            path.set_file_name("share-my-window.ico");
            path
        });
        let custom_icon = icon_path.as_ref().and_then(|path| {
            let path = wide(&path.to_string_lossy());
            let icon = LoadImageW(
                0,
                path.as_ptr(),
                IMAGE_ICON,
                0,
                0,
                LR_LOADFROMFILE | LR_DEFAULTSIZE,
            );
            (icon != 0).then_some(icon)
        });
        let icon = (embedded_icon != 0)
            .then_some(embedded_icon)
            .or(custom_icon)
            .unwrap_or_else(|| LoadIconW(0, IDI_APPLICATION));
        let mut notify: NOTIFYICONDATAW = std::mem::zeroed();
        notify.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
        notify.hWnd = hwnd;
        notify.uID = 1;
        notify.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
        notify.uCallbackMessage = TRAY_MESSAGE;
        notify.hIcon = icon;
        if icon == 0 {
            let _ = ready_tx.send(Err(format!(
                "无法加载系统托盘图标（Windows 错误码 {}）",
                std::io::Error::last_os_error()
            )));
            DestroyWindow(hwnd);
            return;
        }
        let tooltip = wide("Share My Window");
        let len = tooltip.len().saturating_sub(1).min(notify.szTip.len());
        notify.szTip[..len].copy_from_slice(&tooltip[..len]);
        if Shell_NotifyIconW(NIM_ADD, &notify) == 0 {
            let _ = ready_tx.send(Err(format!(
                "无法创建系统托盘图标（Windows 错误码 {}）",
                std::io::Error::last_os_error()
            )));
            DestroyWindow(hwnd);
            return;
        }
        if let Ok(mut states) = states().lock() {
            states.insert(hwnd as isize, TrayState { events });
        }
        if let Ok(mut slot) = thread_slot.lock() {
            *slot = Some(hwnd);
        }
        let _ = ready_tx.send(Ok(()));

        let mut message = std::mem::zeroed();
        while GetMessageW(&mut message, 0, 0, 0) > 0 {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
        Shell_NotifyIconW(NIM_DELETE, &notify);
    });

    match ready_rx.recv() {
        Ok(Ok(())) => Ok((
            Handle {
                hwnd: hwnd_slot,
                thread: Some(thread),
            },
            receiver,
        )),
        Ok(Err(error)) => {
            let _ = thread.join();
            Err(error)
        }
        Err(_) => Err("系统托盘初始化失败".into()),
    }
}

pub fn open_url(url: &str) -> bool {
    let operation = wide("open");
    let target = wide(url);
    unsafe {
        ShellExecuteW(
            0,
            operation.as_ptr(),
            target.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        ) > 32
    }
}

pub fn confirm_exit(active: usize) -> bool {
    let text = wide(&format!(
        "当前有 {active} 个会话正在使用。\n确认退出后，正在使用的共享页面会断开。"
    ));
    let caption = wide("Share My Window");
    unsafe {
        MessageBoxW(
            0,
            text.as_ptr(),
            caption.as_ptr(),
            windows_sys::Win32::UI::WindowsAndMessaging::MB_ICONWARNING
                | windows_sys::Win32::UI::WindowsAndMessaging::MB_YESNO
                | windows_sys::Win32::UI::WindowsAndMessaging::MB_DEFBUTTON2,
        ) == windows_sys::Win32::UI::WindowsAndMessaging::IDYES
    }
}

pub fn show_error(message: &str) {
    let text = wide(message);
    let caption = wide("Share My Window");
    unsafe {
        MessageBoxW(
            0,
            text.as_ptr(),
            caption.as_ptr(),
            windows_sys::Win32::UI::WindowsAndMessaging::MB_ICONERROR
                | windows_sys::Win32::UI::WindowsAndMessaging::MB_OK,
        );
    }
}
