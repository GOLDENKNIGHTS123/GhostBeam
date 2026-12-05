<div align="center">

<img src="./public/Logo.png" alt="GhostBeam Logo" width="128" />

# GhostBeam

**Universal browser-to-browser AirDrop—beam any file, folder, or clipboard snippet peer-to-peer with zero servers, zero file caps, and optional AES-256 PIN encryption.**

<p>
  <img alt="React" src="https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white" />
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white" />
  <img alt="Vite" src="https://img.shields.io/badge/Vite-8-646CFF?logo=vite&logoColor=white" />
  <img alt="WebRTC" src="https://img.shields.io/badge/WebRTC-P2P-333333?logo=webrtc&logoColor=white" />
  <img alt="AES-256-GCM" src="https://img.shields.io/badge/Encryption-AES--256--GCM-0A7B55" />
  <img alt="PWA" src="https://img.shields.io/badge/PWA-Installable-5A0FC8?logo=pwa&logoColor=white" />
  <img alt="MIT License" src="https://img.shields.io/badge/License-MIT-yellow.svg" />
</p>

<h3><a href="https://ghost-beam.vercel.app/">🚀 LIVE DEMO</a></h3>

</div>

<div align="center">

![GhostBeam Preview](./public/preview.png)

</div>

## Why GhostBeam?

Move things between your devices without routing file contents through an application server. Pair with a short room code, invite link, or QR code, then beam directly over WebRTC.

- **Zero-server file transfer** — PeerJS helps peers discover each other; file payloads stream directly over WebRTC `RTCDataChannel` in reliable, ordered chunks with backpressure. GhostBeam does not upload or store your files on an app server.
- **Optional room encryption** — Protect a room with a four-digit PIN. A room-scoped key is derived with PBKDF2/SHA-256 and 100,000 iterations, then file chunks and text snippets are encrypted with AES-256-GCM using a fresh 12-byte IV per payload. Share the PIN separately with your recipient.
- **Multi-file & whole-folder beam** — Select multiple files, choose a folder where supported, or drag files and folders into the drop zone. Folder-relative paths are preserved; received items can be bundled into a ZIP.
- **Universal clipboard snippets** — Beam text, notes, code snippets, and links between peers, then copy or download what you receive.
- **Cross-platform, cross-browser** — Built for modern browsers on Windows, Linux, macOS, iOS, and Android. Individual browser capabilities—such as folder picking, clipboard permissions, and installation prompts—vary.
- **Installable PWA** — Install GhostBeam on supported browsers and devices for an app-like experience, with lightweight service-worker support.
- **Interactive `+` crosshair canvas** — A responsive constellation-style canvas adds a subtle interactive layer behind the transfer interface.
- **More ways to pair** — Shareable invite links, QR pairing, a split-screen receiver demo, light/dark themes, transfer progress, and cancellation.

> **A note on connectivity:** PeerJS provides signaling for peer discovery, while file data travels peer-to-peer when a WebRTC network path can be established. Some restrictive networks may prevent a direct connection; a TURN relay would be needed for broader network coverage. Browser storage and memory limits also apply, so no universal maximum file size can be promised.

## Run locally

Requirements: Node.js and npm.

```bash
npm install && npm run dev
```

Open the local Vite URL printed in your terminal. Create a room and share its invite link or QR code with another device, or use **Split-Screen Demo** to open a receiver in the same browser.

## Production build

```bash
npm run build
npm run preview
```

Vite outputs the deployable static site to `dist/`. The project can be imported into Vercel with the default Vite settings:

| Setting | Value |
| --- | --- |
| Framework preset | Vite |
| Build command | `npm run build` |
| Output directory | `dist` |
| Install command | `npm install` |

No application secrets or environment variables are required for the current client-side build. Peer discovery uses the configured public PeerJS signaling service.

## Tech stack

React · TypeScript · Vite · PeerJS · WebRTC · Web Crypto API · `fflate` · `qrcode.react` · Lucide · PWA

## License

GhostBeam is released under the [MIT License](./LICENSE).
