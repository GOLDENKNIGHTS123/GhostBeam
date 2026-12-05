const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** Derive a room-scoped AES-256-GCM key. The PIN is never sent to another peer. */
export async function deriveRoomKey(roomCode: string, pin: string): Promise<CryptoKey> {
  if (!/^\d{4}$/.test(pin)) throw new Error('Room PIN must contain exactly four digits.')
  const material = await window.crypto.subtle.importKey('raw', encoder.encode(pin), 'PBKDF2', false, ['deriveKey'])
  return window.crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: encoder.encode(`ghostbeam-${roomCode}`), iterations: 100_000, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

/** Returns IV (12 bytes) followed by AES-GCM ciphertext and authentication tag. */
export async function encryptBytes(key: CryptoKey, data: ArrayBuffer): Promise<ArrayBuffer> {
  const iv = window.crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await window.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data)
  const payload = new Uint8Array(iv.byteLength + ciphertext.byteLength)
  payload.set(iv, 0)
  payload.set(new Uint8Array(ciphertext), iv.byteLength)
  return payload.buffer
}

export async function decryptBytes(key: CryptoKey, payload: ArrayBuffer): Promise<ArrayBuffer> {
  if (payload.byteLength < 28) throw new Error('Encrypted payload is incomplete.')
  const bytes = new Uint8Array(payload)
  const iv = bytes.slice(0, 12)
  const ciphertext = bytes.slice(12)
  try {
    return await window.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext)
  } catch {
    throw new Error('Incorrect Room PIN')
  }
}

export async function encryptText(key: CryptoKey, text: string): Promise<string> {
  const encrypted = await encryptBytes(key, encoder.encode(text).buffer as ArrayBuffer)
  const bytes = new Uint8Array(encrypted)
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length)))
  }
  return btoa(binary)
}

export async function decryptText(key: CryptoKey, base64Payload: string): Promise<string> {
  let binary: string
  try { binary = atob(base64Payload) } catch { throw new Error('Encrypted text payload is invalid.') }
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0))
  return decoder.decode(await decryptBytes(key, bytes.buffer))
}
