<p align="center">
  <img src="app-icon.png" alt="Vid-dl app icon" width="128">
</p>

<h1 align="center">Vid-dl</h1>

<p align="center">
  Version <strong>2.0.0</strong> · Stable release
</p>

<p align="center">
  A desktop interface for downloading video, audio, and playlists with yt-dlp.
</p>

<p align="center">
  <a href="https://github.com/Project-Vid-dl/vid-dl/releases/latest">
    <img src="https://img.shields.io/github/v/release/Project-Vid-dl/vid-dl?label=latest%20release" alt="Latest release">
  </a>
  <a href="https://github.com/Project-Vid-dl/vid-dl/releases">
    <img src="https://img.shields.io/github/downloads/Project-Vid-dl/vid-dl/total?label=downloads" alt="Total downloads">
  </a>
</p>

<p align="center">
  <a href="https://github.com/Project-Vid-dl/vid-dl/releases/latest"><strong>Download the latest release</strong></a>
</p>

Vid-dl wraps [yt-dlp](https://github.com/yt-dlp/yt-dlp) in a desktop app built with Tauri, Rust, and JavaScript. Paste a supported media URL, choose a format and quality, and manage downloads from a queue.

> **Use responsibly:** Only download content you are authorized to access and save. Follow applicable laws, copyright rules, and the terms of the websites you use. See the [user agreement](src-tauri/USER_AGREEMENT.txt).

## Features

- Download video, audio, and playlists from sites supported by yt-dlp. Site support and available formats depend on the source site and can change over time.
- Choose video quality, audio format, subtitles, and output naming options.
- Queue multiple downloads and review completed or failed downloads in local history.
- Schedule downloads and manage playlist downloads.
- Use optional authentication settings for content you are permitted to access.
- Use SponsorBlock with YouTube videos to mark or remove supported segments.
- Configure network options such as IPv4, proxy, speed limits, and connection selection.
- Select dark, light, system, and additional app themes.
- Update the bundled yt-dlp from the app.
- Optionally use FFmpeg for post-processing and aria2c for supported multi-connection downloads.

**Preview feature:** Multi-Network is still under preview; stability is not guaranteed. The app describes its scope and limitations in Settings.

## Download and install

1. Open [Releases](https://github.com/Project-Vid-dl/vid-dl/releases/latest).
2. Download the installer or package matching your operating system and processor architecture.
3. Run the installer, or follow the installation method for the package you downloaded.

The automated release workflow currently publishes builds for:

| Platform | Architectures |
| --- | --- |
| Windows | x64 and ARM64 |
| Linux | x64 and ARM64 |
| MacOS | ARM64 and x64 |

Select the asset for your processor architecture. Windows ARM64 builds are intended for ARM-based Windows devices. 

Vid-dl bundles yt-dlp. FFmpeg and aria2c are optional dependencies; install or configure them from the app's Dependencies settings if you need their features. Windows may require the Microsoft Edge WebView2 Runtime.
For macOS, all dependencies are bundled


## Privacy and network use

Vid-dl needs an internet connection to retrieve media from source websites and to check for yt-dlp updates. The app also contacts its configured Firebase service for device registration and app notices. Download history and settings are stored locally by the app; downloaded media is not uploaded by Vid-dl.
Requests to source websites and optional services may expose your IP address and other request details to those services. Review the privacy policies and terms of any service you use.

## Troubleshooting and bug reports

If a download or installation fails, please include:

- Vid-dl version and operating system/processor architecture
- The relevant error message and a short description of what happened
- Steps to reproduce the issue
- The source site, when relevant (share a URL only if you are comfortable doing so)

Open a [GitHub issue](https://github.com/Project-Vid-dl/vid-dl/issues) to report bugs or request features. Do not post passwords, authentication cookies, private URLs, or other sensitive information.

## Acknowledgements

- [yt-dlp](https://github.com/yt-dlp/yt-dlp) powers media extraction and downloads.
- [Tauri](https://tauri.app/) provides the desktop application framework.
- FFmpeg is used for supported media post-processing.
- Third-party notices are included in [`licenses/3rd-party-licenses.txt`](licenses/3rd-party-licenses.txt).

## 
Copyright (c) 2026-2027 Soniru Sandes. All rights reserved.  
The source code is published for viewing only. No permission is granted
to copy, modify, or redistribute it without written consent.  
Official release binaries may be used free of charge.
