import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { QRCodeSVG } from 'qrcode.react'
import { Activity, Check, Clipboard, Copy, Download, FileArchive, FileImage, FileText, Link2, LockKeyhole, Moon, RefreshCw, Send, ShieldCheck, Sun, Volume2, VolumeX, Wifi, X } from 'lucide-react'
import { zipSync } from 'fflate'
import { acquireP2PEngine, type EngineMetrics, type LinkState, type ReceivedFile } from './lib/p2pEngine'
import ConstellationBackground from './components/ConstellationBackground'
import './App.css'

const makeCode = () => `BEAM-${Math.random().toString(36).slice(2, 6).toUpperCase().replace(/[0-9O]/g, 'X')}`
const normalizeRoomCode = (value: string): string => {
  const trimmed = value.trim()
  let candidate = trimmed
  try {
    if (/^https?:\/\//i.test(trimmed)) candidate = new URL(trimmed).searchParams.get('room') ?? ''
  } catch { return '' }
  candidate = candidate.trim().toUpperCase()
  if (/^BEAM-[A-Z]{4}$/.test(candidate)) return candidate
  if (/^[A-Z]{4}$/.test(candidate)) return `BEAM-${candidate}`
  return ''
}
const formatBytes = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 ** 2).toFixed(2)} MB`
type QueueItem = { id: string; file: File; status: 'Queued' | 'Sending' | 'Done' | 'Failed' | 'Cancelled'; progress: number; elapsed?: number }
type InstallPrompt = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }> }
type DroppedEntry = FileSystemEntry & { file?: (success: (file: File) => void, error?: (error: DOMException) => void) => void; createReader?: () => { readEntries: (success: (entries: DroppedEntry[]) => void, error?: (error: DOMException) => void) => void } }

const supportsDirectoryPicker = typeof HTMLInputElement !== 'undefined' && 'webkitdirectory' in HTMLInputElement.prototype

const readDirectory = async (entry: DroppedEntry, parentPath = ''): Promise<File[]> => {
  if (entry.isFile) {
    if (!entry.file) throw new Error('This browser cannot read dropped file entries.')
    const file = await new Promise<File>((resolve, reject) => entry.file!(resolve, reject))
    if (parentPath) Object.defineProperty(file, 'webkitRelativePath', { configurable: true, value: `${parentPath}${entry.name}` })
    return [file]
  }
  if (!entry.isDirectory || !entry.createReader) throw new Error('This browser cannot traverse dropped folders.')
  const reader = entry.createReader()
  const entries: DroppedEntry[] = []
  while (true) {
    const batch = await new Promise<DroppedEntry[]>((resolve, reject) => reader.readEntries(resolve, reject))
    if (!batch.length) break
    entries.push(...batch)
  }
  const folderPath = `${parentPath}${entry.name}/`
  return (await Promise.all(entries.map((child) => readDirectory(child, folderPath)))).flat()
}

const getDroppedFiles = async (transfer: DataTransfer): Promise<File[]> => {
  const fallbackFiles = () => Array.from(transfer.files ?? [])
  const items = transfer.items ? Array.from(transfer.items).filter((item) => item.kind === 'file') : []
  if (!items.length) return fallbackFiles()
  try {
    const entries = items.map((item) => {
      const getEntry = (item as DataTransferItem & { webkitGetAsEntry?: () => DroppedEntry | null }).webkitGetAsEntry
      return typeof getEntry === 'function' ? getEntry.call(item) : null
    })
    if (entries.some((entry) => !entry)) return fallbackFiles()
    return (await Promise.all((entries as DroppedEntry[]).map((entry) => readDirectory(entry)))).flat()
  } catch {
    return fallbackFiles()
  }
}

const copyText = async (value: string): Promise<void> => {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value)
      return
    }
  } catch {
    // Clipboard permissions and insecure contexts fall back to legacy selection.
  }
  const textarea = document.createElement('textarea')
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  textarea.value = value
  textarea.setAttribute('readonly', '')
  textarea.setAttribute('aria-hidden', 'true')
  textarea.tabIndex = -1
  Object.assign(textarea.style, { position: 'fixed', left: '-9999px', top: '0', opacity: '0', fontSize: '16px' })
  document.body.appendChild(textarea)
  try {
    textarea.focus()
    textarea.select()
    textarea.setSelectionRange(0, textarea.value.length)
    if (typeof document.execCommand !== 'function' || !document.execCommand('copy')) {
      throw new Error('Clipboard access is unavailable. Check this browser’s clipboard permissions and try again.')
    }
  } finally {
    textarea.remove()
    previousFocus?.focus()
  }
}

const triggerDownload = (url: string, filename: string) => {
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.style.display = 'none'
  document.body.appendChild(anchor)
  try {
    anchor.click()
  } finally {
    anchor.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
  }
}

function App() {
  const params = useMemo(() => new URLSearchParams(window.location.search), [])
  const incomingRoom = normalizeRoomCode(params.get('room') ?? '')
  const isSimulator = params.get('sim') === '1'
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    try {
      const saved = localStorage.getItem('ghostbeam-theme')
      if (saved === 'light' || saved === 'dark') return saved
    } catch { /* Storage can be unavailable in restricted browser contexts. */ }
    return 'dark'
  })
  const [roomCode, setRoomCode] = useState(incomingRoom || makeCode())
  const [sendMode, setSendMode] = useState<'files' | 'text'>('files')
  const [pinLock, setPinLock] = useState(false)
  const [roomPin, setRoomPin] = useState('4829')
  const [pinPrompt, setPinPrompt] = useState(false)
  const [e2eActive, setE2eActive] = useState(false)
  const [unlockPin, setUnlockPin] = useState('')
  const [unlocking, setUnlocking] = useState(false)
  const [state, setState] = useState<LinkState>('standby')
  const [fault, setFault] = useState('')
  const [peerId, setPeerId] = useState('INITIALIZING...')
  const [metrics, setMetrics] = useState<EngineMetrics>({ speed: 0, chunks: 0, latency: 0, progress: 0 })
  const [files, setFiles] = useState<ReceivedFile[]>([])
  const [beamText, setBeamText] = useState('')
  const [receivedText, setReceivedText] = useState<string[]>([])
  const [joinCode, setJoinCode] = useState('')
  const [simulator, setSimulator] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [queue, setQueue] = useState<QueueItem[]>([])
  const [delivered, setDelivered] = useState<{ name: string; size: number; seconds: number } | null>(null)
  const [folderBadge, setFolderBadge] = useState('')
  const [installPrompt, setInstallPrompt] = useState<InstallPrompt | null>(null)
  const [installing, setInstalling] = useState(false)
  const [muted, setMuted] = useState(false)
  const [copied, setCopied] = useState(false)
  const engineRef = useRef<ReturnType<typeof acquireP2PEngine>['engine'] | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const audioRef = useRef<AudioContext | null>(null)
  const mutedRef = useRef(muted)
  const filesRef = useRef(files)
  const stateRef = useRef<LinkState>('standby')
  const activeQueueIndex = useRef(-1)
  const sendingRef = useRef(false)
  useEffect(() => { mutedRef.current = muted }, [muted])
  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark')
    document.documentElement.style.colorScheme = theme
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? '#09090B' : '#fafafa')
    try { localStorage.setItem('ghostbeam-theme', theme) } catch { /* Theme still applies for this session. */ }
  }, [theme])
  useEffect(() => { filesRef.current = files }, [files])
  useEffect(() => {
    const onPrompt = (event: Event) => { event.preventDefault(); setInstallPrompt(event as InstallPrompt) }
    const onInstalled = () => { setInstallPrompt(null); setInstalling(false) }
    window.addEventListener('beforeinstallprompt', onPrompt)
    window.addEventListener('appinstalled', onInstalled)
    if ('serviceWorker' in navigator) void navigator.serviceWorker.register('/sw.js').catch((error: unknown) => console.warn('GhostBeam offline support unavailable:', error))
    return () => { window.removeEventListener('beforeinstallprompt', onPrompt); window.removeEventListener('appinstalled', onInstalled) }
  }, [])
  const url = `${window.location.origin}${window.location.pathname}?room=${encodeURIComponent(roomCode)}${pinLock && !incomingRoom ? '&locked=1' : ''}`

  const beep = useCallback((kind: 'ping' | 'complete') => {
    if (mutedRef.current) return
    try {
      const context = !audioRef.current || audioRef.current.state === 'closed' ? new AudioContext() : audioRef.current
      audioRef.current = context
      const tones = kind === 'complete' ? [660, 880] : [740]
      tones.forEach((frequency, index) => {
        const oscillator = context.createOscillator()
        const gain = context.createGain()
        oscillator.type = 'sine'
        oscillator.frequency.value = frequency
        gain.gain.setValueAtTime(0.0001, context.currentTime + index * 0.12)
        gain.gain.exponentialRampToValueAtTime(0.07, context.currentTime + index * 0.12 + 0.015)
        gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + index * 0.12 + 0.19)
        oscillator.connect(gain).connect(context.destination)
        oscillator.start(context.currentTime + index * 0.12)
        oscillator.stop(context.currentTime + index * 0.12 + 0.2)
      })
    } catch { /* Audio is optional; transfer functionality remains unaffected. */ }
  }, [])

  useEffect(() => {
    const joinRoom = Boolean(incomingRoom)
    const session = acquireP2PEngine(roomCode, joinRoom, {
      onState: (next, detail) => { if (next === 'locked' && stateRef.current !== 'locked') beep('ping'); stateRef.current = next; setState(next); if (detail) setFault(detail); else if (next !== 'fault') setFault('') },
      onMetrics: (next) => {
        setMetrics((old) => ({ ...old, ...next, latency: next.latency || old.latency, progress: next.progress || old.progress }))
        if (activeQueueIndex.current >= 0 && next.progress > 0) setQueue((old) => old.map((item, index) => index === activeQueueIndex.current ? { ...item, progress: next.progress } : item))
      },
      onFile: (file) => setFiles((old) => [...old, file]),
      onText: (text) => setReceivedText((old) => [text, ...old]),
      onPeer: (id) => setPeerId(id),
      onFault: (message) => setFault(message),
      onTransferComplete: () => beep('complete'),
      onLockRequired: (required, encrypted) => { setPinPrompt(required); setE2eActive(Boolean(encrypted)); if (!required) setUnlockPin('') },
    }, { enabled: pinLock && !joinRoom, pin: roomPin })
    engineRef.current = session.engine
    return () => { session.release(); engineRef.current = null }
  }, [roomCode, incomingRoom, beep])

  useEffect(() => {
    if (!incomingRoom) void engineRef.current?.configureRoomLock(pinLock, roomPin).catch((error: unknown) => setFault(error instanceof Error ? error.message : String(error)))
  }, [pinLock, incomingRoom])

  useEffect(() => () => {
    filesRef.current.forEach((file) => URL.revokeObjectURL(file.url))
    audioRef.current?.close()
  }, [])

  const copyLink = async () => {
    try {
      await copyText(url)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1400)
    } catch (error) {
      setFault(error instanceof Error ? error.message : String(error))
    }
  }
  const connect = () => {
    const normalized = normalizeRoomCode(joinCode)
    if (!normalized) { setFault('Enter a valid room code (BEAM-XXXX), four-letter suffix, or invite URL.'); return }
    setJoinCode(normalized)
    setPinLock(false)
    engineRef.current?.connect(normalized)
  }
  const sendText = async () => {
    try { await engineRef.current?.sendText(beamText); setBeamText('') }
    catch (error) { setFault(error instanceof Error ? error.message : String(error)) }
  }
  const unlockRoom = async () => {
    if (!/^\d{4}$/.test(unlockPin)) { setFault('Enter the four-digit room PIN.'); return }
    setUnlocking(true)
    try { await engineRef.current?.unlock(unlockPin) }
    catch (error) { setFault(error instanceof Error ? error.message : String(error)) }
    finally { setUnlocking(false) }
  }
  const randomizeRoomPin = () => {
    const nextPin = String(window.crypto.getRandomValues(new Uint16Array(1))[0] % 10_000).padStart(4, '0')
    setRoomPin(nextPin)
    void engineRef.current?.configureRoomLock(true, nextPin).catch((error: unknown) => setFault(error instanceof Error ? error.message : String(error)))
  }
  const disableRoomPinLock = () => {
    setPinLock(false)
  }
  const sendFiles = async (selected: FileList | File[]) => {
    const picked = Array.from(selected).filter((file) => file.size > 0)
    if (!picked.length) return
    if (sendingRef.current) return
    const folderNames = [...new Set(picked.map((file) => file.webkitRelativePath?.split('/')[0]).filter((name): name is string => Boolean(name)))]
    setFolderBadge(folderNames.length === 1 ? `Folder: ${folderNames[0]} • ${picked.length} files` : '')
    sendingRef.current = true
    const items = picked.map((file) => ({ id: crypto.randomUUID(), file, status: 'Queued' as const, progress: 0 }))
    setDelivered(null)
    setQueue(items)
    let lastDelivered: { name: string; size: number; seconds: number } | null = null
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]
      activeQueueIndex.current = index
      const startedAt = performance.now()
      setMetrics((old) => ({ ...old, progress: 0 }))
      setQueue((old) => old.map((entry, itemIndex) => itemIndex === index ? { ...entry, status: 'Sending', progress: 0 } : entry))
      try {
        const engine = engineRef.current
        if (!engine) throw new Error('GhostBeam is still initializing. Try sending again in a moment.')
        await engine.sendFiles([item.file])
        const seconds = Math.max(0.1, (performance.now() - startedAt) / 1000)
        setQueue((old) => old.map((entry, itemIndex) => itemIndex === index ? { ...entry, status: 'Done', progress: 100, elapsed: seconds } : entry))
        lastDelivered = { name: item.file.webkitRelativePath || item.file.name, size: item.file.size, seconds }
      } catch (error) {
        const cancelled = error instanceof Error && error.name === 'AbortError'
        setQueue((old) => old.map((entry, itemIndex) => cancelled && itemIndex >= index ? { ...entry, status: 'Cancelled' } : itemIndex === index ? { ...entry, status: 'Failed' } : entry))
        if (cancelled) {
          setFault('Transfer cancelled')
          break
        }
        setFault(error instanceof Error ? error.message : String(error))
        break
      }
    }
    activeQueueIndex.current = -1
    sendingRef.current = false
    if (lastDelivered) { setDelivered(lastDelivered); setMetrics((old) => ({ ...old, progress: 100 })) }
  }
  const cancelTransfer = () => {
    if (!sendingRef.current) return
    engineRef.current?.cancelTransfer()
  }
  const installApp = async () => {
    if (!installPrompt) return
    setInstalling(true)
    try { await installPrompt.prompt(); await installPrompt.userChoice; setInstallPrompt(null) }
    finally { setInstalling(false) }
  }
  const downloadAll = () => {
    const valid = files.filter((file) => file.size > 0 && file.blob.size === file.size)
    if (!valid.length && !receivedText.length) return setFault('ZIP export blocked: no complete received items are available.')
    Promise.all(valid.map(async (file) => ({ name: file.name, bytes: new Uint8Array(await file.blob.arrayBuffer()) }))).then((fileEntries) => {
      const entries = [...fileEntries, ...receivedText.map((text, index) => ({ name: `GHOSTBEAM-SNIPPET-${index + 1}.txt`, bytes: new TextEncoder().encode(text) }))]
      const usedNames = new Set<string>()
      const zipped = zipSync(Object.fromEntries(entries.map((entry) => {
        let name = entry.name
        let suffix = 1
        while (usedNames.has(name.toLowerCase())) {
          const dot = entry.name.lastIndexOf('.')
          name = dot > 0 ? `${entry.name.slice(0, dot)} (${suffix++})${entry.name.slice(dot)}` : `${entry.name} (${suffix++})`
        }
        usedNames.add(name.toLowerCase())
        return [name, entry.bytes]
      })))
      const blobUrl = URL.createObjectURL(new Blob([zipped], { type: 'application/zip' }))
      triggerDownload(blobUrl, 'GHOSTBEAM-RECEIVED.zip')
    }).catch((error: unknown) => setFault(`Could not prepare ZIP download: ${error instanceof Error ? error.message : String(error)}`))
  }
  const downloadSnippet = (text: string, index: number) => {
    const blobUrl = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }))
    triggerDownload(blobUrl, `GHOSTBEAM-SNIPPET-${index + 1}.txt`)
  }

  const statusLabel = state === 'locked' ? 'Connected P2P' : state === 'handshaking' ? 'Connecting…' : state === 'fault' ? 'Connection issue' : 'Ready to pair'
  const showE2EBadge = state === 'locked' && (pinLock || e2eActive)
  const toggleTheme = (event: React.MouseEvent<HTMLButtonElement>) => {
    const nextTheme = theme === 'dark' ? 'light' : 'dark'
    const { clientX, clientY } = event
    const radius = Math.ceil(Math.max(
      Math.hypot(clientX, clientY),
      Math.hypot(window.innerWidth - clientX, clientY),
      Math.hypot(clientX, window.innerHeight - clientY),
      Math.hypot(window.innerWidth - clientX, window.innerHeight - clientY),
    ))
    const root = document.documentElement
    root.style.setProperty('--theme-wipe-x', `${clientX}px`)
    root.style.setProperty('--theme-wipe-y', `${clientY}px`)
    root.style.setProperty('--theme-wipe-radius', `${radius}px`)

    const transitionDocument = document as Document & {
      startViewTransition?: (callback: () => void) => { finished: Promise<void> }
    }
    if (!transitionDocument.startViewTransition) {
      setTheme(nextTheme)
      return
    }

    const transition = transitionDocument.startViewTransition(() => {
      flushSync(() => setTheme(nextTheme))
    })
    void transition.finished.catch(() => undefined).finally(() => {
      root.style.removeProperty('--theme-wipe-x')
      root.style.removeProperty('--theme-wipe-y')
      root.style.removeProperty('--theme-wipe-radius')
    })
  }

  return (
    <main className={`app-shell ${simulator && !isSimulator ? 'split-mode' : ''}`}>
      <ConstellationBackground isDark={theme === 'dark'} isTransferring={queue.some((item) => item.status === 'Sending')} />
      <div className="ambient-glow ambient-glow-light" aria-hidden="true" />
      <div className="ambient-glow ambient-glow-dark" aria-hidden="true" />
      <div className="app-container">
        <header className="topbar">
          <a className="brand" href="#home" aria-label="GhostBeam home"><span className="brand-mark"><i /><i /><i /></span><span>ghostbeam</span></a>
          <nav className="top-actions" aria-label="Main actions">
            <div className={`status-pill ${state}`}><span className="status-dot" />{statusLabel}{showE2EBadge && <span className="e2e-status-badge"><ShieldCheck size={12} /> E2E AES-256</span>}</div>
            <button className="sound-button" title={muted ? 'Enable sound' : 'Mute sound'} aria-label={muted ? 'Enable sound' : 'Mute sound'} onClick={() => setMuted((value) => !value)}>{muted ? <VolumeX size={18} /> : <Volume2 size={18} />}</button>
            <button className="theme-button" title={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'} aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'} aria-pressed={theme === 'dark'} onClick={toggleTheme}>
              <span className="theme-icon-slot" aria-hidden="true">
                <Sun className={`theme-icon ${theme === 'dark' ? 'is-visible' : ''}`} size={18} />
                <Moon className={`theme-icon ${theme === 'dark' ? '' : 'is-visible'}`} size={18} />
              </span>
            </button>
            <button className="install-button" onClick={() => void installApp()} disabled={!installPrompt || installing} title={installPrompt ? 'Install GhostBeam on this device' : 'Install prompt is not currently available in this browser'}><Download size={15} />{installing ? 'Opening…' : 'Install App'}</button>
            {!isSimulator && <button className={`sim-button ${simulator ? 'active' : ''}`} onClick={() => setSimulator((value) => !value)}><Activity size={16} />{simulator ? 'Close demo' : 'Split-Screen Demo'}</button>}
          </nav>
        </header>

        <section className="hero" id="home">
          <div className="hero-kicker"><span className="hero-kicker-dot" /> PRIVATE BY DESIGN <span className="kicker-divider" /> DIRECT DEVICE-TO-DEVICE</div>
          <h1>Instant peer-to-peer<br className="desktop-break" /> file & clipboard beaming.</h1>
          <p>Zero servers. Zero file limits. Direct encrypted WebRTC transfer between your devices.</p>
        </section>

        <section className="pairing-card" aria-label="Pair your devices">
          <div className="radar-column">
            <div className="card-eyebrow radar-column-heading">YOUR PRIVATE CONNECTION</div>
            <div className={`orbit-badge peer-status-pill ${state === 'locked' ? 'connected' : ''}`}><span className="orbit-avatar"><Wifi size={15} /></span><span>{state === 'locked' ? 'Peer connected' : 'Waiting for peer'}</span><Check size={14} /></div>
            <div className={`radar-stage ${state === 'locked' ? 'connected' : ''}`}>
              <div className="radar-ring ring-outer" /><div className="radar-ring ring-middle" /><div className="radar-ring ring-inner" />
              <div className="radar-sweep" />
              <div className="radar-beacon"><span className="beacon-core"><span className="brand-mark mini"><i /><i /><i /></span></span></div>
            </div>
            <div className="radar-caption"><span className="radar-live-dot" /> {state === 'locked' ? 'SECURE LINK ESTABLISHED' : state === 'handshaking' ? 'ESTABLISHING CONNECTION' : 'RADAR READY'}</div>
            <div className="radar-note"><ShieldCheck size={16} /> Your files travel directly between devices. Nothing is uploaded to a GhostBeam server.</div>
          </div>

          <div className="pairing-column">
            <div className="pairing-heading"><div><div className="card-eyebrow">READY WHEN YOU ARE</div><h2>Pair a device</h2><p>Share your invite link or scan the QR code to connect instantly.</p></div><div className="pairing-badges"><span className="secure-badge"><ShieldCheck size={14} /> Private</span>{!incomingRoom && <div className={`pin-lock-control ${pinLock ? 'enabled' : ''}`}>
              {pinLock ? <><span className="pin-lock-label"><LockKeyhole size={14} /> PIN</span><input aria-label="Four-digit room PIN" inputMode="numeric" pattern="[0-9]*" maxLength={4} value={roomPin} onChange={(event) => setRoomPin(event.target.value.replace(/\D/g, '').slice(0, 4))} onBlur={() => { if (roomPin.length === 4) void engineRef.current?.configureRoomLock(true, roomPin).catch((error: unknown) => setFault(error instanceof Error ? error.message : String(error))); else { setRoomPin('4829'); void engineRef.current?.configureRoomLock(true, '4829').catch((error: unknown) => setFault(error instanceof Error ? error.message : String(error))); setFault('Room PIN must contain four digits. The default PIN has been restored.') } }} /><button className="pin-randomize" onMouseDown={(event) => event.preventDefault()} onClick={randomizeRoomPin} aria-label="Generate a new random PIN" title="New random PIN">↻</button><button className="pin-unlock-button" onClick={disableRoomPinLock}>Unlock</button></> : <button className="pin-lock-toggle" aria-label="Enable PIN Lock" title="Enable PIN Lock" onClick={() => setPinLock(true)}>🔓 Unlocked</button>}
            </div>}</div></div>
            <div className="room-code-card"><div><span className="field-label">YOUR ROOM CODE</span><div className="room-code">{roomCode}</div></div>{!incomingRoom && <button className="refresh-room" onClick={() => setRoomCode(makeCode())} aria-label="Generate a new room code" title="Generate a new room code"><RefreshCw size={16} /></button>}</div>
            <button className="copy-invite-button" onClick={copyLink}>{copied ? <Check size={18} /> : <Copy size={18} />}{copied ? 'Invite link copied' : 'Copy Invite Link'}<span className="button-shortcut">{copied ? '✓' : '↗'}</span></button>
            <div className="pairing-divider"><span>OR SCAN TO CONNECT</span></div>
            <div className="qr-and-join"><div className="qr-card"><QRCodeSVG value={url} size={104} bgColor="#ffffff" fgColor="#1e293b" level="H" includeMargin /></div><div className="join-form"><label htmlFor="join-code">Have a room code?</label><div className="join-input-wrap"><input id="join-code" value={joinCode} onChange={(event) => { const value = event.target.value; const parsed = normalizeRoomCode(value); setJoinCode(parsed || value.toUpperCase()) }} onPaste={(event) => { const pasted = event.clipboardData.getData('text'); const parsed = normalizeRoomCode(pasted); if (parsed) { event.preventDefault(); setJoinCode(parsed) } }} onKeyDown={(event) => { if (event.key === 'Enter') connect() }} placeholder="Enter room code or invite URL..." /><button onClick={connect} disabled={!normalizeRoomCode(joinCode) || peerId === 'INITIALIZING...'}>Join <Link2 size={15} /></button></div><span className="join-hint">Paste an invite URL, BEAM-XXXX, or its 4-letter suffix.</span>{pinPrompt && <section className="pin-unlock-panel" aria-labelledby="pin-unlock-title"><div className="pin-unlock-heading"><LockKeyhole size={17} /><strong id="pin-unlock-title">Enter 4-Digit Room PIN</strong></div><p>This room is protected. Enter the PIN shared by the room host to unlock encrypted transfers.</p><div className="pin-unlock-row"><input id="unlock-pin" aria-label="4-digit Room PIN" type="password" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]*" maxLength={4} value={unlockPin} onChange={(event) => setUnlockPin(event.target.value.replace(/\D/g, '').slice(0, 4))} onKeyDown={(event) => { if (event.key === 'Enter') void unlockRoom() }} placeholder="••••" /><button onClick={() => void unlockRoom()} disabled={unlockPin.length !== 4 || unlocking}>{unlocking ? 'Checking…' : 'Unlock room'}</button></div></section>}</div></div>
          </div>
        </section>

        <section className="transfer-section">
          <div className="section-heading"><div><span className="card-eyebrow">FAST, DIRECT, SIMPLE</span><h2>Send something over.</h2></div><div className="speed-pill"><Activity size={15} /><strong>{metrics.speed.toFixed(2)} MB/s</strong><span>live speed</span></div></div>
          <div className="send-tabs" role="tablist" aria-label="Choose what to send"><button role="tab" aria-selected={sendMode === 'files'} className={sendMode === 'files' ? 'active' : ''} onClick={() => setSendMode('files')}>Files &amp; Folders</button><button role="tab" aria-selected={sendMode === 'text'} className={sendMode === 'text' ? 'active' : ''} onClick={() => setSendMode('text')}>Text / Link</button></div>
          {sendMode === 'files' ? <div className={`drop-zone cursor-pointer ${dragging ? 'dragging' : ''}`} onClick={() => fileInputRef.current?.click()} onDragEnter={(event) => { event.preventDefault(); setDragging(true) }} onDragOver={(event) => { event.preventDefault(); setDragging(true) }} onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false) }} onDrop={(event) => { event.preventDefault(); setDragging(false); void getDroppedFiles(event.dataTransfer).then((dropped) => { if (dropped.length) void sendFiles(dropped); else setFault('No files found in the dropped item.') }).catch((error: unknown) => setFault(error instanceof Error ? error.message : String(error))) }}>
            <input ref={fileInputRef} type="file" multiple hidden onChange={(event) => { if (event.target.files?.length) void sendFiles(event.target.files); event.target.value = '' }} />
            {supportsDirectoryPicker && <input ref={folderInputRef} type="file" multiple hidden {...({ webkitdirectory: '', directory: '' } as any)} onChange={(event) => { if (event.target.files?.length) void sendFiles(event.target.files); event.target.value = '' }} />}
            <div className="upload-icon"><Download size={24} /></div><div className="drop-copy"><strong>Drop files here</strong><span>or <button className="inline-picker" onClick={(event) => { event.stopPropagation(); fileInputRef.current?.click() }}>browse files</button>{supportsDirectoryPicker && <> / <button className="inline-picker" onClick={(event) => { event.stopPropagation(); folderInputRef.current?.click() }}>select a folder</button></>}</span><small>{supportsDirectoryPicker ? 'Any file type · Direct device-to-device transfer' : 'Any file type · Folder picker unavailable in this browser'}</small></div><div className="drop-arrow"><Link2 size={19} /></div>
          </div> : <div className="text-beam-panel"><label htmlFor="beam-text">Send a snippet, link, or note</label><textarea id="beam-text" value={beamText} onChange={(event) => setBeamText(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void sendText() } }} placeholder="Paste a link or write something to beam…" rows={4} /><div className="text-beam-footer"><span>Press Enter to send • Shift + Enter for new line</span><button onClick={() => void sendText()} disabled={!beamText.trim()}><Send size={16} /> Send Beam</button></div></div>}
          {queue.length > 0 && <div className="send-queue"><div className="queue-heading"><strong>Transfer queue</strong><span>{queue.filter((item) => item.status === 'Done').length} of {queue.length} complete</span></div><div className="queue-progress-row"><div className="queue-overall"><span style={{ width: `${(queue.reduce((sum, item) => sum + (item.status === 'Done' ? 100 : item.progress), 0) / queue.length)}%` }} /></div>{queue.some((item) => item.status === 'Sending') && <button className="cancel-transfer" onClick={cancelTransfer}>Cancel</button>}</div>{queue.map((item, index) => <div className="queue-item" key={item.id}><span className={`queue-state ${item.status.toLowerCase()}`}>{item.status === 'Done' ? <Check size={14} /> : item.status === 'Sending' ? <RefreshCw size={13} /> : item.status === 'Failed' || item.status === 'Cancelled' ? <X size={14} /> : <span />}</span><div className="queue-file"><strong>{index + 1} of {queue.length}: {item.file.webkitRelativePath || item.file.name}</strong><span>{item.status === 'Sending' ? `Sending ${Math.round(item.progress)}%…` : item.status === 'Done' ? `Done · ${item.elapsed?.toFixed(1)}s` : item.status === 'Cancelled' ? 'Transfer cancelled' : item.status}</span></div><span className="queue-size">{formatBytes(item.file.size)}</span></div>)}</div>}
          {delivered && <div className="delivered-banner"><div className="delivered-check"><Check size={18} /></div><div className="delivered-copy"><strong>Delivered!</strong><span>“{delivered.name}” · {formatBytes(delivered.size)} · {delivered.seconds.toFixed(1)}s</span></div><div className="delivered-actions"><button onClick={() => { setSendMode('files'); window.setTimeout(() => fileInputRef.current?.click(), 0) }}><Send size={15} /> Send More Files</button><button className="clear-delivered" onClick={() => { setDelivered(null); setQueue([]); setMetrics((old) => ({ ...old, progress: 0 })) }}>Clear</button></div></div>}
          {folderBadge && <div className="folder-badge folder-badge-inline">{folderBadge}</div>}
        </section>

        <section className={`received-section ${files.length + receivedText.length > 0 ? 'has-items' : 'is-empty'}`}>
          {files.length + receivedText.length === 0 ? <div className="inbox-quiet"><span><Clipboard size={16} /> <strong>Inbox</strong><i /> Ready to receive files &amp; links</span><span className="inbox-ready-dot" /></div> : <><div className="section-heading received-heading"><div><span className="card-eyebrow">YOUR INBOX</span><h2>Received items</h2></div><div className="inbox-actions"><span className="received-count">{files.length + receivedText.length} received</span>{files.length + receivedText.length > 1 && <button className="zip-button" onClick={downloadAll}><FileArchive size={17} /> Download All (.zip)</button>}</div></div>
          {files.length > 0 && <div className="received-list">{files.map((file) => <article className="received-file" key={file.id}><div className="file-preview">{file.type.startsWith('image/') ? <img src={file.url} alt={file.name} /> : file.type.startsWith('text/') ? <FileText size={24} /> : <FileImage size={24} />}</div><div className="file-info"><strong>{file.name.split(/[\\/]/).pop()}</strong><span>{formatBytes(file.size)} <i /> Verified transfer</span></div><a className="download-button" href={file.url} download={file.name.split(/[\\/]/).pop()}><Download size={17} /> Download</a></article>)}</div>}
          {receivedText.length > 0 && <div className="received-texts"><div className="received-text-heading"><Clipboard size={17} /> Received text &amp; links</div>{receivedText.map((text, index) => <div className="text-payload" key={`${index}-${text.slice(0, 16)}`}><pre>{text}</pre><div className="snippet-actions"><button onClick={() => void copyText(text).catch((error: unknown) => setFault(error instanceof Error ? error.message : String(error)))}><Copy size={15} /> Copy</button><button onClick={() => downloadSnippet(text, index)}><Download size={15} /> Download</button></div></div>)}</div>}</>}
        </section>

        {fault && <div className="fault-banner"><X size={17} /><div><strong>Connection notice</strong><span>{fault}</span></div><button onClick={() => setFault('')} aria-label="Dismiss notice"><X size={16} /></button></div>}
        <footer className="footer"><span className="footer-brand"><span className="brand-mark tiny"><i /><i /><i /></span> ghostbeam</span><span>Private by design. Direct by default.</span><span><span className="footer-dot" /> Peer-to-peer · WebRTC</span></footer>
      </div>
      {simulator && !isSimulator && <aside className="simulator-dock"><div className="simulator-title"><span><span className="status-dot" /> Demo receiver</span><button onClick={() => setSimulator(false)} aria-label="Close split-screen demo"><X size={17} /></button></div><iframe title="GHOSTBEAM simulated receiver" src={`?room=${encodeURIComponent(roomCode)}&sim=1`} /></aside>}
    </main>
  )
}

export default App
