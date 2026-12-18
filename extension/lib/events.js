import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {newProxy, call, errorMessage} from './dbus.js';
import {nextCalendarEvent} from './model.js';

const SERVER_NAME = 'org.gnome.Shell.CalendarServer';
const SERVER_PATH = '/org/gnome/Shell/CalendarServer';
const DAY_SECONDS = 86400;

/**
 * Next-event feed for the Home page, read from GNOME Shell's own calendar
 * server — the same org.gnome.Shell.CalendarServer DBusEventSource the
 * panel calendar uses. The proxy is created lazily on first use (Home
 * shown), events are kept in a local cache fed by EventsAddedOrUpdated /
 * EventsRemoved / ClientDisappeared, and the requested window is a wide
 * ±6-week range around today so the Shell calendar's own range is never
 * narrowed in practice. There is no polling: the server pushes changes.
 * If the calendar service is absent, getNext() simply returns null.
 */
export class CalendarEvents {
    constructor(directory, onChange) {
        this.directory = directory;
        this.onChange = onChange ?? (() => {});
        this.dead = false;
        this.cancellable = new Gio.Cancellable();
        this._proxy = null;
        this._ready = false;
        this._started = false;
        this._events = new Map();
        this._since = 0;
        this._until = 0;
    }

    /** Start the proxy if needed, then (re)request the current window. Cheap to call repeatedly. */
    ensure() {
        if (this.dead) return;
        if (!this._started) {
            this._started = true;
            this._init();
        } else {
            this._requestWindow();
        }
    }

    async _init() {
        try {
            this._proxy = await newProxy(this.directory, 'org.gnome.Shell.CalendarServer.xml',
                SERVER_NAME, SERVER_PATH, this.cancellable,
                Gio.DBusProxyFlags.NONE, Gio.DBus.session);
            if (this.dead) return;
            this._proxy.connectSignal('EventsAddedOrUpdated',
                (_proxy, _sender, args) => this._onAddedOrUpdated(args));
            this._proxy.connectSignal('EventsRemoved',
                (_proxy, _sender, args) => this._onRemoved(args));
            this._proxy.connectSignal('ClientDisappeared',
                (_proxy, _sender, args) => this._onClientDisappeared(args));
            this._proxy.connectObject('notify::g-name-owner', () => {
                if (this._proxy?.g_name_owner) this._requestWindow(true);
            }, this);
            this._ready = true;
            this._requestWindow();
            this.onChange();
        } catch (e) {
            // Allow a later ensure() (next Home visit) to retry, mirroring
            // GNOME Shell's handling of a calendar service that appears late.
            this._started = false;
            this._proxy = null;
            if (!this.dead) console.debug(`Notch: calendar events unavailable: ${errorMessage(e)}`);
        }
    }

    _requestWindow(force = false) {
        if (!this._ready || this.dead) return;
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const since = Math.floor(today.getTime() / 1000) - 42 * DAY_SECONDS;
        const until = Math.floor(today.getTime() / 1000) + 43 * DAY_SECONDS;
        if (!force && since === this._since && until === this._until) return;
        this._since = since;
        this._until = until;
        call(this._proxy, 'SetTimeRange',
            GLib.Variant.new('(xxb)', [since, until, false])).catch(e => {
                if (!this.dead) console.debug(`Notch: calendar range failed: ${errorMessage(e)}`);
            });
    }

    _removeMatching(prefix) {
        let changed = false;
        for (const id of [...this._events.keys()]) {
            if (id.startsWith(prefix)) changed = this._events.delete(id) || changed;
        }
        return changed;
    }

    _onAddedOrUpdated(args) {
        const [appointments = []] = args ?? [];
        const handledRemovals = new Set();
        let changed = false;
        for (const appointment of appointments) {
            const [id, summary, start, end] = appointment;
            if (typeof id !== 'string') continue;
            // Recurring occurrences share a parent id prefix; drop stale
            // ones first, mirroring GNOME Shell's DBusEventSource handling.
            if (!id.endsWith('\n')) {
                const parentId = id.substring(0, id.lastIndexOf('\n') + 1);
                if (!handledRemovals.has(parentId)) {
                    handledRemovals.add(parentId);
                    this._removeMatching(parentId);
                }
            }
            this._events.set(id, {id, summary: typeof summary === 'string' ? summary : '',
                start, end});
            changed = true;
        }
        if (changed) this.onChange();
    }

    _onRemoved(args) {
        const [ids = []] = args ?? [];
        let changed = false;
        for (const id of ids) changed = this._removeMatching(id) || changed;
        if (changed) this.onChange();
    }

    _onClientDisappeared(args) {
        const [sourceUid = ''] = args ?? [];
        if (this._removeMatching(`${sourceUid}\n`)) this.onChange();
    }

    /** Nearest upcoming event (unix seconds), or null when unavailable/empty. */
    getNext(nowSeconds = Math.floor(Date.now() / 1000)) {
        if (this._proxy && this._proxy.HasCalendars === false) return null;
        return nextCalendarEvent(this._events.values(), nowSeconds);
    }

    destroy() {
        this.dead = true;
        this._ready = false;
        this.cancellable.cancel();
        try { this._proxy?.run_dispose(); } catch { /* already disposed */ }
        this._proxy = null;
        this._events.clear();
    }
}
