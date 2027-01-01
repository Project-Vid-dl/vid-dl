; Vid-dl NSIS customizations for Tauri v2.
; This is an installer hook file (.nsh), NOT a standalone NSIS installer.
; Tauri's generated installer continues to handle app files, registry,
; deep links, WebView2 checks, shortcuts, upgrades and uninstallation.

; Welcome page
!define MUI_WELCOMEPAGE_TITLE "Welcome to Vid-dl Setup"
!define MUI_WELCOMEPAGE_TEXT "Thank you for choosing Vid-dl as your download workspace.$\r$\n$\r$\nDownload videos from supported platforms, direct files, and torrent or magnet links—all from one workspace.$\r$\n$\r$\nPlease make sure you have the rights or permission to download the content you choose."

; Finish page
!define MUI_FINISHPAGE_TITLE "Everything is ready!"
!define MUI_FINISHPAGE_TEXT "vid-dl has been installed successfully.$\r$\n$\r$\nSelect Finish to close setup. You can launch Vid-dl from the Start menu or desktop shortcut.$\r$\n$\r$\nTo pin Vid-dl to your taskbar, launch it, right-click its taskbar icon, and choose Pin to taskbar."
!define MUI_FINISHPAGE_RUN_TEXT "Let's begin downloading!"
