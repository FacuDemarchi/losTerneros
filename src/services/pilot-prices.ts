import type { Category, ClosedTicket } from '../types'

export interface PilotCatalog {
  store: string
  pid?: number
  categories: Category[]
}

export type LocalTender = 'cash' | 'card'
export type LocalTicketDraft = Pick<ClosedTicket, 'id' | 'items'> & { tender: LocalTender }
export type LocalTicket = ClosedTicket & { store: string; tender?: LocalTender }

export const localTenderLabels: Record<LocalTender, string> = { cash: 'Efectivo', card: 'Tarjeta' }

const request = (path: string, init?: RequestInit) => fetch(`/__caja/${path}`, {
  cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(3000), ...init,
})

export async function readPilotCatalog(local = false): Promise<PilotCatalog | null> {
  const response = await request('catalog')
  if (local && response.status === 404) return null
  if (!response.ok) throw new Error('Catálogo de Rust no confirmado')
  const data: PilotCatalog = await response.json()
  if (!data.store || (!local && !Number.isSafeInteger(data.pid)) || !Array.isArray(data.categories)) {
    throw new Error('Catálogo de Rust no confirmado')
  }
  return data
}

export async function saveLocalTicket(store: string, { id, items, tender }: LocalTicketDraft) {
  const response = await request('close', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, store, items, tender }),
  })
  if (!response.ok) throw new Error('Ticket no confirmado')
  const ticket: LocalTicket = await response.json()
  if (ticket.id !== id || ticket.store !== store || ticket.tender !== tender) throw new Error('Ticket no confirmado')
}

export async function readLocalHistory(): Promise<LocalTicket[]> {
  const response = await request('history')
  if (!response.ok) throw new Error('Historial no confirmado')
  return response.json()
}
