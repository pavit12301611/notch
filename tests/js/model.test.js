import test from 'node:test';
import assert from 'node:assert/strict';
import {clamp, notchGeometry, containsPoint, PAGE_SIZES, surfaceRadii} from '../../extension/lib/geometry.js';
import {contentLayout, headerMode, headerLayout, statColumns, availableOpenSize} from '../../extension/lib/layout.js';
import {SpringValue, SpringGeometry, SPRING_PROFILES, easeOutCubic} from '../../extension/lib/spring.js';
import {NotificationBridge} from '../../extension/lib/notifications.js';
import {cpuSample, memorySample, networkSample, defaultRouteInterface,
    formatBytes, plainText, previewText, countNotifications, chargingStarted,
    chargeComplete, lowBatteryCrossed, LOW_BATTERY_PERCENT, closedWings,
    calendarMonth, shiftCalendarMonth, rotatedWeekdays, isoDay,
    nextCalendarEvent} from '../../extension/lib/model.js';

const monitor = {x: 0, y: 0, width: 1920, height: 1080};
const options = {collapsedWidth: 240, collapsedHeight: 34, expandedWidth: 720, expandedHeight: 440,
    placement: 'top-center', floatingMargin: 12, horizontalOffset: 0, panelHeight: 32};

test('geometry uses logical pixels, centers and clamps to the monitor', () => {
    const legacy = notchGeometry(monitor, options);
    assert.equal(legacy.x, 840);
    assert.equal(legacy.y, 38);
    assert.equal(legacy.width, 240);
    assert.equal(legacy.height, 34);
    assert.deepEqual(notchGeometry({...monitor, x: 1920}, options).x, 2760);
    assert.equal(notchGeometry(monitor, {...options, placement: 'panel'}).y, 0);
    assert.equal(notchGeometry(monitor, {...options, placement: 'floating'}).y, 12);
    const tiny = notchGeometry({x: 0, y: 0, width: 200, height: 100}, options, true);
    assert.ok(tiny.x >= 0 && tiny.x + tiny.width <= 200);
    assert.ok(tiny.y >= 0 && tiny.y + tiny.height <= 100);
    assert.equal(clamp(99, 0, 10), 10);
    assert.ok(containsPoint({x: 0, y: 0, width: 10, height: 10}, 0, 0));
    assert.ok(!containsPoint({x: 0, y: 0, width: 10, height: 10}, 10, 0));
});

test('charging badge triggers only on a real plug-in transition', () => {
    const battery = state => ({available: true, percent: 42, state});
    assert.equal(chargingStarted(null, battery(1)), false);
    assert.equal(chargingStarted(battery(2), battery(1)), true);
    assert.equal(chargingStarted(battery(6), battery(1)), true);
    assert.equal(chargingStarted(battery(5), battery(1)), true);
    assert.equal(chargingStarted(battery(1), battery(1)), false);
    assert.equal(chargingStarted(battery(4), battery(1)), false);
    assert.equal(chargingStarted(battery(2), battery(2)), false);
    assert.equal(chargingStarted({available: false, state: 2}, battery(1)), false);
    assert.equal(chargingStarted(battery(2), {available: false, state: 1}), false);
});

test('battery cues fire once on charge-complete and low-battery crossings', () => {
    const battery = (state, percent) => ({available: true, state, percent});
    assert.equal(chargeComplete(null, battery(4, 100)), false);
    assert.equal(chargeComplete(battery(1, 99), battery(4, 100)), true);
    assert.equal(chargeComplete(battery(5, 98), battery(4, 100)), true);
    assert.equal(chargeComplete(battery(4, 100), battery(4, 100)), false);
    assert.equal(chargeComplete(battery(2, 50), battery(4, 90)), false);
    assert.equal(lowBatteryCrossed(battery(2, 25), battery(2, 20)), true);
    assert.equal(lowBatteryCrossed(battery(2, 21), battery(6, 19)), true);
    assert.equal(lowBatteryCrossed(battery(2, 20), battery(2, 19)), false);
    assert.equal(lowBatteryCrossed(battery(2, 30), battery(1, 19)), false);
    assert.equal(lowBatteryCrossed(null, battery(2, 10)), false);
    assert.equal(lowBatteryCrossed(battery(2, 30), {available: false, state: 2, percent: 10}), false);
    assert.equal(LOW_BATTERY_PERCENT, 20);
});

test('closed wings select DND, VPN and low battery only beside a visible clock', () => {
    const battery = (state, percent) => ({available: true, state, percent});
    assert.deepEqual(closedWings(), {left: [], right: []});
    assert.deepEqual(closedWings({idleClock: false, dnd: true, vpn: true, battery: battery(2, 10)}),
        {left: [], right: []});
    const both = closedWings({dnd: true, vpn: true, battery: battery(2, 18)});
    assert.deepEqual(both.left.map(wing => wing.id), ['dnd', 'vpn']);
    assert.equal(both.right[0].text, '18%');
    assert.equal(closedWings({battery: battery(1, 10)}).right.length, 0);
    assert.equal(closedWings({battery: battery(2, 21)}).right.length, 0);
    assert.equal(closedWings({battery: {available: false, state: 2, percent: 5}}).right.length, 0);
});

test('calendar grids pad adjacent months, flag today and roll months over years', () => {
    // Feb 2024 is a leap month starting on a Thursday.
    const feb = calendarMonth(2024, 1, 1, '2024-02-14');
    assert.equal(feb.weeks.length, 5);
    assert.deepEqual(feb.weeks[0].slice(0, 3).map(cell => cell.iso),
        ['2024-01-29', '2024-01-30', '2024-01-31']);
    assert.equal(feb.weeks[0][0].inMonth, false);
    const today = feb.weeks.flat().find(cell => cell.isToday);
    assert.equal(today.iso, '2024-02-14');
    assert.equal(today.day, 14);
    assert.equal(feb.weeks.flat().filter(cell => cell.inMonth).length, 29);
    assert.equal(calendarMonth(2024, 1, 0).weeks[0][0].iso, '2024-01-28');
    assert.deepEqual(shiftCalendarMonth(2024, 11, 1), {year: 2025, month: 0});
    assert.deepEqual(shiftCalendarMonth(2024, 0, -1), {year: 2023, month: 11});
    assert.deepEqual(rotatedWeekdays(1), [1, 2, 3, 4, 5, 6, 0]);
    assert.deepEqual(rotatedWeekdays(0), [0, 1, 2, 3, 4, 5, 6]);
    assert.equal(isoDay(2024, 0, 5), '2024-01-05');
});

test('next event picks the ongoing or nearest upcoming event', () => {
    const events = [
        {summary: 'Past', start: 100, end: 200},
        {summary: 'Later', start: 1000, end: 1100},
        {summary: 'Ongoing', start: 400, end: 600},
    ];
    assert.equal(nextCalendarEvent(events, 500).summary, 'Ongoing');
    assert.equal(nextCalendarEvent(events, 700).summary, 'Later');
    assert.equal(nextCalendarEvent(events, 2000), null);
    assert.equal(nextCalendarEvent(null, 0), null);
    assert.equal(nextCalendarEvent([{summary: 'Bad', start: NaN, end: 5}], 0), null);
});

test('home page height follows the calendar setting', () => {
    const mac = {...options, placement: 'panel', collapsedWidth: 185,
        expandedWidth: 640, expandedHeight: 480, tab: 'home'};
    assert.equal(notchGeometry(monitor, mac, true).height, PAGE_SIZES.home.height);
    assert.equal(notchGeometry(monitor, {...mac, homeCalendar: false}, true).height, 220);
});

test('header budget keeps settings and close inside the notch', () => {
    for (const width of [164, 194, 220, 300, 359, 360, 480, 559, 560, 600, 800]) {
        for (const textScale of [0.8, 1, 1.25, 1.5, 2]) {
            const hl = headerLayout(width, textScale);
            assert.ok(hl.requiredWidth <= width,
                `header ${hl.mode} needs ${hl.requiredWidth}px in ${width}px @${textScale}`);
            assert.equal(hl.showSettings, !hl.ultra);
            assert.equal(hl.controlsWidth, hl.gutter);
        }
    }
    assert.equal(headerLayout(600, 1).mode, 'labels');
    assert.equal(headerLayout(600, 1.25).mode, 'icons');
    assert.equal(headerLayout(450, 0.8).mode, 'icons');
    assert.equal(headerLayout(300, 1).ultra, true);
});

test('CPU deltas exclude guest double-counting and handle first sample/reset', () => {
    const first = cpuSample('cpu  10 0 10 70 10 0 0 0 5 0\ncpu0 1 2 3');
    assert.equal(first.percent, null);
    assert.equal(first.raw.total, 100);
    const second = cpuSample('cpu  20 0 20 140 20 0 0 0 10 0', first.raw);
    assert.ok(Math.abs(second.percent - 20) < 1e-9);
    const sevenCols = cpuSample('cpu  20 0 20 140 20 0 0', first.raw);
    assert.ok(Math.abs(sevenCols.percent - 20) < 1e-9);
    assert.equal(cpuSample('cpu  1 0 0 1 0', first.raw).percent, null);
    assert.equal(cpuSample('garbage').percent, null);
});

test('RAM uses MemAvailable rather than MemFree and supports fallback', () => {
    const result = memorySample('MemTotal: 1000 kB\nMemFree: 100 kB\nMemAvailable: 400 kB\n');
    assert.equal(result.percent, 60);
    assert.equal(result.used, 600 * 1024);
    const fallback = memorySample('MemTotal: 1000 kB\nMemFree: 100 kB\nBuffers: 100 kB\nCached: 200 KB\n');
    assert.equal(fallback.percent, 60);
    assert.equal(memorySample('MemTotal: 0 kB').percent, null);
});

test('network rates use elapsed time, hex/VPN default routes and reject counter resets', () => {
    const text = 'Inter-| Receive | Transmit\n face | bytes ...\neth0: 100 0 0 0 0 0 0 0 300 0 0 0 0 0 0 0\nlo: 999 0 0 0 0 0 0 0 999 0 0 0 0 0 0 0';
    const first = networkSample(text);
    assert.deepEqual(first.raw, {rx: 100, tx: 300, interface: 'eth0'});
    const nextText = 'Inter-| Receive | Transmit\n face | bytes ...\neth0: 300 0 0 0 0 0 0 0 600 0 0 0 0 0 0 0\nlo: 999 0 0 0 0 0 0 0 999 0 0 0 0 0 0 0';
    const second = networkSample(nextText, first.raw, 2);
    assert.equal(second.download, 100);
    assert.equal(second.upload, 150);
    assert.equal(networkSample(text, {rx: 9999, tx: 9999, interface: 'eth0'}).download, null);
    const offline = networkSample('Inter-| Receive | Transmit\n face | bytes ...\nlo: 999 0 0 0 0 0 0 0 999 0 0 0 0 0 0 0');
    assert.equal(offline.raw, null);
    assert.equal(offline.download, null);
    assert.equal(defaultRouteInterface('Iface Destination Gateway Flags RefCnt Use Metric Mask\nwlan0 00000000 0100A8C0 0003 0 0 100 00000000'), 'wlan0');
    assert.equal(defaultRouteInterface('Iface Destination Gateway Flags RefCnt Use Metric Mask\nwlp0s20f3 00000000 0100A8C0 000B 0 0 600 00000000'), 'wlp0s20f3');
    assert.equal(defaultRouteInterface('Iface Destination Gateway Flags RefCnt Use Metric Mask\nenp3s0 00000000 0100A8C0 0013 0 0 100 00000000'), 'enp3s0');
    assert.equal(defaultRouteInterface('Iface Destination Gateway Flags RefCnt Use Metric Mask\ntun0 00000000 00000000 0001 0 0 50 00000000'), 'tun0');
});

test('formatting is stable for missing values and boundaries', () => {
    assert.equal(formatBytes(null), '—');
    assert.equal(formatBytes(1024, '/s'), '1.0 KiB/s');
});


test('MacBook notch attaches to the top edge and expands around the same center', () => {
    const mac = {...options, placement: 'panel', collapsedWidth: 185, collapsedHeight: 32,
        expandedWidth: 640, expandedHeight: 480, matchPanelHeight: true, tab: 'home'};
    const closed = notchGeometry(monitor, mac, false);
    const open = notchGeometry(monitor, mac, true);
    assert.equal(closed.y, 0);
    assert.equal(open.y, 0);
    assert.ok(Math.abs((closed.x + closed.width / 2) - (open.x + open.width / 2)) <= 0.5);
    assert.equal(closed.width, 185);
    assert.equal(open.width, 640);
    assert.equal(open.height, PAGE_SIZES.home.height);
    assert.equal(closed.topRadius, 6);
    assert.equal(open.topRadius, 19);
    assert.equal(closed.bottomRadius, 14);
    assert.equal(open.bottomRadius, 24);
    assert.equal(notchGeometry(monitor, {...mac, mediaWings: true}, false).width, closed.width);
    const hover = notchGeometry(monitor, {...mac, hovered: true}, false);
    assert.equal(hover.width, closed.width + 12);
    assert.equal(hover.height, closed.height + 4);
    const peek = notchGeometry(monitor, mac, false, 'peek');
    assert.equal(peek.width, 440);
    assert.equal(peek.height, 32 + 112);
    const hidpi = notchGeometry(monitor, {...mac, cssScale: 2}, false);
    assert.equal(hidpi.width, 370);
    assert.equal(hidpi.topRadius, 12);
});


test('spring converges, survives retargeting and snaps for reduced motion', () => {
    const spring = new SpringValue(0, SPRING_PROFILES.open);
    spring.setTarget(100);
    let overshoot = 0;
    for (let i = 0; i < 240; i++) overshoot = Math.max(overshoot, spring.step(1 / 60));
    assert.ok(overshoot > 100 && overshoot < 115);
    assert.ok(spring.settled);
    assert.equal(spring.value, 100);
    spring.setTarget(0, SPRING_PROFILES.close);
    spring.step(0.2);
    assert.ok(Number.isFinite(spring.value));
    spring.snap(42);
    assert.equal(spring.velocity, 0);
    const geometry = new SpringGeometry({x: 0, y: 0, width: 185, height: 32, topRadius: 6, bottomRadius: 14});
    geometry.setTarget({x: 0, y: 0, width: 640, height: 210, topRadius: 19, bottomRadius: 24}, SPRING_PROFILES.open);
    for (let i = 0; i < 240; i++) geometry.step(1 / 60);
    assert.ok(geometry.settled);
    assert.equal(easeOutCubic(0), 0);
    assert.equal(easeOutCubic(1), 1);
    assert.deepEqual(surfaceRadii('closed', {adaptiveCorners: false, cornerRadius: 20}).bottomRadius, 20);
});

test('notification bridge intercepts only ordinary banners and restores the tray', () => {
    const original = () => { fallback++; };
    let fallback = 0;
    const tray = {_notificationQueue: [], connectObject() {}, disconnectObject() {},
        getSources: () => [], emit() {}, count: 0, _showNotification: original};
    const injections = {overrideMethod(object, name, create) { object[name] = create(original); },
        restoreMethod(object, name) { object[name] = original; }};
    const seen = [];
    const bridge = new NotificationBridge({tray, injections, canHandle: () => true,
        onActive: n => seen.push(n), onFallback: () => {}});
    bridge.configure(true, true);
    const ordinary = {urgency: 1, acknowledged: false, playSound() { this.sounded = true; }};
    tray._notificationQueue.push(ordinary);
    tray._showNotification();
    assert.equal(ordinary.acknowledged, true);
    assert.equal(ordinary.sounded, true);
    assert.equal(tray._notificationQueue.length, 0);
    assert.equal(seen.at(-1), ordinary);
    const critical = {urgency: 2};
    tray._notificationQueue.push(critical);
    tray._showNotification();
    assert.equal(fallback, 1);
    bridge.destroy();
    assert.equal(tray._showNotification, original);
});

test('notification markup is rendered as plain text', () => {
    assert.equal(plainText('<b>Hello</b> &amp; <i>world</i><br/>next'), 'Hello & world next');
    assert.equal(plainText(null), '');
});


test('adaptive layout fits the actual notch rectangle and collapses labels before truncation', () => {
    const options = {cssScale: 1, layoutScale: 1, panelHeight: 32, placement: 'panel'};
    for (const monitor of [{width: 1920, height: 1080}, {width: 1366, height: 768},
        {width: 800, height: 600}, {width: 500, height: 400}, {width: 360, height: 640}]) {
        const rect = notchGeometry({...monitor, x: 0, y: 0}, {...options, tab: 'system'}, true);
        const layout = contentLayout(rect, options);
        assert.ok(layout.width * layout.scale <= rect.width + 0.001);
        assert.ok(layout.height * layout.scale <= rect.height - options.panelHeight + 0.001);
        assert.ok(layout.pageHeight > 0);
        assert.ok(rect.x >= 0 && rect.x + rect.width <= monitor.width);
    }
    assert.equal(headerMode(800), 'labels');
    assert.equal(headerMode(640), 'labels');
    assert.equal(headerMode(560), 'labels');
    assert.equal(headerMode(480), 'icons');
    assert.equal(headerMode(320), 'icons');
    assert.equal(statColumns(640), 2);
    assert.equal(statColumns(480), 2);
    assert.equal(statColumns(300), 1);
    const hidpi = {cssScale: 2, layoutScale: 1.25, panelHeight: 64, placement: 'panel'};
    const rect = notchGeometry({x: 0, y: 0, width: 1366, height: 768}, {...hidpi, tab: 'home'}, true);
    const layout = contentLayout(rect, hidpi);
    assert.ok(layout.width * layout.scale <= rect.width);
    assert.ok(layout.height * layout.scale <= rect.height - 64);
    const available = availableOpenSize({width: 500, height: 400}, options);
    assert.ok(available.width < 500 && available.height < 400);
    const largeText = {cssScale: 1, layoutScale: 2, contentScale: 1, textScale: 2, panelHeight: 32, placement: 'panel'};
    const largeRect = notchGeometry({x: 0, y: 0, width: 1920, height: 1080}, {...largeText, tab: 'home'}, true);
    const largeLayout = contentLayout(largeRect, largeText);
    assert.ok(largeLayout.width * largeLayout.scale <= largeRect.width);
    assert.ok(largeLayout.effectiveWidth < largeLayout.width);
    assert.equal(largeLayout.layoutScale, 1);
});

test('notification previews stay compact but reveal the full body on demand', () => {
    const short = previewText('<b>Hello</b> world', 140);
    assert.equal(short.text, 'Hello world');
    assert.equal(short.truncated, false);
    const long = previewText('x'.repeat(200), 140);
    assert.equal(long.truncated, true);
    assert.equal(long.text.length, 141);
    assert.ok(long.text.endsWith('…'));
    assert.equal(countNotifications([{notifications: [1, 2]}, {notifications: []}, {}]), 2);
    assert.equal(countNotifications(null), 0);
});
