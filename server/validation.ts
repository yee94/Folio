import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import type { BlockKind, SpaceMode, SpaceStatus } from './types'

const SPACE_ID_RE = /^[A-Za-z0-9_-]{1,96}$/
const TENANT_ID_RE = /^[A-Za-z0-9_.-]{1,96}$/
const HEX_64_RE = /^[a-f0-9]{64}$/
const REQUEST_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/

export function isValidSpaceId(value: unknown): value is string {
  return typeof value === 'string' && SPACE_ID_RE.test(value)
}

export function isValidTenantId(value: unknown): value is string {
  return typeof value === 'string' && TENANT_ID_RE.test(value)
}

export function isValidHex64(value: unknown): value is string {
  return typeof value === 'string' && HEX_64_RE.test(value)
}

export function isValidMode(value: unknown): value is SpaceMode {
  return value === 'hosted' || value === 'journal' || value === 'peer'
}

export function isValidKind(value: unknown): value is BlockKind {
  return value === 'journal' || value === 'snapshot' || value === 'blob'
}

export function isValidStatus(value: unknown): value is SpaceStatus {
  return value === 'active' || value === 'suspended'
}

export function isSafeNonNegInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function isSafePosInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex')
}

export function timingSafeHexEqual(a: string, b: string): boolean {
  if (!isValidHex64(a) || !isValidHex64(b)) return false
  const bufA = Buffer.from(a, 'hex')
  const bufB = Buffer.from(b, 'hex')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export function extractBearerToken(header: string | null): string | null {
  if (!header) return null
  const idx = header.indexOf(' ')
  if (idx <= 0) return null
  const scheme = header.slice(0, idx)
  if (scheme.toLowerCase() !== 'bearer') return null
  const token = header.slice(idx + 1).trim()
  if (!token || token.includes(' ') || token.includes('\n') || token.includes('\r')) return null
  return token
}

export function sanitizeRequestId(header: string | null): string {
  if (header && REQUEST_ID_RE.test(header)) return header
  return randomUUID()
}

export function isModeKindAllowed(mode: SpaceMode, kind: BlockKind): boolean {
  if (mode === 'hosted') return true
  if (mode === 'journal') return kind === 'journal'
  return false
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + canonicalJson(v)).join(',') + '}'
}
