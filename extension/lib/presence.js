import Gio from 'gi://Gio';
import {newProxy, errorMessage} from './dbus.js';

const NM_NAME = 'org.freedesktop.NetworkManager';
const NM_PATH = '/org/freedesktop/NetworkManager';
const ACTIVE_FILE = 'org.freedesktop.NetworkManager.Connection.Active.xml';

/**
 * Event-driven sources for the closed-notch status wings: Do Not Disturb
 * (GNOME notifications GSettings) and VPN (NetworkManager active
 * connections). No timers and no polling: a GSettings signal plus
 * g-properties-changed notifications on NetworkManager proxies drive every
 * update. A missing schema or service simply leaves the flag false, and
 * nothing here is watched unless the wings setting is enabled.
 */
export class Presence {
    constructor(directory, onChange) {
        this.directory = directory;
        this.onChange = onChange ?? (() => {});
        this.dead = false;
        this.enabled = false;
        this.dnd = false;
        this.vpn = false;
        this.cancellable = new Gio.Cancellable();
        this._dndSettings = null;
        this._dndSignal = 0;
        this._manager = null;
        this._connections = new Map(); // object path -> proxy (null while loading)
    }

    setEnabled(enabled) {
        enabled = !!enabled;
        if (this.dead || enabled === this.enabled) return;
        this.enabled = enabled;
        if (enabled) {
            this._watchDnd();
            this._connectManager();
        } else {
            this._unwatchDnd();
            this._disconnectManager();
            this._setDnd(false);
            this._setVpn(false);
        }
    }

    _watchDnd() {
        try {
            const source = Gio.SettingsSchemaSource.get_default();
            if (!source.lookup('org.gnome.desktop.notifications', true)) return;
            this._dndSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
            this._syncDnd();
            this._dndSignal = this._dndSettings.connect('changed::show-banners',
                () => this._syncDnd());
        } catch (e) {
            if (!this.dead) console.debug(`Notch: Do Not Disturb wing unavailable: ${errorMessage(e)}`);
        }
    }

    _unwatchDnd() {
        if (this._dndSignal && this._dndSettings) {
            try { this._dndSettings.disconnect(this._dndSignal); } catch { /* already disconnected */ }
        }
        this._dndSignal = 0;
        this._dndSettings = null;
    }

    _syncDnd() {
        try {
            this._setDnd(!this._dndSettings.get_boolean('show-banners'));
        } catch { /* schema vanished; keep the last known state */ }
    }

    async _connectManager() {
        try {
            this._manager = await newProxy(this.directory, 'org.freedesktop.NetworkManager.xml',
                NM_NAME, NM_PATH, this.cancellable, Gio.DBusProxyFlags.NONE, Gio.DBus.system);
            if (this.dead || !this.enabled) {
                this._disconnectManager();
                return;
            }
            this._manager.connectObject('g-properties-changed', (_proxy, changed) => {
                let relevant = true;
                try { relevant = !!changed.lookup_value('ActiveConnections', null); }
                catch { /* fall through and resync unconditionally */ }
                if (relevant) this._syncConnections();
            }, this);
            this._syncConnections();
        } catch (e) {
            if (!this.dead) console.debug(`Notch: VPN wing unavailable: ${errorMessage(e)}`);
        }
    }

    _syncConnections() {
        if (!this._manager) return;
        const paths = this._manager.ActiveConnections ?? [];
        for (const [path, proxy] of [...this._connections]) {
            if (!paths.includes(path)) {
                this._dropConnection(proxy);
                this._connections.delete(path);
            }
        }
        for (const path of paths) {
            if (!this._connections.has(path)) this._watchConnection(path);
        }
        this._recomputeVpn();
    }

    _watchConnection(path) {
        this._connections.set(path, null);
        newProxy(this.directory, ACTIVE_FILE, NM_NAME, path, this.cancellable,
            Gio.DBusProxyFlags.NONE, Gio.DBus.system).then(proxy => {
            if (this.dead || !this.enabled || !this._connections.has(path)) {
                try { proxy.run_dispose(); } catch { /* already disposed */ }
                return;
            }
            this._connections.set(path, proxy);
            proxy.connectObject('g-properties-changed', () => this._recomputeVpn(), this);
            this._recomputeVpn();
        }).catch(() => {
            if (this._connections.get(path) === null) this._connections.delete(path);
        });
    }

    _recomputeVpn() {
        let vpn = false;
        for (const proxy of this._connections.values()) {
            // State 2 is NM's activated state; a connecting VPN does not count yet.
            if (proxy?.Vpn === true && proxy.State === 2) vpn = true;
        }
        this._setVpn(vpn);
    }

    _dropConnection(proxy) {
        if (!proxy) return;
        proxy.disconnectObject(this);
        try { proxy.run_dispose(); } catch { /* already disposed */ }
    }

    _disconnectManager() {
        if (this._manager) {
            this._manager.disconnectObject(this);
            try { this._manager.run_dispose(); } catch { /* already disposed */ }
            this._manager = null;
        }
        for (const proxy of this._connections.values()) this._dropConnection(proxy);
        this._connections.clear();
    }

    _setDnd(value) {
        if (this.dnd === value) return;
        this.dnd = value;
        if (!this.dead) this.onChange();
    }

    _setVpn(value) {
        if (this.vpn === value) return;
        this.vpn = value;
        if (!this.dead) this.onChange();
    }

    destroy() {
        this.dead = true;
        this.enabled = false;
        this._unwatchDnd();
        this._disconnectManager();
        this.cancellable.cancel();
    }
}
