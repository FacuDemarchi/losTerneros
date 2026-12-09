import { useCallback, useMemo, useRef, useState, useEffect } from 'react'
import { useLocalStorage } from '../hooks/useLocalStorage'
import { BottomControls } from '../components/BottomControls'
import { CategoryStrip } from '../components/CategoryStrip'
import { ProductsGrid } from '../components/ProductsGrid'
import { TicketPanel } from '../components/TicketPanel'
import { HistoryModal } from '../components/HistoryModal'
import { WeightInputModal } from '../components/WeightInputModal'
import type { TicketItem, Product, ClosedTicket, Category, Client } from '../types'
import { api } from '../services/api'
import { localTenderLabels, readPilotCatalog, readLocalHistory, saveLocalTicket,
  type LocalTender, type LocalTicket, type LocalTicketDraft, type PilotCatalog } from '../services/pilot-prices'
import { formatMoney } from '../utils/format'
import '../App.css'

interface POSPageProps {
  categories: Category[]
  isOffline?: boolean
}

export function POSPage(props: POSPageProps) {
  const [ticketItems, setTicketItems] = useLocalStorage<TicketItem[]>('pos-current-ticket', [])
  const [closedTickets, setClosedTickets] = useLocalStorage<ClosedTicket[]>('pos-closed-tickets', [])
  return <Cashier {...props} {...{ ticketItems, setTicketItems, closedTickets }} recordTicket={ticket => {
    setClosedTickets(prev => [ticket, ...prev])
    setTicketItems([])
    api.saveSale(ticket)
  }} />
}

type LocalOutcome = { phase: 'saving' | 'failed'; tender: LocalTender } | { phase: 'saved' } | null

export function PilotPOSPage({ local = false }: { local?: boolean }) {
  const [ticketItems, setTicketItems] = useState<TicketItem[]>([])
  const [catalog, setCatalog] = useState<PilotCatalog | null>(null)
  const [status, setStatus] = useState(local ? 'Cargando catálogo…' : 'Esperando catálogo de Rust…')
  const [outcome, setOutcome] = useState<LocalOutcome>(null)
  const [history, setHistory] = useState<LocalTicket[] | 'error' | null>(null)
  const store = useRef<string | null>(null)
  const pending = useRef<{ ticket: LocalTicketDraft; saving: boolean; saved: boolean } | null>(null)
  const refresh = useCallback(async () => {
    try {
      const current = await readPilotCatalog(local)
      if (!current) {
        setCatalog(null)
        setStatus('No hay catálogo local. Provisione catalog.json.')
        return null
      }
      if (local && store.current && current.store !== store.current) throw new Error('Local distinto')
      store.current = current.store
      setCatalog(current)
      setStatus(local ? '' : `Precios de Rust · Local ${current.store} · PID ${current.pid}`)
      return current
    } catch {
      if (local) setCatalog(null)
      setStatus(local ? 'No se pudo leer el catálogo local.'
        : 'Catálogo de Rust no confirmado. No se pueden agregar ítems.')
      return null
    }
  }, [local])
  useEffect(() => { void refresh() }, [refresh])

  async function recordLocalTicket(tender: LocalTender, items: TicketItem[]) {
    if (!store.current || pending.current?.saving || pending.current?.saved ||
      (pending.current && pending.current.ticket.tender !== tender)) return
    const draft = pending.current ??= { ticket: { id: crypto.randomUUID(), items, tender }, saving: false, saved: false }
    draft.saving = true
    setOutcome({ phase: 'saving', tender })
    try {
      await saveLocalTicket(store.current, draft.ticket)
      draft.saved = true
      setTicketItems([])
      setOutcome({ phase: 'saved' })
    } catch {
      setOutcome({ phase: 'failed', tender })
    } finally {
      draft.saving = false
    }
  }

  async function refreshHistory() {
    setHistory(null)
    try {
      const tickets = await readLocalHistory()
      setHistory(tickets.every(ticket => ticket.store === store.current) ? tickets : 'error')
    } catch {
      setHistory('error')
    }
  }

  return <Cashier categories={catalog?.categories ?? []} ticketItems={ticketItems}
    setTicketItems={local ? update => {
      if (pending.current && !pending.current.saved) return
      pending.current = null
      setOutcome(null)
      setTicketItems(update)
    } : setTicketItems}
    closedTickets={[]}
    pilot={{ status, refresh, unavailable: () => setStatus(local ? 'El producto no está disponible en el catálogo local.'
      : 'El producto no está disponible en el catálogo de Rust.'),
      local: local ? { outcome, history, refreshHistory, recordTicket: recordLocalTicket } : undefined }} />
}

interface CashierProps extends POSPageProps {
  ticketItems: TicketItem[]
  setTicketItems: (update: TicketItem[] | ((items: TicketItem[]) => TicketItem[])) => void
  closedTickets: ClosedTicket[]
  recordTicket?: (ticket: ClosedTicket) => void
  pilot?: {
    status: string
    refresh: () => Promise<PilotCatalog | null>
    unavailable: () => void
    local?: {
      outcome: LocalOutcome
      history: LocalTicket[] | 'error' | null
      refreshHistory: () => void
      recordTicket: (tender: LocalTender, items: TicketItem[]) => void
    }
  }
}

function Cashier({ categories, isOffline, ticketItems, setTicketItems, closedTickets, recordTicket, pilot }: CashierProps) {
  const isPilot = !!pilot
  const local = pilot?.local
  const outcome = local?.outcome
  const itemsLocked = outcome?.phase === 'saving' || outcome?.phase === 'failed'
  const visibleCategories = useMemo(
    () => categories.filter(c => !c.disabled).map(cat => ({
      ...cat,
      products: cat.products.filter(p => !p.disabled && (!isPilot || p.id !== 'tar-10'))
    })).filter(cat => cat.products.length > 0 || !cat.disabled), // Solo mostrar si tiene productos habilitados o es una categoría habilitada (ajustar según preferencia)
    [categories, isPilot]
  )

  const [selectedCategoryId, setSelectedCategoryId] = useState(visibleCategories[0]?.id)
  const [clients, setClients] = useState<Client[]>([])
  const [isHistoryOpen, setIsHistoryOpen] = useState(false)
  const [weighingProduct, setWeighingProduct] = useState<Product | null>(null)
  const pricingLine = useRef(false)
  const [localPricing, setLocalPricing] = useState(false)

  // El historial de ventas se mantiene puramente local en el dispositivo
  useEffect(() => {
    if (isPilot) return
    // Cargar clientes del backend al iniciar
    api.searchClients().then(data => {
        setClients(data || [])
    })
  }, [isPilot])

  const selectedCategory = useMemo(
    () => visibleCategories.find((c) => c.id === selectedCategoryId) ?? visibleCategories[0],
    [selectedCategoryId, visibleCategories],
  )

  const grandTotal = useMemo(
    () =>
      ticketItems.reduce(
        (sum, item) => sum + item.quantity * item.pricePerUnit,
        0,
      ),
    [ticketItems],
  )

  const totalQuantity = useMemo(
    () => ticketItems.reduce((sum, item) => sum + item.quantity, 0),
    [ticketItems],
  )

  function handleCategoryClick(categoryId: string) {
    setSelectedCategoryId(categoryId)
  }

  function recalculateSurcharge(items: TicketItem[]): TicketItem[] {
    const surchargeItem = items.find((i) => i.productId === 'tar-10')
    if (!surchargeItem) {
      return items
    }

    const subtotal = items.reduce((sum, item) => {
      if (item.productId === 'tar-10') return sum
      return sum + item.quantity * item.pricePerUnit
    }, 0)

    const surchargeAmount = subtotal * 0.1

    return items.map((item) =>
      item.productId === 'tar-10'
        ? { ...item, pricePerUnit: surchargeAmount, quantity: 1 }
        : item,
    )
  }

  async function quoteProduct(product: Product) {
    if (!pilot || pricingLine.current) return null
    pricingLine.current = true
    if (local) setLocalPricing(true)
    try {
      const catalog = await pilot.refresh()
      if (!catalog) return null
      const updated = catalog.categories.filter(c => !c.disabled).flatMap(c => c.products)
        .find(p => p.id === product.id && !p.disabled && p.unitType === product.unitType)
      if (updated && Number.isFinite(updated.pricePerUnit) && updated.pricePerUnit >= 0) return updated
      pilot.unavailable()
      return null
    } finally {
      pricingLine.current = false
      if (local) setLocalPricing(false)
    }
  }

  async function handleProductClick(product: Product) {
    if (itemsLocked || (isPilot && pricingLine.current)) return
    if (product.unitType === 'weight') {
        setWeighingProduct(product)
        return
    }
    if (pilot) {
      const quoted = await quoteProduct(product)
      if (!quoted) return
      product = quoted
    }

    setTicketItems((current) => {
      let nextItems = [...current]
      const existing = nextItems.find((item) => item.productId === product.id)

      if (existing) {
        if (product.id === 'tar-10') {
             return recalculateSurcharge(nextItems)
        }
        nextItems = nextItems.map((item) =>
          item.productId === product.id
            ? { ...item, quantity: item.quantity + 1 }
            : item,
        )
      } else {
        const nextItem: TicketItem = {
          productId: product.id,
          externalId: product.externalId,
          name: product.name,
          quantity: 1,
          pricePerUnit: product.pricePerUnit,
          unitType: product.unitType,
        }
        nextItems.push(nextItem)
      }

      return recalculateSurcharge(nextItems)
    })
  }

  async function handleWeightConfirm(weight: number) {
      let product = weighingProduct
      if (!product || itemsLocked) return
      if (pilot) {
        if (pricingLine.current || !Number.isFinite(weight) || weight <= 0) return
        setWeighingProduct(null)
        const quoted = await quoteProduct(product)
        if (!quoted) return
        product = quoted
      }
      const priced = product
      setTicketItems((current) => {
        let nextItems = [...current]
        const existing = nextItems.find((item) => item.productId === priced.id)

        if (existing) {
             nextItems = nextItems.map((item) =>
              item.productId === priced.id
                ? { ...item, quantity: item.quantity + weight }
                : item,
            )
        } else {
            const nextItem: TicketItem = {
                productId: priced.id,
                externalId: priced.externalId,
                name: priced.name,
                quantity: weight,
                pricePerUnit: priced.pricePerUnit,
                unitType: priced.unitType,
              }
              nextItems.push(nextItem)
        }
        
        return recalculateSurcharge(nextItems)
      })
      setWeighingProduct(null)
  }

  function handleQuantityChange(productId: string, value: string) {
    const numeric = Number(value.replace(',', '.'))
    if (Number.isNaN(numeric)) {
      return
    }

    setTicketItems((current) => {
      const nextItems = current.map((item) => {
        if (item.productId !== productId) {
          return item
        }

        if (numeric < 0) {
          return item
        }

        if (item.unitType === 'unit') {
          const roundedQuantity = Math.round(numeric)
          return { ...item, quantity: roundedQuantity }
        }

        const scaled = Math.round(numeric * 1000) / 1000
        return { ...item, quantity: scaled }
      })

      return recalculateSurcharge(nextItems)
    })
  }

  function handleCloseTicket(type: 'normal' | 'B' | 'A' = 'normal', client?: Client) {
    if (!recordTicket || ticketItems.length === 0) return

    const newTicket: ClosedTicket = {
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      items: ticketItems,
      total: grandTotal,
      type,
      client
    }

    recordTicket(newTicket)
  }

  function handleLocalClose(tender: LocalTender) {
    if (ticketItems.length && !pricingLine.current && !weighingProduct) local?.recordTicket(tender, ticketItems)
  }

  function handleRemoveItem(productId: string) {
    setTicketItems((current) => {
      const itemToRemove = current.find(item => item.productId === productId);
      
      if (itemToRemove && itemToRemove.unitType === 'unit' && itemToRemove.quantity > 1) {
          const nextItems = current.map(item => 
              item.productId === productId 
                  ? { ...item, quantity: item.quantity - 1 }
                  : item
          );
          return recalculateSurcharge(nextItems);
      }
      
      const nextItems = current.filter((item) => item.productId !== productId)
      return recalculateSurcharge(nextItems)
    })
  }

  const [flashingPrices, setFlashingPrices] = useState<Record<string, boolean>>({})
  const [isTicketOpen, setIsTicketOpen] = useState(false)

  function handleSelectNormal() {
    const newFlashing: Record<string, boolean> = {}
    visibleCategories.forEach(cat => {
        cat.products.forEach(prod => {
            newFlashing[prod.id] = true
        })
    })
    setFlashingPrices(newFlashing)

    setTimeout(() => {
        setFlashingPrices({})
    }, 5000)
  }

  function handleClearTicket() {
    setTicketItems([])
  }

  return (
    <div className={`pos-root${isPilot ? ' pilot-cashier' : ''}${local ? ' local-cashier' : ''}`}>
      <div className="pos-main">
        {pilot && !local && <div>
          <style>{'.pilot-cashier .mobile-ticket-actions { display: none }'}</style>
          <strong>Piloto local · Ticket de prueba sin venta</strong>
          <p role="status">{pilot.status}</p>
          <button onClick={() => void pilot.refresh()}>Actualizar catálogo</button>
        </div>}
        <CategoryStrip
          categories={visibleCategories}
          selectedCategoryId={selectedCategory?.id}
          onSelectCategory={handleCategoryClick}
          onOpenTicket={() => setIsTicketOpen(true)}
          onSelectNormal={isPilot ? undefined : handleSelectNormal}
          totalQuantity={totalQuantity}
          isOffline={isOffline}
        />

        <ProductsGrid
          products={selectedCategory?.products ?? []}
          onProductClick={handleProductClick}
          flashingPrices={flashingPrices}
        />

        {local && pilot && <div className="local-catalog-feedback">
          <p role="status" hidden={!pilot.status}>{pilot.status}</p>
          <button className="local-refresh" onClick={() => void pilot.refresh()}>Actualizar catálogo</button>
        </div>}

        {!isPilot && <BottomControls
            onCloseTicket={handleCloseTicket}
            onSelectNormal={handleSelectNormal}
        />}
      </div>

      <div className={`pos-side-overlay ${isTicketOpen ? 'visible' : ''}`} onClick={() => setIsTicketOpen(false)} />
      
      <div className={`pos-side-wrapper ${isTicketOpen ? 'open' : ''}`}>
        <TicketPanel
          items={ticketItems}
          grandTotal={grandTotal}
          totalQuantity={totalQuantity}
          onQuantityChange={handleQuantityChange}
          onRemoveItem={handleRemoveItem}
          onOpenHistory={() => {
            setIsHistoryOpen(true)
            pilot?.local?.refreshHistory()
          }}
          onClose={() => setIsTicketOpen(false)}
          onCloseTicket={isPilot ? undefined : handleCloseTicket}
          onSelectNormal={handleSelectNormal}
          onClearTicket={handleClearTicket}
          itemsLocked={itemsLocked}
          localPayment={local && <div className="local-payment-actions" aria-busy={outcome?.phase === 'saving'}>
            {(Object.keys(localTenderLabels) as LocalTender[]).map(tender => (
              <button key={tender} type="button" onClick={() => handleLocalClose(tender)}
                disabled={!ticketItems.length || localPricing || !!weighingProduct || outcome?.phase === 'saving' ||
                  (outcome?.phase === 'failed' && outcome.tender !== tender)}>
                {outcome?.phase === 'failed' && outcome.tender === tender
                  ? `Reintentar (${localTenderLabels[tender]})` : localTenderLabels[tender]}
              </button>
            ))}
            {outcome?.phase === 'saving' && <p role="status">Guardando ticket…</p>}
            {outcome?.phase === 'saved' && <p className="local-close-result" role="status">Ticket guardado localmente.</p>}
            {outcome?.phase === 'failed' && <p role="alert">No se pudo guardar el ticket local. El ticket sigue abierto.</p>}
          </div>}
          clients={clients}
        />
      </div>

      {pilot?.local ? isHistoryOpen && (
        <div className="history-modal-overlay">
          <section className="history-modal-content" role="dialog" aria-label="Historial local de prueba">
            <div className="history-header"><h2>Historial local de prueba</h2>
              <button className="close-history-button" onClick={() => setIsHistoryOpen(false)}>Cerrar historial</button>
            </div>
            <div className="history-list">
              {pilot.local.history === 'error' ? <p role="alert">No se pudo leer el historial local.</p>
                : pilot.local.history === null ? <p>Cargando historial local…</p>
                : pilot.local.history.length === 0 ? <p>No hay tickets de prueba cerrados.</p>
                : pilot.local.history.map(ticket => <article className="history-item local-history-ticket" key={ticket.id}>
                  <strong className="local-history-total">Local {ticket.store} · ${formatMoney(ticket.total)}</strong>
                  <div className="local-history-reference">Ticket {ticket.id.slice(0, 8)}</div>
                  <div className="local-history-tender">{ticket.tender ? localTenderLabels[ticket.tender] : 'Medio no registrado'}</div>
                  {ticket.items.map(item => <div className="local-history-line" key={item.productId}>
                    {item.name} · {item.quantity.toFixed(item.unitType === 'weight' ? 3 : 0)} {item.unitType === 'weight' ? 'kg' : 'un.'} × ${formatMoney(item.pricePerUnit)}
                  </div>)}
                </article>)}
            </div>
          </section>
        </div>
      ) : <HistoryModal
        isOpen={isHistoryOpen}
        onClose={() => setIsHistoryOpen(false)}
        tickets={closedTickets || []}
      />}

      <WeightInputModal
        isOpen={!!weighingProduct}
        onClose={() => setWeighingProduct(null)}
        onConfirm={handleWeightConfirm}
        productName={weighingProduct?.name ?? ''}
      />
    </div>
  )
}
