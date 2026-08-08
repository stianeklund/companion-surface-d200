import {
	type CardGenerator,
	type HostCapabilities,
	type SurfaceContext,
	type SurfaceDrawProps,
	type SurfaceInstance,
	createModuleLogger,
	type ModuleLogger,
} from '@companion-surface/base'
import * as imageRs from '@julusian/image-rs'
import type { HIDAsync } from 'node-hid'
import { D200Device } from './device.js'
import {
	ICON_HEIGHT,
	ICON_WIDTH,
	SMALL_WINDOW_BG_HEIGHT,
	SMALL_WINDOW_BG_WIDTH,
	SmallWindowMode,
} from './protocol.js'
import {
	PAGE_NAV_BOTH,
	PAGE_NAV_ENCODER_1,
	PAGE_NAV_NONE,
	PAGE_NAV_PAGE_BUTTONS,
	SMALL_WINDOW_DISABLED,
	SMALL_WINDOW_HALO_TIMER,
	SMALL_WINDOW_HALO_TIMER_SUFFIX,
} from './config.js'

/**
 * Reads the page navigation mode, falling back to the two booleans this setting
 * replaced so surfaces configured before the change keep their behaviour.
 */
function resolvePageNavControl(config: Record<string, any>): string {
	if (typeof config.pageNavControl === 'string') return config.pageNavControl
	const pageButtons = config.pageButtonsNavigate !== false
	const encoder1 = config.encoder1Navigate === true
	if (pageButtons && encoder1) return PAGE_NAV_BOTH
	if (encoder1) return PAGE_NAV_ENCODER_1
	if (pageButtons) return PAGE_NAV_PAGE_BUTTONS
	return PAGE_NAV_NONE
}
import { type ButtonRenderInput } from './zip-builder.js'
import {
	LCD_BUTTON_POSITIONS,
	controlIdFromIndex,
	positionFromControlId,
	virtualTurnControlId,
} from './surface-schema.js'

interface HaloTimerCacheEntry {
	elapsedMs: number
	running: boolean
	tickAnchorMs: number
	tickAnchorAt: number
}

const haloTimerCache = new Map<string, HaloTimerCacheEntry>()

export class D200Surface implements SurfaceInstance {
	readonly #logger: ModuleLogger
	readonly #surfaceId: string
	readonly #context: SurfaceContext
	readonly #device: D200Device

	/** Keyed by controlId (`col_row`). */
	readonly #pending = new Map<string, ButtonRenderInput>()
	readonly #renderCache = new Map<string, ButtonRenderInput>()
	#flushTimer?: NodeJS.Timeout
	#screensaverTimer?: NodeJS.Timeout
	#initialPushDone = false
	#statusActive = false
	#screensaverEnabled = false
	#screensaverMinutes = 5
	#screensaverActive = false
	#smallWindowMode: number = SMALL_WINDOW_DISABLED
	#haloTimerHost = '127.0.0.1'
	#haloTimerPort = 8080
	#haloTimerWs: WebSocket | null = null
	#haloReconnectTimer?: NodeJS.Timeout
	#haloTickTimer?: NodeJS.Timeout
	#haloKeepAliveTimer?: NodeJS.Timeout
	#haloElapsedMs = 0
	#haloRunning = false
	#haloTickAnchorMs = 0
	#haloTickAnchorAt = 0
	#lastHaloDisplay = ''
	#pageButtonsNavigate = true
	#encoder1Navigate = false

	public get surfaceId(): string {
		return this.#surfaceId
	}
	public get productName(): string {
		return 'Ulanzi Stream Controller D200'
	}

	constructor(surfaceId: string, device: HIDAsync, context: SurfaceContext) {
		this.#logger = createModuleLogger(`Instance/${surfaceId}`)
		this.#surfaceId = surfaceId
		this.#context = context
		this.#device = new D200Device(device)

		this.#device.on('error', (e) => {
			this.#logger.error(`D200 error: ${e.message}`)
			context.disconnect(e)
		})
		this.#device.on('input', (event) => {
			void this.#handleInputEvent(event)
		})
		this.#device.on('deviceInfo', (info) => {
			this.#logger.info(`Device info: ${info}`)
		})
		this.#device.on('log', (line) => this.#logger.info(line))
	}

	#pulseVirtualControl(controlId: string, direction: 'left' | 'right'): void {
		const virtualId = virtualTurnControlId(controlId, direction)
		if (!virtualId) return
		this.#context.keyDownById(virtualId)
		this.#context.keyUpById(virtualId)
	}

	async #handleInputEvent(event: { index: number; type: 'button' | 'encoder'; action: 'press' | 'release' | 'left' | 'right' }): Promise<void> {
		const controlId = controlIdFromIndex(event.index)
		if (!controlId) return

		if (this.#screensaverActive) {
			await this.#wakeFromScreensaver()
			this.#resetScreensaverTimer()
			return
		}

		this.#recordActivity()

		if (event.type === 'encoder') {
			if (controlId === 'enc_1' && this.#encoder1Navigate && (event.action === 'left' || event.action === 'right')) {
				this.#context.changePage(event.action === 'right')
			} else if (event.action === 'left') {
				this.#context.rotateLeftById(controlId)
				this.#pulseVirtualControl(controlId, 'left')
			}
			else if (event.action === 'right') {
				this.#context.rotateRightById(controlId)
				this.#pulseVirtualControl(controlId, 'right')
			}
			else if (event.action === 'press') this.#context.keyDownById(controlId)
			else if (event.action === 'release') this.#context.keyUpById(controlId)
		} else if (controlId === 'page_left') {
			if (this.#pageButtonsNavigate) {
				if (event.action === 'press') this.#context.changePage(false)
			} else {
				if (event.action === 'press') this.#context.keyDownById(controlId)
				else if (event.action === 'release') this.#context.keyUpById(controlId)
			}
		} else if (controlId === 'page_right') {
			if (this.#pageButtonsNavigate) {
				if (event.action === 'press') this.#context.changePage(true)
			} else {
				if (event.action === 'press') this.#context.keyDownById(controlId)
				else if (event.action === 'release') this.#context.keyUpById(controlId)
			}
		} else {
			if (event.action === 'press') this.#context.keyDownById(controlId)
			else if (event.action === 'release') this.#context.keyUpById(controlId)
		}
	}

	#haloCacheKey(): string {
		return `${this.#haloTimerHost}:${this.#haloTimerPort}`
	}

	#restoreHaloTimerCache(): void {
		const cached = haloTimerCache.get(this.#haloCacheKey())
		if (!cached) return
		this.#haloRunning = cached.running
		this.#haloTickAnchorMs = cached.tickAnchorMs
		this.#haloTickAnchorAt = cached.tickAnchorAt
		this.#haloElapsedMs = cached.running
			? cached.tickAnchorMs + (Date.now() - cached.tickAnchorAt)
			: cached.elapsedMs
	}

	#updateHaloTimerCache(): void {
		haloTimerCache.set(this.#haloCacheKey(), {
			elapsedMs: this.#haloElapsedMs,
			running: this.#haloRunning,
			tickAnchorMs: this.#haloTickAnchorMs,
			tickAnchorAt: this.#haloTickAnchorAt,
		})
	}

	async init(): Promise<void> {
		for (const pos of LCD_BUTTON_POSITIONS) {
			const key = `${pos.col}_${pos.row}`
			const blank = { col: pos.col, row: pos.row }
			this.#pending.set(key, blank)
			this.#renderCache.set(key, blank)
		}
		await this.#flush(false)
		this.#initialPushDone = true
		this.#applySmallWindowConfig()
		this.#resetScreensaverTimer()
	}

	async close(): Promise<void> {
		if (this.#flushTimer) clearTimeout(this.#flushTimer)
		if (this.#screensaverTimer) clearTimeout(this.#screensaverTimer)
		this.#stopHaloTimer()
		await this.#device.close()
	}

	updateCapabilities(_caps: HostCapabilities): void {
		// not used
	}

	async updateConfig(config: Record<string, any>): Promise<void> {
		const mode = Number(config.smallWindowMode ?? SMALL_WINDOW_DISABLED)
		this.#smallWindowMode = mode
		this.#haloTimerHost = String(config.haloTimerHost || '127.0.0.1')
		this.#haloTimerPort = Number(config.haloTimerPort || 8080)
		const pageNav = resolvePageNavControl(config)
		this.#pageButtonsNavigate = pageNav === PAGE_NAV_PAGE_BUTTONS || pageNav === PAGE_NAV_BOTH
		this.#encoder1Navigate = pageNav === PAGE_NAV_ENCODER_1 || pageNav === PAGE_NAV_BOTH
		this.#screensaverEnabled = config.screensaverEnabled === true
		this.#screensaverMinutes = Number(config.screensaverMinutes || 5)
		this.#device.setTwelveHour(!!config.twelveHour)
		this.#applySmallWindowConfig()
		if (this.#screensaverActive && !this.#screensaverEnabled) {
			await this.#wakeFromScreensaver()
		}
		this.#resetScreensaverTimer()
	}

	async ready(): Promise<void> {}

	async setBrightness(percent: number): Promise<void> {
		await this.#device.setBrightness(percent)
	}

	async blank(): Promise<void> {
		for (const pos of LCD_BUTTON_POSITIONS) {
			this.#pending.set(`${pos.col}_${pos.row}`, { col: pos.col, row: pos.row })
		}
		await this.#flush(false)
	}

	async draw(signal: AbortSignal, drawProps: SurfaceDrawProps): Promise<void> {
		const pos = positionFromControlId(drawProps.controlId)
		if (!pos) return
		const key = `${pos.col}_${pos.row}`
		const isSmallWindowSlot = pos.col === 3 && pos.row === 2

		if (!drawProps.image) {
			const blank = { col: pos.col, row: pos.row }
			this.#pending.set(key, blank)
			this.#renderCache.set(key, blank)
			if (this.#screensaverActive) return
			this.#scheduleFlush()
			return
		}

		const iconW = isSmallWindowSlot ? SMALL_WINDOW_BG_WIDTH : ICON_WIDTH
		const iconH = isSmallWindowSlot ? SMALL_WINDOW_BG_HEIGHT : ICON_HEIGHT

		const png = await imageRs.ImageTransformer.fromBuffer(
			drawProps.image,
			iconW,
			iconH,
			'rgb',
		).toEncodedImage('png')
		if (signal.aborted) return

		this.#pending.set(key, {
			col: pos.col,
			row: pos.row,
			iconPng: Buffer.from(png.buffer),
		})
		this.#renderCache.set(key, {
			col: pos.col,
			row: pos.row,
			iconPng: Buffer.from(png.buffer),
		})
		if (this.#screensaverActive) return
		this.#scheduleFlush()
	}

	async showStatus(signal: AbortSignal, cards: CardGenerator, _statusMessage?: string): Promise<void> {
		if (signal.aborted) return

		this.#pauseSmallWindowUpdates()

		const buttonPixels = await cards.generateLogoCard(SMALL_WINDOW_BG_WIDTH, SMALL_WINDOW_BG_HEIGHT, 'rgb')
		if (signal.aborted) return

		const buttonPng = await imageRs.ImageTransformer.fromBuffer(
			Buffer.from(buttonPixels),
			SMALL_WINDOW_BG_WIDTH,
			SMALL_WINDOW_BG_HEIGHT,
			'rgb',
		).toEncodedImage('png')
		if (signal.aborted) return

		const batch: ButtonRenderInput[] = LCD_BUTTON_POSITIONS.map((pos) => ({
			col: pos.col,
			row: pos.row,
			iconPng: Buffer.from(buttonPng.buffer),
		}))

		try {
			await this.#device.setButtons(batch, {
				partial: false,
				smallWindowMode: this.#effectiveSmallWindowMode(),
			})
			this.#statusActive = true
		} catch (e) {
			this.#logger.warn(`showStatus setButtons failed: ${(e as Error).message}`)
		}
	}

	#scheduleFlush(): void {
		if (this.#flushTimer) return
		this.#flushTimer = setTimeout(() => {
			this.#flushTimer = undefined
			void this.#flush(true)
		}, 75)
	}

	async #flush(partial: boolean): Promise<void> {
		if (this.#screensaverActive) return
		if (this.#pending.size === 0) return
		let isPartial = partial && this.#initialPushDone
		if (this.#statusActive) {
			this.#statusActive = false
			this.#resumeSmallWindowUpdates()
			isPartial = false
			for (const pos of LCD_BUTTON_POSITIONS) {
				const key = `${pos.col}_${pos.row}`
				if (!this.#pending.has(key)) this.#pending.set(key, { col: pos.col, row: pos.row })
			}
		}
		const batch = Array.from(this.#pending.values())
		this.#pending.clear()
		try {
			await this.#device.setButtons(batch, {
				partial: isPartial,
				smallWindowMode: this.#effectiveSmallWindowMode(),
			})
		} catch (e) {
			this.#logger.warn(`setButtons failed: ${(e as Error).message}`)
		}
	}

	#recordActivity(): void {
		if (this.#screensaverActive) {
			void this.#wakeFromScreensaver()
		}
		this.#resetScreensaverTimer()
	}

	#resetScreensaverTimer(): void {
		if (this.#screensaverTimer) {
			clearTimeout(this.#screensaverTimer)
			this.#screensaverTimer = undefined
		}
		if (!this.#screensaverEnabled || this.#screensaverMinutes <= 0) return
		this.#screensaverTimer = setTimeout(() => {
			void this.#activateScreensaver()
		}, this.#screensaverMinutes * 60 * 1000)
	}

	async #activateScreensaver(): Promise<void> {
		if (this.#screensaverActive) return
		this.#screensaverActive = true
		this.#pauseSmallWindowUpdates()
		try {
			await this.#device.lockScreen()
		} catch (e) {
			this.#logger.warn(`screensaver lock failed: ${(e as Error).message}`)
		}
	}

	async #wakeFromScreensaver(): Promise<void> {
		if (!this.#screensaverActive) return
		this.#screensaverActive = false
		try {
			await this.#device.unlockScreen()
		} catch (e) {
			this.#logger.warn(`screensaver unlock failed: ${(e as Error).message}`)
		}
		if (this.#flushTimer) {
			clearTimeout(this.#flushTimer)
			this.#flushTimer = undefined
		}
		for (const pos of LCD_BUTTON_POSITIONS) {
			const key = `${pos.col}_${pos.row}`
			this.#pending.set(key, this.#renderCache.get(key) ?? { col: pos.col, row: pos.row })
		}
		this.#resumeSmallWindowUpdates()
		await this.#flushNow(false)
		this.#resetScreensaverTimer()
	}

	async #flushNow(partial: boolean): Promise<void> {
		const wasActive = this.#screensaverActive
		this.#screensaverActive = false
		try {
			await this.#flush(partial)
		} finally {
			this.#screensaverActive = wasActive
		}
	}

	#isHaloTimerMode(): boolean {
		return (
			this.#smallWindowMode === SMALL_WINDOW_HALO_TIMER ||
			this.#smallWindowMode === SMALL_WINDOW_HALO_TIMER_SUFFIX
		)
	}

	#effectiveSmallWindowMode(): number {
		if (this.#smallWindowMode === SMALL_WINDOW_HALO_TIMER_SUFFIX) return SmallWindowMode.DIGITAL_TIME_WEEKDAY
		if (this.#smallWindowMode === SMALL_WINDOW_HALO_TIMER) return SmallWindowMode.DIGITAL_TIME
		return this.#smallWindowMode
	}

	#applySmallWindowConfig(): void {
		if (this.#isHaloTimerMode()) {
			this.#device.pauseKeepAlive()
			this.#device.setSmallWindowMode(this.#effectiveSmallWindowMode())
			this.#startHaloTimer()
			return
		}

		this.#stopHaloTimer()
		if (this.#smallWindowMode === SMALL_WINDOW_DISABLED) {
			this.#device.setSmallWindowMode(SmallWindowMode.BACKGROUND)
		} else {
			this.#device.setSmallWindowMode(this.#smallWindowMode)
		}
		this.#device.resumeKeepAlive()
	}

	#pauseSmallWindowUpdates(): void {
		if (this.#isHaloTimerMode()) {
			if (this.#haloTickTimer) {
				clearInterval(this.#haloTickTimer)
				this.#haloTickTimer = undefined
			}
			return
		}
		this.#device.pauseKeepAlive()
	}

	#resumeSmallWindowUpdates(): void {
		if (this.#isHaloTimerMode()) {
			this.#startHaloTick()
			void this.#pushHaloTime()
			return
		}
		this.#device.resumeKeepAlive()
	}

	#startHaloTimer(): void {
		this.#stopHaloReconnectTimer()
		this.#closeHaloSocket()
		this.#restoreHaloTimerCache()
		this.#lastHaloDisplay = ''
		this.#connectHaloTimer()
		this.#startHaloTick()
		this.#startHaloKeepAlive()
		void this.#pushHaloTime()
	}

	#stopHaloTimer(): void {
		if (this.#haloTickTimer) {
			clearInterval(this.#haloTickTimer)
			this.#haloTickTimer = undefined
		}
		if (this.#haloKeepAliveTimer) {
			clearInterval(this.#haloKeepAliveTimer)
			this.#haloKeepAliveTimer = undefined
		}
		this.#stopHaloReconnectTimer()
		this.#closeHaloSocket()
	}

	#stopHaloReconnectTimer(): void {
		if (!this.#haloReconnectTimer) return
		clearTimeout(this.#haloReconnectTimer)
		this.#haloReconnectTimer = undefined
	}

	#closeHaloSocket(): void {
		if (!this.#haloTimerWs) return
		this.#haloTimerWs.onopen = null
		this.#haloTimerWs.onclose = null
		this.#haloTimerWs.onerror = null
		this.#haloTimerWs.onmessage = null
		this.#haloTimerWs.close()
		this.#haloTimerWs = null
	}

	#connectHaloTimer(): void {
		if (!this.#isHaloTimerMode()) return
		const url = `ws://${this.#haloTimerHost}:${this.#haloTimerPort}`
		this.#logger.info(`Connecting Halo timer small-window feed: ${url}`)
		try {
			const ws = new WebSocket(url)
			this.#haloTimerWs = ws
			ws.onopen = () => {
				this.#logger.info(`Connected Halo timer small-window feed: ${url}`)
				this.#stopHaloReconnectTimer()
			}
			ws.onmessage = (event) => {
				void this.#handleHaloTimerEvent(event.data)
			}
			ws.onerror = () => {
				this.#logger.warn(`Halo timer websocket error: ${url}`)
				this.#scheduleHaloReconnect()
			}
			ws.onclose = () => {
				this.#logger.warn(`Halo timer websocket closed: ${url}`)
				if (this.#haloTimerWs === ws) this.#haloTimerWs = null
				this.#scheduleHaloReconnect()
			}
		} catch (e) {
			this.#logger.warn(`Halo timer websocket failed: ${(e as Error).message}`)
			this.#scheduleHaloReconnect()
		}
	}

	#scheduleHaloReconnect(): void {
		if (!this.#isHaloTimerMode() || this.#haloReconnectTimer) return
		this.#logger.info('Scheduling Halo timer reconnect in 5s')
		this.#haloReconnectTimer = setTimeout(() => {
			this.#haloReconnectTimer = undefined
			this.#connectHaloTimer()
		}, 5000)
	}

	async #handleHaloTimerEvent(data: unknown): Promise<void> {
		if (typeof data === 'string') {
			this.#handleHaloTimerMessage(data)
			return
		}
		if (data instanceof Blob) {
			this.#handleHaloTimerMessage(await data.text())
			return
		}
		if (data instanceof ArrayBuffer) {
			this.#handleHaloTimerMessage(Buffer.from(data).toString('utf8'))
		}
	}

	#handleHaloTimerMessage(raw: string): void {
		let msg: any
		try {
			msg = JSON.parse(raw)
		} catch {
			return
		}
		if (msg?.type !== 'state') return

		if (typeof msg.elapsedMs === 'number') {
			this.#haloElapsedMs = msg.elapsedMs
			this.#haloTickAnchorMs = msg.elapsedMs
			this.#haloTickAnchorAt = Date.now()
		}
		if (typeof msg.running === 'boolean') {
			this.#haloRunning = msg.running
			if (msg.running) {
				this.#haloTickAnchorMs = this.#haloElapsedMs
				this.#haloTickAnchorAt = Date.now()
			}
		}
		this.#updateHaloTimerCache()
		void this.#pushHaloTime(true)
	}

	#startHaloTick(): void {
		if (this.#haloTickTimer || !this.#isHaloTimerMode()) return
		this.#haloTickTimer = setInterval(() => {
			if (this.#haloRunning) {
				this.#haloElapsedMs = this.#haloTickAnchorMs + (Date.now() - this.#haloTickAnchorAt)
				this.#updateHaloTimerCache()
			}
			void this.#pushHaloTime()
		}, 500)
	}

	#startHaloKeepAlive(): void {
		if (this.#haloKeepAliveTimer || !this.#isHaloTimerMode()) return
		this.#haloKeepAliveTimer = setInterval(() => {
			void this.#pushHaloTime(true)
		}, 4000)
	}

	#formatHaloDigitalTime(): string {
		const totalSec = Math.floor(this.#haloElapsedMs / 1000)
		const min = Math.floor(totalSec / 60)
		const sec = totalSec % 60

		// The D200X wide digital renderer appears to show only the first two
		// fields of HH:MM:SS. Encode the timer as MM:SS:00 so the visible
		// digits become a real per-second MM:SS timer.
		return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}:00`
	}

	#formatHaloSecondsSuffix(): string {
		const totalSec = Math.floor(this.#haloElapsedMs / 1000)
		const sec = totalSec % 60
		return `sec ${String(sec).padStart(2, '0')}`
	}

	async #pushHaloTime(force = false): Promise<void> {
		if (!this.#isHaloTimerMode() || this.#statusActive) return
		const display = this.#formatHaloDigitalTime()
		const suffix = this.#smallWindowMode === SMALL_WINDOW_HALO_TIMER_SUFFIX ? this.#formatHaloSecondsSuffix() : ''
		const cacheKey = suffix ? `${display}|${suffix}` : display
		if (!force && cacheKey === this.#lastHaloDisplay) return
		this.#lastHaloDisplay = cacheKey
		try {
			await this.#device.setSmallWindow({
				mode: this.#effectiveSmallWindowMode(),
				time: display,
				weekday: suffix,
				twelveHour: false,
			})
		} catch (e) {
			this.#logger.warn(`setSmallWindow failed: ${(e as Error).message}`)
		}
	}
}
