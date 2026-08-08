import type { SomeCompanionInputField } from '@companion-surface/base'

export const PAGE_NAV_PAGE_BUTTONS = 'page_buttons'
export const PAGE_NAV_ENCODER_1 = 'encoder_1'
export const PAGE_NAV_BOTH = 'both'
export const PAGE_NAV_NONE = 'none'

export const SMALL_WINDOW_DISABLED = -1
export const SMALL_WINDOW_HALO_TIMER = -2
export const SMALL_WINDOW_HALO_TIMER_SUFFIX = -3

export const CONFIG_FIELDS: SomeCompanionInputField[] = [
	{
		id: 'smallWindowMode',
		type: 'dropdown',
		label: 'Small window mode (3_2 slot)',
		choices: [
			{ id: String(SMALL_WINDOW_HALO_TIMER_SUFFIX), label: 'Halo timer (MM large, SS small)' },
			{ id: String(SMALL_WINDOW_HALO_TIMER), label: 'Halo timer (MM:SS, full-width text)' },
			{ id: String(SMALL_WINDOW_DISABLED), label: 'Full-width button (no clock overlay)' },
			{ id: '1', label: 'Analog dial clock' },
			{ id: '203', label: 'Digital: time' },
			{ id: '201', label: 'Digital: time + weekday' },
			{ id: '202', label: 'Digital: time + date' },
			{ id: '200', label: 'Digital: date + time + weekday' },
			{ id: '0', label: 'System stats (CPU / memory)' },
			{ id: '2', label: 'Background image' },
		],
		default: String(SMALL_WINDOW_DISABLED),
		tooltip: 'When set to "Full-width button", the 3_2 slot renders a Companion button at 458×196 with no clock overlay. The Halo timer modes use the device\'s built-in digital small-window renderer and drive it from the Halo timer websocket state. Other modes use the device\'s built-in small-window display.',
	},
	{
		id: 'twelveHour',
		type: 'checkbox',
		label: 'Use 12-hour clock (digital modes)',
		default: false,
		tooltip: 'Only applies when small window mode is set to a device digital clock option.',
	},
	{
		id: 'haloTimerHost',
		type: 'textinput',
		label: 'Halo timer host',
		default: '127.0.0.1',
		tooltip: 'WebSocket host for the Halo timer server.',
	},
	{
		id: 'haloTimerPort',
		type: 'number',
		label: 'Halo timer port',
		default: 8080,
		min: 1,
		max: 65535,
		tooltip: 'WebSocket port for the Halo timer server.',
	},
	{
		id: 'pageNavControl',
		type: 'dropdown',
		label: 'Page navigation control',
		choices: [
			{ id: PAGE_NAV_PAGE_BUTTONS, label: 'Page buttons' },
			{ id: PAGE_NAV_ENCODER_1, label: 'Encoder 1 (turn)' },
			{ id: PAGE_NAV_BOTH, label: 'Page buttons + encoder 1' },
			{ id: PAGE_NAV_NONE, label: 'None (all programmable)' },
		],
		default: PAGE_NAV_PAGE_BUTTONS,
		tooltip:
			'Which control switches Companion pages. Whatever is not assigned here stays a normal programmable control (`page_left` / `page_right` / `enc_1`). Encoder 1 only navigates on turn — its press is always programmable. Companion\'s own "Page navigation" permission for this surface must also be enabled.',
	},
	{
		id: 'screensaverEnabled',
		type: 'checkbox',
		label: 'Enable idle blank screensaver',
		default: false,
		tooltip: 'Use the D200 firmware lockscreen after a period of inactivity to reduce burn-in. Any input wakes the surface and restores Companion content.',
	},
	{
		id: 'screensaverMinutes',
		type: 'number',
		label: 'Screensaver timeout (minutes)',
		default: 5,
		min: 1,
		max: 240,
		tooltip: 'Minutes of inactivity before the LCD buttons are blanked.',
	},
	{
		id: 'backgroundImagePath',
		type: 'textinput',
		label: 'Background image path (PNG/JPEG, 458×196)',
		default: '',
		tooltip: 'Only applies when small window mode is set to "Background image".',
	},
]
