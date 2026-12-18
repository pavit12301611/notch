import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {cpuSample, memorySample, networkSample, defaultRouteInterface, chargingStarted,
    chargeComplete, lowBatteryCrossed} from './model.js';
import {newProxy, errorMessage} from './dbus.js';

function read(path) {
    try {
        const [ok, contents] = Gio.File.new_for_path(path).load_contents(null);
        if (ok) return new TextDecoder().decode(contents);
    } catch (e) {
        console.debug(`Notch: failed to read ${path} via Gio: ${errorMessage(e)}`);
    }
    try {
        const [ok, contents] = GLib.file_get_contents(path);
        if (ok) return new TextDecoder().decode(contents);
    } catch (e) {
        console.debug(`Notch: failed to read ${path} via GLib: ${errorMessage(e)}`);
    }
    return '';
}

/** No worker process and no sampling while the System page is hidden. */
export class Diagnostics {
    constructor(directory, onUpdate, onChargeStart = null, onBatteryCue = null) {
        this.directory = directory;
        this.onUpdate = onUpdate;
        this.onChargeStart = onChargeStart;
        this.onBatteryCue = onBatteryCue;
        this._batteryInitialized = false;
        this.cancellable = new Gio.Cancellable();
        this.dead = false;
        this.timer = 0;
        this.warmupTimer = 0;
        this.previousCpu = null;
        this.previousNetwork = null;
        this.previousTime = 0;
        this.battery = {available: false, percent: null, state: 0, watts: null};
    }

    async start() {
        try {
            this.proxy = await newProxy(this.directory, 'org.freedesktop.UPower.Device.xml',
                'org.freedesktop.UPower', '/org/freedesktop/UPower/devices/DisplayDevice',
                this.cancellable, Gio.DBusProxyFlags.NONE, Gio.DBus.system);
            if (this.dead) return;
            this.proxy.connectObject('g-properties-changed', () => this.updateBattery(), this);
            this.updateBattery();
        } catch (e) {
            if (!this.dead) console.debug(`Notch: battery unavailable: ${errorMessage(e)}`);
        }
    }

    updateBattery() {
        const p = this.proxy;
        const previous = this.battery;
        const next = {available: !!p && p.Type === 2 && !!p.IsPresent,
            percent: p?.Percentage ?? null, state: p?.State ?? 0, watts: p?.EnergyRate ?? null};
        const started = this._batteryInitialized && chargingStarted(previous, next);
        const completed = this._batteryInitialized && chargeComplete(previous, next);
        const low = this._batteryInitialized && lowBatteryCrossed(previous, next);
        this.battery = next;
        this._batteryInitialized = true;
        if (started) this.onChargeStart?.(next);
        if (completed) this.onBatteryCue?.('charge-complete', next);
        if (low) this.onBatteryCue?.('low-battery', next);
        this.onUpdate();
    }

    setActive(active) {
        if (active && !this.timer && !this.dead) {
            this.previousCpu = null;
            this.previousNetwork = null;
            this.previousTime = 0;
            this.sample();
            this.warmupTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
                this.warmupTimer = 0;
                if (!this.dead && this.timer) this.sample();
                return GLib.SOURCE_REMOVE;
            });
            this.timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
                if (!this.dead) this.sample();
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!active) {
            if (this.warmupTimer) {
                GLib.source_remove(this.warmupTimer);
                this.warmupTimer = 0;
            }
            if (this.timer) {
                GLib.source_remove(this.timer);
                this.timer = 0;
            }
        }
    }

    sample() {
        if (this.dead) return;
        const now = GLib.get_monotonic_time();
        const elapsed = this.previousTime ? (now - this.previousTime) / 1e6 : 1;
        const cpu = cpuSample(read('/proc/stat'), this.previousCpu);
        const memory = memorySample(read('/proc/meminfo'));
        const route = defaultRouteInterface(read('/proc/net/route'));
        const network = networkSample(read('/proc/net/dev'), this.previousNetwork, elapsed, route);
        this.previousCpu = cpu.raw ?? this.previousCpu;
        this.previousNetwork = network.raw ?? this.previousNetwork;
        this.previousTime = now;
        this.values = {cpu, memory, network, battery: this.battery};
        this.onUpdate();
    }

    destroy() {
        this.dead = true;
        this.setActive(false);
        this.cancellable.cancel();
        this.proxy?.disconnectObject(this);
        this.proxy = null;
    }
}
