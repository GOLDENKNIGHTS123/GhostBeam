import Peer, { type DataConnection } from 'peerjs'
import { decryptBytes, decryptText, deriveRoomKey, encryptBytes, encryptText } from './crypto'

const CHUNK_SIZE = 32 * 1024
const HIGH_WATER = 256 * 1024
const LOW_WATER = 128 * 1024

export type LinkState = 'standby' | 'handshaking' | 'locked' | 'fault'
export type ReceivedFile = { id: string; name: string; size: number; type: string; blob: Blob; url: string }
export type EngineMetrics = { speed: number; chunks: number; latency: number; progress: number }
export type EngineEvents = {
  onState: (state: LinkState, detail?: string) => void
  onMetrics: (metrics: EngineMetrics) => void
  onFile: (file: ReceivedFile) => void
  onText: (text: string) => void
  onPeer: (peerId: string) => void
  onFault: (message: string) => void
  onTransferComplete: () => void
  onLockRequired: (required: boolean, encrypted?: boolean) => void
}

type WireMessage =
  | { type: 'file-start'; id: string; name: string; size: number; mime: string; chunks: number }
  | { type: 'text'; text?: string; payload?: string; encrypted?: boolean }
  | { type: 'ping'; sentAt: number }
  | { type: 'pong'; sentAt: number }
  | { type: 'file-received'; id: string }
  | { type: 'TRANSFER_CANCELLED'; fileId: string }
  | { type: 'lock-open' }
  | { type: 'lock-required' }
  | { type: 'lock-challenge'; payload: string }
  | { type: 'lock-proof'; payload: string }
  | { type: 'lock-accepted' }

type FileChunkPacket = { type: 'FILE_CHUNK'; fileId: string; index: number; totalChunks: number; buffer: ArrayBuffer | Uint8Array; encrypted?: boolean }

type DiskWritable = { write(data: ArrayBuffer): Promise<void>; close(): Promise<void>; abort(): Promise<void> }
type DiskFileHandle = { createWritable(): Promise<DiskWritable>; getFile(): Promise<File> }
type DiskDirectory = { getFileHandle(name: string, options?: { create?: boolean }): Promise<DiskFileHandle>; removeEntry(name: string): Promise<void> }
type Incoming = { id: string; name: string; size: number; mime: string; expectedChunks: number; receivedChunks: Map<number, Uint8Array>; bytes: number; writable: DiskWritable | null; fileHandle: DiskFileHandle | null; directory: DiskDirectory | null; storageKey: string | null }

function randomPeerId() {
  return `GB-${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`
}

export class P2PEngine {
  private peer: Peer
  private connections = new Map<string, DataConnection>()
  private incoming = new Map<string, Incoming>()
  private receiveQueues = new Map<string, Promise<void>>()
  private pendingAcks = new Map<string, { resolve: () => void; reject: (error: Error) => void; timer: number }>()
  private cancelledTransfers = new Set<string>()
  private cancellationWaiters = new Map<string, Set<() => void>>()
  private activeTransferId: string | null = null
  private diskFiles = new Map<string, { directory: DiskDirectory; storageKey: string }>()
  private events: EngineEvents
  private destroyed = false
  private lastBytesAt = 0
  private bytesSinceTick = 0
  private chunksSent = 0
  private currentSpeed = 0
  private pingTimer = 0
  private reconnectTimer = 0
  private reconnectAttempt = 0
  private joinRoom: boolean
  private roomIdForKey: string
  private roomLocked = false
  private roomKey: CryptoKey | null = null
  private pendingChallenge: { payload: string } | null = null
  private verifiedPeers = new Set<string>()

  constructor(roomId: string, joinRoom: boolean, events: EngineEvents, lock?: { enabled: boolean; pin: string }) {
    this.events = events
    this.joinRoom = joinRoom
    this.roomIdForKey = roomId
    this.roomLocked = !joinRoom && Boolean(lock?.enabled)
    if (this.roomLocked && lock) void deriveRoomKey(roomId, lock.pin).then((key) => { this.roomKey = key }).catch((error: unknown) => this.events.onFault(error instanceof Error ? error.message : String(error)))
    this.peer = new Peer(joinRoom ? randomPeerId() : roomId, {
      config: {
        iceServers: [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: 'stun:stun1.l.google.com:19302' },
          { urls: 'stun:stun.cloudflare.com:3478' },
          { urls: 'stun:global.stun.twilio.com:3478' },
        ],
      },
      debug: 1,
    })
    this.peer.on('open', (id) => {
      if (this.destroyed) return
      this.reconnectAttempt = 0
      if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer)
      this.reconnectTimer = 0
      this.events.onPeer(id)
      if (joinRoom) this.connect(roomId)
      else this.events.onState('standby')
    })
    this.peer.on('connection', (connection) => this.attach(connection))
    this.peer.on('error', (error) => {
      const message = `${error.type}: ${error.message}`
      if (error.type === 'unavailable-id') this.events.onFault(`Room ID collision (${message}). Generate a fresh BEAM code.`)
      else this.events.onFault(message)
      this.events.onState('fault', message)
    })
    this.peer.on('disconnected', () => {
      if (!this.destroyed) this.scheduleReconnect()
    })
    this.pingTimer = window.setInterval(() => this.ping(), 2500)
  }

  private scheduleReconnect() {
    if (this.destroyed || this.reconnectTimer) return
    const delay = Math.min(30_000, 1_000 * (2 ** this.reconnectAttempt))
    this.reconnectAttempt += 1
    const message = `PeerJS signaling disconnected. Reconnecting in ${Math.ceil(delay / 1000)}s (attempt ${this.reconnectAttempt}).`
    this.events.onState('handshaking', message)
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = 0
      if (this.destroyed) return
      try {
        this.peer.reconnect()
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        this.events.onFault(`PeerJS reconnect failed: ${reason}`)
        this.scheduleReconnect()
      }
    }, delay)
  }

  connect(room: string) {
    const target = room.trim().toUpperCase().startsWith('BEAM-') ? room.trim().toUpperCase() : `BEAM-${room.trim().toUpperCase()}`
    if (target === this.peer.id) {
      this.events.onFault('Self-connection blocked: this device is already hosting that room.')
      return
    }
    if (this.connections.has(target)) return
    if (!this.joinRoom) {
      // A manual room-code join turns this tab into the joining peer for key derivation and lock negotiation.
      this.joinRoom = true
      this.roomIdForKey = target
      this.roomLocked = false
      this.roomKey = null
      this.pendingChallenge = null
      this.verifiedPeers.clear()
    }
    this.events.onState('handshaking')
    try {
      // PeerJS maps reliable=true to an ordered RTCDataChannel; keep binary
      // serialization so chunk payloads remain ArrayBuffers across browsers.
      this.attach(this.peer.connect(target, { reliable: true, serialization: 'binary' }))
    } catch (error) {
      const message = `Connection request failed: ${error instanceof Error ? error.message : String(error)}`
      this.events.onFault(message)
      this.events.onState('fault', message)
    }
  }

  private attach(connection: DataConnection) {
    if (this.destroyed || connection.peer === this.peer.id) { connection.close(); return }
    this.connections.set(connection.peer, connection)
    connection.on('open', () => {
      if (this.destroyed) return
      this.events.onPeer(connection.peer)
      if (!this.joinRoom && this.roomLocked) {
        this.events.onState('handshaking')
        connection.send({ type: 'lock-required' } satisfies WireMessage)
        void this.sendLockChallenge(connection)
      } else if (!this.joinRoom) {
        this.verifiedPeers.add(connection.peer)
        connection.send({ type: 'lock-open' } satisfies WireMessage)
        this.events.onState('locked')
        this.ping()
      } else {
        this.events.onState('handshaking')
      }
    })
    connection.on('data', (data) => {
      const previous = this.receiveQueues.get(connection.peer) ?? Promise.resolve()
      const next = previous.then(() => this.receive(data, connection)).catch(async (error: unknown) => {
        if (this.destroyed) return
        const transfer = this.incoming.get(connection.peer)
        if (transfer) {
          this.incoming.delete(connection.peer)
          await transfer.writable?.abort().catch(() => undefined)
          if (transfer.directory && transfer.storageKey) await transfer.directory.removeEntry(transfer.storageKey).catch(() => undefined)
        }
        this.events.onFault(`Receive pipeline failed: ${error instanceof Error ? error.message : String(error)}`)
      })
      this.receiveQueues.set(connection.peer, next)
    })
    connection.on('error', (error) => this.events.onFault(`Data channel error: ${error.message}`))
    connection.on('close', () => {
      this.connections.delete(connection.peer)
      for (const [key, pending] of this.pendingAcks) {
        if (!key.startsWith(`${connection.peer}:`)) continue
        window.clearTimeout(pending.timer)
        pending.reject(new Error('Connection closed before the receiver confirmed delivery.'))
        this.pendingAcks.delete(key)
      }
      const pending = this.receiveQueues.get(connection.peer) ?? Promise.resolve()
      void pending.finally(() => {
        const transfer = this.incoming.get(connection.peer)
        if (transfer) {
          this.incoming.delete(connection.peer)
          void transfer.writable?.abort().catch(() => undefined)
          if (transfer.directory && transfer.storageKey) void transfer.directory.removeEntry(transfer.storageKey).catch(() => undefined)
          this.events.onFault(`Connection closed before ${transfer.name} finished (${transfer.bytes}/${transfer.size} bytes received).`)
        }
        this.receiveQueues.delete(connection.peer)
      })
      if (this.connections.size === 0) this.events.onState('standby')
    })
  }

  private async sendLockChallenge(connection: DataConnection) {
    const started = performance.now()
    while (!this.roomKey && performance.now() - started < 15_000) await new Promise((resolve) => window.setTimeout(resolve, 40))
    if (!this.roomKey || !connection.open) {
      this.events.onFault('Room encryption could not initialize. Re-enter the room PIN and reconnect.')
      return
    }
    const payload = await encryptText(this.roomKey, 'GHOSTBEAM-ROOM-UNLOCK-V1')
    connection.send({ type: 'lock-challenge', payload } satisfies WireMessage)
  }

  async unlock(pin: string) {
    if (!this.pendingChallenge) throw new Error('The room has not requested a PIN yet.')
    const key = await deriveRoomKey(this.roomIdForKey, pin)
    const proof = await decryptText(key, this.pendingChallenge.payload).catch(() => '')
    if (proof !== 'GHOSTBEAM-ROOM-UNLOCK-V1') throw new Error('Incorrect Room PIN')
    this.roomKey = key
    for (const connection of this.connections.values()) {
      if (!connection.open) continue
      const payload = await encryptText(key, 'GHOSTBEAM-UNLOCK-OK')
      connection.send({ type: 'lock-proof', payload } satisfies WireMessage)
    }
  }

  async configureRoomLock(enabled: boolean, pin: string) {
    if (this.joinRoom) return
    if (enabled) {
      const key = await deriveRoomKey(this.roomIdForKey, pin)
      this.roomKey = key
      this.roomLocked = true
      for (const connection of this.connections.values()) {
        if (!connection.open) continue
        this.verifiedPeers.delete(connection.peer)
        connection.send({ type: 'lock-required' } satisfies WireMessage)
        void this.sendLockChallenge(connection)
      }
    } else {
      this.roomLocked = false
      this.roomKey = null
      for (const connection of this.connections.values()) {
        if (!connection.open) continue
        this.verifiedPeers.add(connection.peer)
        connection.send({ type: 'lock-open' } satisfies WireMessage)
      }
    }
  }

  private async receive(data: unknown, connection: DataConnection) {
    if (this.destroyed) return
    if (data && typeof data === 'object' && 'type' in data) {
      const handshake = data as WireMessage
      if (handshake.type === 'lock-open') {
        this.roomLocked = false
        this.roomKey = null
        this.pendingChallenge = null
        this.verifiedPeers.add(connection.peer)
        this.events.onLockRequired(false, false)
        this.events.onState('locked')
        this.ping()
        return
      }
      if (handshake.type === 'lock-required') {
        this.roomLocked = true
        this.verifiedPeers.delete(connection.peer)
        this.pendingChallenge = null
        this.events.onState('handshaking')
        return
      }
      if (handshake.type === 'lock-challenge') {
        this.pendingChallenge = { payload: handshake.payload }
        this.events.onLockRequired(true)
        return
      }
      if (handshake.type === 'lock-proof') {
        if (!this.roomKey) throw new Error('Room encryption key is unavailable on the host.')
        const proof = await decryptText(this.roomKey, handshake.payload).catch(() => '')
        if (proof !== 'GHOSTBEAM-UNLOCK-OK') throw new Error('Room PIN verification failed.')
        this.verifiedPeers.add(connection.peer)
        connection.send({ type: 'lock-accepted' } satisfies WireMessage)
        this.events.onLockRequired(false, true)
        this.events.onState('locked')
        this.ping()
        return
      }
      if (handshake.type === 'lock-accepted') {
        this.verifiedPeers.add(connection.peer)
        this.events.onLockRequired(false, true)
        this.events.onState('locked')
        this.ping()
        return
      }
    }
    if (this.roomLocked && !this.verifiedPeers.has(connection.peer)) return
    if (data && typeof data === 'object' && 'type' in data && (data as { type?: unknown }).type === 'FILE_CHUNK') {
      const packet = data as FileChunkPacket
      const transfer = this.incoming.get(connection.peer)
      if (!transfer || transfer.id !== packet.fileId || packet.totalChunks !== transfer.expectedChunks || !Number.isInteger(packet.index) || packet.index < 0 || packet.index >= transfer.expectedChunks) {
        this.events.onFault(`Invalid or unexpected file chunk received from ${connection.peer}.`)
        return
      }
      const raw = packet.buffer
      let chunk = raw instanceof ArrayBuffer
        ? new Uint8Array(raw.slice(0))
        : raw instanceof Uint8Array
          ? new Uint8Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength))
          : null
      if (!chunk || chunk.byteLength === 0) {
        this.events.onFault(`Empty or invalid binary chunk rejected for ${transfer.name}.`)
        return
      }
      if (packet.encrypted) {
        if (!this.roomKey) throw new Error('Encrypted file chunk arrived without an active room key.')
        chunk = new Uint8Array(await decryptBytes(this.roomKey, chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength) as ArrayBuffer))
      }
      if (transfer.receivedChunks.has(packet.index)) return
      transfer.receivedChunks.set(packet.index, chunk)
      transfer.bytes += chunk.byteLength
      this.bytesSinceTick += chunk.byteLength
      this.events.onMetrics({ speed: this.currentSpeed, chunks: this.chunksSent, latency: 0, progress: Math.min(100, (transfer.bytes / transfer.size) * 100) })
      if (transfer.bytes > transfer.size) {
        this.incoming.delete(connection.peer)
        await transfer.writable?.abort().catch(() => undefined)
        if (transfer.directory && transfer.storageKey) await transfer.directory.removeEntry(transfer.storageKey).catch(() => undefined)
        this.events.onFault(`Transfer ${transfer.name} rejected: received more bytes than its manifest.`)
        return
      }
      // The indexed chunk set is the completion signal. Never depend on a separate FILE_COMPLETE packet.
      if (transfer.receivedChunks.size === transfer.expectedChunks) await this.assembleReceivedFile(connection, transfer)
      return
    }
    if (!data || typeof data !== 'object' || !('type' in data)) return
    const message = data as WireMessage
    if (message.type === 'text') {
      if (message.encrypted) {
        if (!this.roomKey || !message.payload) throw new Error('Encrypted text arrived without an active room key.')
        this.events.onText(await decryptText(this.roomKey, message.payload))
      } else if (message.text) this.events.onText(message.text)
    }
    if (message.type === 'file-received') {
      const key = `${connection.peer}:${message.id}`
      const pending = this.pendingAcks.get(key)
      if (pending) {
        window.clearTimeout(pending.timer)
        this.pendingAcks.delete(key)
        pending.resolve()
      }
    }
    if (message.type === 'TRANSFER_CANCELLED') {
      const transfer = this.incoming.get(connection.peer)
      if (transfer && transfer.id === message.fileId) {
        this.incoming.delete(connection.peer)
        await transfer.writable?.abort().catch(() => undefined)
        if (transfer.directory && transfer.storageKey) await transfer.directory.removeEntry(transfer.storageKey).catch(() => undefined)
        transfer.receivedChunks.clear()
      }
    }
    if (message.type === 'ping') connection.send({ type: 'pong', sentAt: message.sentAt } satisfies WireMessage)
    if (message.type === 'pong') {
      const latency = Math.max(0, Date.now() - message.sentAt)
      this.events.onMetrics({ speed: this.currentSpeed, chunks: this.chunksSent, latency, progress: 0 })
    }
    if (message.type === 'file-start') {
      if (message.size <= 0 || message.chunks <= 0 || !Number.isInteger(message.chunks)) {
        this.events.onFault(`Invalid file manifest rejected for ${message.name}: size and chunk count must be greater than zero.`)
        return
      }
      let directory: DiskDirectory | null = null
      let fileHandle: DiskFileHandle | null = null
      let writable: DiskWritable | null = null
      let storageKey: string | null = null
      const previousTransfer = this.incoming.get(connection.peer)
      if (previousTransfer) {
        await previousTransfer.writable?.abort().catch(() => undefined)
        if (previousTransfer.directory && previousTransfer.storageKey) await previousTransfer.directory.removeEntry(previousTransfer.storageKey).catch(() => undefined)
        this.events.onFault(`Previous inbound transfer was incomplete and has been discarded: ${previousTransfer.name}.`)
      }
      try {
        const storage = navigator.storage as StorageManager & { getDirectory?: () => Promise<DiskDirectory> }
        if (storage.getDirectory) {
          directory = await storage.getDirectory()
          storageKey = `ghostbeam-${message.id}.bin`
          fileHandle = await directory.getFileHandle(storageKey, { create: true })
          writable = await fileHandle.createWritable()
        }
      } catch {
        if (directory && storageKey) await directory.removeEntry(storageKey).catch(() => undefined)
        directory = null
        fileHandle = null
        writable = null
        storageKey = null
      }
      if (!writable && message.size > 256 * 1024 * 1024) {
        this.events.onFault(`Large receive blocked: browser disk streaming is unavailable, and ${message.name} exceeds the 256 MB safe memory-fallback limit.`)
        return
      }
      this.incoming.set(connection.peer, { id: message.id, name: message.name, size: message.size, mime: message.mime, expectedChunks: message.chunks, receivedChunks: new Map(), bytes: 0, writable, fileHandle, directory, storageKey })
    }
  }

  private async assembleReceivedFile(connection: DataConnection, transfer: Incoming) {
    const peerId = connection.peer
    if (this.incoming.get(peerId) !== transfer) return
    if (transfer.bytes !== transfer.size || transfer.receivedChunks.size !== transfer.expectedChunks) {
      this.incoming.delete(peerId)
      await transfer.writable?.abort().catch(() => undefined)
      if (transfer.directory && transfer.storageKey) await transfer.directory.removeEntry(transfer.storageKey).catch(() => undefined)
      this.events.onFault(`Incomplete transfer rejected: ${transfer.name} (${transfer.bytes}/${transfer.size} bytes, ${transfer.receivedChunks.size}/${transfer.expectedChunks} chunks).`)
      return
    }
    const ordered: Uint8Array[] = []
    for (let index = 0; index < transfer.expectedChunks; index += 1) {
      const chunk = transfer.receivedChunks.get(index)
      if (!chunk) return
      ordered.push(chunk)
    }
    this.incoming.delete(peerId)
    let blob: Blob
    if (transfer.writable && transfer.fileHandle && transfer.directory && transfer.storageKey) {
      try {
        for (const chunk of ordered) await transfer.writable.write(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength) as ArrayBuffer)
        await transfer.writable.close()
        const diskFile = await transfer.fileHandle.getFile()
        if (diskFile.size !== transfer.size) throw new Error(`Disk-spooled file failed final size verification (${diskFile.size}/${transfer.size} bytes).`)
        blob = diskFile
        this.diskFiles.set(transfer.id, { directory: transfer.directory, storageKey: transfer.storageKey })
      } catch (error) {
        await transfer.writable.abort().catch(() => undefined)
        await transfer.directory.removeEntry(transfer.storageKey).catch(() => undefined)
        this.events.onFault(`Could not finalize ${transfer.name}: ${error instanceof Error ? error.message : String(error)}`)
        return
      }
    } else {
      blob = new Blob(ordered.map((chunk) => chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength) as ArrayBuffer), { type: transfer.mime || 'application/octet-stream' })
    }
    transfer.receivedChunks.clear()
    this.events.onFile({ id: transfer.id, name: transfer.name, size: transfer.size, type: transfer.mime, blob, url: URL.createObjectURL(blob) })
    connection.send({ type: 'file-received', id: transfer.id } satisfies WireMessage)
    this.events.onTransferComplete()
  }

  private async waitForBackpressure(connection: DataConnection, transferId: string) {
    const channel = connection.dataChannel
    if (!channel || channel.readyState !== 'open' || channel.bufferedAmount <= HIGH_WATER) return
    channel.bufferedAmountLowThreshold = LOW_WATER
    await new Promise<void>((resolve, reject) => {
      const onLow = () => { cleanup(); resolve() }
      const onClose = () => { cleanup(); reject(new Error('Data channel closed while waiting for backpressure.')) }
      const onCancel = () => { cleanup(); reject(new DOMException('Transfer cancelled', 'AbortError')) }
      const cleanup = () => {
        channel.removeEventListener('bufferedamountlow', onLow)
        channel.removeEventListener('close', onClose)
        const waiters = this.cancellationWaiters.get(transferId)
        waiters?.delete(onCancel)
        if (waiters?.size === 0) this.cancellationWaiters.delete(transferId)
      }
      const waiters = this.cancellationWaiters.get(transferId) ?? new Set<() => void>()
      waiters.add(onCancel)
      this.cancellationWaiters.set(transferId, waiters)
      channel.addEventListener('bufferedamountlow', onLow, { once: true })
      channel.addEventListener('close', onClose, { once: true })
      if (this.cancelledTransfers.has(transferId)) onCancel()
      if (channel.bufferedAmount <= LOW_WATER) onLow()
    })
  }

  async sendFiles(files: File[]) {
    const peers = [...this.connections.values()].filter((connection) => connection.open && this.verifiedPeers.has(connection.peer))
    if (!peers.length) throw new Error('No P2P receiver is connected. Join a BEAM room first.')
    let completedFiles = 0
    for (const file of files) {
      if (!file.size) { this.events.onFault(`Empty file skipped: ${file.name}`); continue }
      const id = crypto.randomUUID()
      this.activeTransferId = id
      this.cancelledTransfers.delete(id)
      const chunks = Math.ceil(file.size / CHUNK_SIZE)
      for (const connection of peers) {
        const ackKey = `${connection.peer}:${id}`
        let resolveAck!: () => void
        let rejectAck!: (error: Error) => void
        const acknowledgement = new Promise<void>((resolve, reject) => { resolveAck = resolve; rejectAck = reject })
        void acknowledgement.catch(() => undefined)
        const timer = window.setTimeout(() => {
          this.pendingAcks.delete(ackKey)
          rejectAck(new Error(`Timed out waiting for ${file.name} to be assembled and confirmed by the receiver.`))
        }, 60 * 60 * 1000)
        this.pendingAcks.set(ackKey, { resolve: resolveAck, reject: rejectAck, timer })
        try {
          connection.send({ type: 'file-start', id, name: file.webkitRelativePath || file.name, size: file.size, mime: file.type, chunks } satisfies WireMessage)
          for (let offset = 0, index = 0; offset < file.size; offset += CHUNK_SIZE, index += 1) {
            if (this.cancelledTransfers.has(id)) throw new DOMException('Transfer cancelled', 'AbortError')
            await this.waitForBackpressure(connection, id)
            if (this.cancelledTransfers.has(id)) throw new DOMException('Transfer cancelled', 'AbortError')
            const buffer = await file.slice(offset, Math.min(offset + CHUNK_SIZE, file.size)).arrayBuffer()
            if (this.cancelledTransfers.has(id)) throw new DOMException('Transfer cancelled', 'AbortError')
            if (!buffer.byteLength) throw new Error(`Empty chunk detected in ${file.name} at byte ${offset}.`)
            if (this.roomLocked) {
              if (!this.roomKey) throw new Error('Room encryption is not ready. Unlock the room before sending.')
              const encrypted = await encryptBytes(this.roomKey, buffer)
              connection.send({ type: 'FILE_CHUNK', fileId: id, index, totalChunks: chunks, buffer: encrypted, encrypted: true } satisfies FileChunkPacket)
            } else {
              connection.send({ type: 'FILE_CHUNK', fileId: id, index, totalChunks: chunks, buffer } satisfies FileChunkPacket)
            }
            this.chunksSent += 1
            this.bytesSinceTick += buffer.byteLength
            const progress = Math.min(100, ((offset + buffer.byteLength) / file.size) * 100)
            this.events.onMetrics({ speed: 0, chunks: this.chunksSent, latency: 0, progress })
          }
          // This ACK is sent only after the receiver has assembled and verified every chunk.
          await acknowledgement
        } finally {
          const pending = this.pendingAcks.get(ackKey)
          if (pending) window.clearTimeout(pending.timer)
          this.pendingAcks.delete(ackKey)
          if (this.cancelledTransfers.has(id)) this.activeTransferId = null
        }
      }
      this.activeTransferId = null
      completedFiles += 1
    }
    if (completedFiles > 0) this.events.onTransferComplete()
  }

  cancelTransfer() {
    const fileId = this.activeTransferId
    if (!fileId) return
    this.cancelledTransfers.add(fileId)
    this.cancellationWaiters.get(fileId)?.forEach((wake) => wake())
    for (const connection of this.connections.values()) {
      if (!connection.open) continue
      try { connection.send({ type: 'TRANSFER_CANCELLED', fileId } satisfies WireMessage) } catch { /* Closing channels are already unable to receive cancellation. */ }
      const pending = this.pendingAcks.get(`${connection.peer}:${fileId}`)
      if (pending) {
        window.clearTimeout(pending.timer)
        this.pendingAcks.delete(`${connection.peer}:${fileId}`)
        pending.reject(new DOMException('Transfer cancelled', 'AbortError'))
      }
    }
  }

  async sendText(text: string) {
    const value = text.trim()
    if (!value) return
    const peers = [...this.connections.values()].filter((connection) => connection.open && this.verifiedPeers.has(connection.peer))
    if (!peers.length) throw new Error('No P2P receiver is connected.')
    if (this.roomLocked) {
      if (!this.roomKey) throw new Error('Unlock the room before sending text.')
      const payload = await encryptText(this.roomKey, value)
      peers.forEach((connection) => connection.send({ type: 'text', payload, encrypted: true } satisfies WireMessage))
    } else {
      peers.forEach((connection) => connection.send({ type: 'text', text: value } satisfies WireMessage))
    }
  }

  private ping() {
    const now = Date.now()
    const speed = this.lastBytesAt ? (this.bytesSinceTick / 1024 / 1024) / ((now - this.lastBytesAt) / 1000) : 0
    this.currentSpeed = speed
    this.lastBytesAt = now
    this.bytesSinceTick = 0
    const connection = [...this.connections.values()].find((item) => item.open && this.verifiedPeers.has(item.peer))
    if (connection) connection.send({ type: 'ping', sentAt: now } satisfies WireMessage)
    this.events.onMetrics({ speed, chunks: this.chunksSent, latency: 0, progress: 0 })
  }

  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    window.clearInterval(this.pingTimer)
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer)
    this.reconnectTimer = 0
    this.connections.forEach((connection) => connection.close())
    this.connections.clear()
    this.pendingAcks.forEach((pending) => { window.clearTimeout(pending.timer); pending.reject(new Error('GhostBeam session closed before delivery was confirmed.')) })
    this.pendingAcks.clear()
    this.peer.destroy()
    this.incoming.forEach((transfer) => {
      void transfer.writable?.abort().catch(() => undefined)
      if (transfer.directory && transfer.storageKey) void transfer.directory.removeEntry(transfer.storageKey).catch(() => undefined)
    })
    this.diskFiles.forEach(({ directory, storageKey }) => { void directory.removeEntry(storageKey).catch(() => undefined) })
    this.diskFiles.clear()
    this.incoming.clear()
    this.receiveQueues.clear()
  }
}

type SharedSession = { engine: P2PEngine; disposeTimer: number | null }
const sharedSessions = new Map<string, SharedSession>()

/** Reuses the same peer during React StrictMode's immediate setup/cleanup/setup cycle. */
export function acquireP2PEngine(roomId: string, joinRoom: boolean, events: EngineEvents, lock?: { enabled: boolean; pin: string }) {
  const key = `${joinRoom ? 'join' : 'host'}:${roomId}`
  let session = sharedSessions.get(key)
  if (session?.disposeTimer !== null && session?.disposeTimer !== undefined) {
    window.clearTimeout(session.disposeTimer)
    session.disposeTimer = null
  }
  if (!session) {
    session = { engine: new P2PEngine(roomId, joinRoom, events, lock), disposeTimer: null }
    sharedSessions.set(key, session)
  }
  const engine = session.engine
  return {
    engine,
    release: () => {
      const current = sharedSessions.get(key)
      if (!current || current.engine !== engine || current.disposeTimer !== null) return
      current.disposeTimer = window.setTimeout(() => {
        if (sharedSessions.get(key) !== current) return
        current.engine.destroy()
        sharedSessions.delete(key)
      }, 0)
    },
  }
}
