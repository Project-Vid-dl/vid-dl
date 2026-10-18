<p align="center">
<img src="app-icon.png" alt="App Logo" width="200">
</p>


# vid-dl v1.6 is Out
Vid-dl is a modern desktop video downloader.  Download any publicly available videos, audio, playlists and media via a clean, lightweight interface.

---

![GitHub Downloads (all assets, all releases)](https://img.shields.io/github/downloads/Project-Vid-dl/vid-dl/total?style=flat&label=Downloads&color=blue)

## Features

* Download videos at max quality of 8K which support over 1000+ sites
* Download audio-only formats (MP3 or M4A)
* Download history tracking and queue management
* Modern desktop interface in both dark and light themes for comfortable usage
* Ultra-Lightweight application
* Bulk Video Downloads - Add multiple video links at once or import them directly using a support file type.
* Smart Download Options
Download subtitles (when available)
Embed thumbnails into video files
Choose preferred formats and quality
* Network Control Features
Set download speed limits to avoid network congestion
IPv4 network support
Proxy support for restricted environments
Choose connection source (when multiple connections detected)
* Authentication support
Gives access to download private and age-restricted contents
* SponsorBlock Support
Save your time by cutting off promos in Youtube videos

---

## System Requirements

### Windows

* Windows 10 or Windows 11
  (Earlier Windows versions are not officially supported but after extra runtime installations it could run well)
* Internet connection

The app might automatically detect missing dependencies and assist with installation.

### Mac-OS

* For all apple silicon devices
  (Earlier chips (before 2019) are not natively supported but simulation layer might be able to run it)
* Internet connection
* [Download v 1.6 For Mac](https://www.dropbox.com/scl/fi/p4x1zg11grj6u8q1zrch4/Video-Downloader_1.6.0_aarch64.dmg?rlkey=i2mh0xerycm2fzszu76r96yk6&st=16jtqjto&raw=1)

The app might automatically detect missing dependencies and assist with installation.

---

## Installation for Windows

Just download the latest version and run the installation
Microsoft Visual C++ Redistributable 2015–2022 (x64) (already installed on most systems)
FFmpeg - the app will ask for a selt installation

## Installation For Mac

Because this app is downloaded outside of the Mac App Store, macOS Gatekeeper may block it from running initially. You can easily bypass this using one of the two methods below:

### Method 1: Clear Quarantine Flags (Recommended)
Run this command in your Terminal to remove the macOS quarantine attributes. This is the safest and most permanent fix:

```bash
xattr -d com.apple.quarantine "/Applications/Video Downloader.app"
```

### Method 2: Manual Bypass

Go to your Applications folder.
Right-click (or Hold Control and click) the Vid-dl icon.
Select Open from the shortcut menu.
Click Open in the dialog box that appears.



---

## Known Limitations

* Some websites may not be supported. If a download fails, try using the Generic Extractor.
* Users are responsible for complying with applicable copyright laws and website terms of service.
* Features and the user interface may change during development.

---

## Reporting Issues

If you encounter a bug, please include:

* App version
* Operating system
* Website URL (if applicable)
* Error message
* Steps to reproduce
* Share logs to analyse the issue

Use the "Report Bug" template in the issue
For anonymous report : https://forms.gle/qYfev3rjCh5bxFDB8
This helps improve future releases.

---

## Privacy

Vid-dl does not collect personal information.
Anonymous usage statistics may be collected to improve application performance and reliability.
No downloaded content is uploaded to external servers.

---

## Disclaimer

Vid-dl is a general-purpose media downloading tool.

Users are solely responsible for ensuring that their use of the software complies with all applicable laws, regulations, terms of service for websites and copyright requirements in their jurisdiction.
The developers of Vid-dl do not encourage or promote copyright infringement, unauthorized distribution of copyrighted material, or violations of platform terms of service.
Users are responsible for making sure they have the rights, permissions or licenses to download any content.

**You agree that you are responsible for your own actions and compliance with applicable laws, by using this software.**

---

## Technologies Used

* yt-dlp
* FFmpeg (Post-Processor)
---

## License

This project is provided for educational and personal use.

Copyright © 2026 Vid-dl
