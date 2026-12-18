/** Dependency-free models, also exercised by Node and GJS tests. */

/** True only on a real plug-in transition, never on the first UPower sample. */
export function chargingStarted(previous, next) {
    return !!next?.available && next.state === 1 && !!previous?.available &&
        (previous.state === 2 || previous.state === 5 || previous.state === 6);
}

/** Battery is considered low at or below this UPower percentage while discharging. */
export const LOW_BATTERY_PERCENT = 20;

/** True only when charging reaches the fully-charged UPower state (4), never on the first sample. */
export function chargeComplete(previous, next) {
    return !!next?.available && next.state === 4 && !!previous?.available &&
        (previous.state === 1 || previous.state === 5);
}

/** True once, when discharging crosses the low-battery threshold from above. */
export function lowBatteryCrossed(previous, next, threshold = LOW_BATTERY_PERCENT) {
    if (!previous?.available || !next?.available) return false;
    if (!Number.isFinite(previous.percent) || !Number.isFinite(next.percent)) return false;
    return previous.percent > threshold && next.percent <= threshold &&
        (next.state === 2 || next.state === 3 || next.state === 6);
}

/**
 * Status wings flanking the idle clock in the collapsed notch. This only
 * selects from already-known state (Do Not Disturb, VPN, UPower battery);
 * the view renders the result and nothing is polled to fill it. The left
 * side is capped at two items so the clock keeps its place at the minimum
 * collapsed width. Wings only make sense beside a visible idle clock.
 */
export function closedWings({idleClock = true, dnd = false, vpn = false, battery = null} = {}) {
    if (!idleClock) return {left: [], right: []};
    const left = [];
    if (dnd)
        left.push({id: 'dnd', icon: 'notifications-disabled-symbolic', text: '',
            label: 'Do Not Disturb on'});
    if (vpn)
        left.push({id: 'vpn', icon: 'network-vpn-symbolic', text: '', label: 'VPN connected'});
    const right = [];
    if (battery?.available && Number.isFinite(battery.percent) &&
        battery.percent <= LOW_BATTERY_PERCENT &&
        (battery.state === 2 || battery.state === 3 || battery.state === 6)) {
        const percent = Math.round(battery.percent);
        right.push({id: 'battery-low', icon: '', text: `${percent}%`,
            label: `Low battery, ${percent} percent`});
    }
    return {left: left.slice(0, 2), right};
}

/** Local YYYY-MM-DD for a date (never UTC-shifted like toISOString). Month is 0-based. */
export function isoDay(year, month, day) {
    const pad = n => String(n).padStart(2, '0');
    return `${year}-${pad(month + 1)}-${pad(day)}`;
}

/** Weekday numbers (Sunday=0) starting at firstDay, e.g. Monday-first is [1,2,3,4,5,6,0]. */
export function rotatedWeekdays(firstDay) {
    const start = ((Math.trunc(firstDay) || 0) % 7 + 7) % 7;
    return Array.from({length: 7}, (_, i) => (start + i) % 7);
}

/** Shift a 0-based month by delta, rolling the year as needed. */
export function shiftCalendarMonth(year, month, delta) {
    const date = new Date(year, month + delta, 1);
    return {year: date.getFullYear(), month: date.getMonth()};
}

/**
 * Month grid for the Home calendar: whole weeks starting on firstDay, padded
 * with adjacent-month days flagged inMonth=false. todayISO (YYYY-MM-DD) is
 * flagged isToday. Pure local-date math; no clock or locale state is read.
 */
export function calendarMonth(year, month, firstDay = 1, todayISO = '') {
    const start = ((Math.trunc(firstDay) || 0) % 7 + 7) % 7;
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const offset = (new Date(year, month, 1).getDay() - start + 7) % 7;
    const rows = Math.ceil((offset + daysInMonth) / 7);
    const weeks = [];
    for (let r = 0; r < rows; r++) {
        const week = [];
        for (let c = 0; c < 7; c++) {
            const date = new Date(year, month, 1 - offset + r * 7 + c);
            const iso = isoDay(date.getFullYear(), date.getMonth(), date.getDate());
            week.push({iso, day: date.getDate(),
                inMonth: date.getFullYear() === year && date.getMonth() === month,
                isToday: iso === todayISO});
        }
        weeks.push(week);
    }
    return {year, month, weeks};
}

/** Nearest event that has not ended yet; an ongoing event wins. Times are unix seconds. */
export function nextCalendarEvent(events, nowSeconds) {
    let best = null;
    for (const event of events ?? []) {
        if (!event || !Number.isFinite(event.start) || !Number.isFinite(event.end)) continue;
        if (event.end <= nowSeconds) continue;
        if (!best || event.start < best.start ||
            (event.start === best.start && event.end < best.end)) best = event;
    }
    return best;
}

export function cpuSample(text, previous = null) {
    const line = text.split('\n').find(l => /^cpu\s/.test(l));
    if (!line) return {percent: null, raw: null};
    // user nice system idle iowait irq softirq steal guest guest_nice.
    // guest time is already included in user/nice: never count it twice.
    const values = line.trim().split(/\s+/).slice(1, 9).map(Number);
    if (values.length < 7 || values.some(n => !Number.isFinite(n) || n < 0))
        return {percent: null, raw: null};
    const total = values.reduce((a, b) => a + b, 0);
    const idle = values[3] + values[4];
    let percent = null;
    if (previous && total > previous.total && idle >= previous.idle)
        percent = Math.max(0, Math.min(100, 100 * (1 - (idle - previous.idle) / (total - previous.total))));
    return {percent, raw: {total, idle}};
}

export function memorySample(text) {
    const values = {};
    for (const match of text.matchAll(/^([A-Za-z0-9_()]+):\s+(\d+)\s+kB/gmi))
        values[match[1]] = Number(match[2]) * 1024;
    const total = values.MemTotal;
    const available = Number.isFinite(values.MemAvailable)
        ? values.MemAvailable
        : (Number.isFinite(values.MemFree)
            ? values.MemFree + (values.Buffers ?? 0) + (values.Cached ?? 0)
            : NaN);
    if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(available))
        return {percent: null, used: null, total: null};
    const used = Math.max(0, total - available);
    return {percent: Math.min(100, 100 * used / total), used, total};
}

export function networkSample(text, previous = null, elapsedSeconds = 1, defaultInterface = '') {
    let rx = 0;
    let tx = 0;
    const names = [];
    for (const line of text.split('\n').slice(2)) {
        const parts = line.trim().split(/[\s:]+/);
        if (parts.length < 17) continue;
        const name = parts[0];
        if (defaultInterface ? name !== defaultInterface :
            name === 'lo' || /^(veth|docker|br-|virbr|tun|tap)/.test(name)) continue;
        const receive = Number(parts[1]);
        const transmit = Number(parts[9]);
        if (!Number.isFinite(receive) || !Number.isFinite(transmit)) continue;
        rx += receive;
        tx += transmit;
        names.push(name);
    }
    const selected = defaultInterface || names.sort().join(',');
    const raw = names.length > 0 ? {rx, tx, interface: selected} : null;
    let download = null;
    let upload = null;
    if (raw && previous?.interface === selected && elapsedSeconds > 0 &&
        rx >= previous.rx && tx >= previous.tx) {
        download = (rx - previous.rx) / elapsedSeconds;
        upload = (tx - previous.tx) / elapsedSeconds;
    }
    return {download, upload, raw};
}

export function defaultRouteInterface(text) {
    let fallback = '';
    for (const line of text.split('\n').slice(1)) {
        const p = line.trim().split(/\s+/);
        if (p.length < 8 || p[1] !== '00000000') continue;
        const flags = parseInt(p[3], 16);
        if (!Number.isFinite(flags)) continue;
        // Prefer a default gateway route (RTF_GATEWAY = 0x2); fall back to
        // point-to-point / VPN default routes (RTF_UP = 0x1, zero netmask).
        if (flags & 2) return p[0];
        if (!fallback && p[7] === '00000000' && (flags & 1)) fallback = p[0];
    }
    return fallback;
}

export function formatBytes(bytes, suffix = '') {
    if (!Number.isFinite(bytes)) return '—';
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    let value = Math.max(0, bytes);
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
    return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}${suffix}`;
}

/** Convert GNOME notification markup to safe single-line/plain display text. */
export function plainText(value) {
    return String(value ?? '')
        .replace(/<br\s*\/?>/gi, ' ')
        .replace(/<[^>]*>/g, '')
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
        .replace(/\s+/g, ' ')
        .trim();
}

/** Count the actual notification cards, not GNOME's unread/banner counter. */
export function countNotifications(sources) {
    let total = 0;
    for (const source of sources ?? []) total += source?.notifications?.length ?? 0;
    return total;
}

/** Keep long notification bodies compact without hiding the full text forever. */
export function previewText(value, limit = 160) {
    const text = plainText(value);
    const max = Math.max(24, Math.floor(Number(limit) || 160));
    if (text.length <= max) return {text, truncated: false};
    return {text: `${text.slice(0, max).trimEnd()}…`, truncated: true};
}
