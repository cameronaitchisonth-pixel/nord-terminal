// Tablet Switcher: a top bar button that maps drawing tablets to one monitor at a time.
//
// Left click (or scroll down): next step. Right click (or scroll up): previous step.
// Steps: monitor 1, 2, ... N (numbered left to right), then all monitors, then back to 1.
//
// It writes GNOME's own per-tablet setting (org.gnome.desktop.peripherals.tablet `output`,
// the same one Settings > Wacom Tablet > "Map to Monitor" uses), so GNOME applies it, it
// survives unplugging the tablet and logging out, and "Keep aspect ratio" in Settings still
// works. The button only shows while a tablet is connected.
//
// With OpenTabletDriver, it also runs ~/.local/bin/otd-fit-screen after login and after the
// monitors change (docking, undocking): OpenTabletDriver sizes its virtual pen to the screen
// once, when it starts, and a stale size pins part of the tablet to a screen edge.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

const TABLET_SCHEMA = 'org.gnome.desktop.peripherals.tablet';
const TABLETS_PATH = '/org/gnome/desktop/peripherals/tablets/';
const TABLET_TYPES = [
    Clutter.InputDeviceType.TABLET_DEVICE,
    Clutter.InputDeviceType.PEN_DEVICE,
    Clutter.InputDeviceType.ERASER_DEVICE,
    Clutter.InputDeviceType.CURSOR_DEVICE,
];
const ICON = 'input-tablet-symbolic';
const FIT_SCREEN = GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'otd-fit-screen']);

const TabletButton = GObject.registerClass(
class TabletButton extends PanelMenu.Button {
    _init(onStep) {
        super._init(0.0, 'Tablet Switcher', true);
        this._onStep = onStep;
        const box = new St.BoxLayout({style_class: 'panel-status-menu-box'});
        box.add_child(new St.Icon({icon_name: ICON, style_class: 'system-status-icon'}));
        this._label = new St.Label({
            text: 'All',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'tablet-switcher-label',
        });
        box.add_child(this._label);
        this.add_child(box);
    }

    setLabel(text) {
        this._label.text = text;
    }

    vfunc_event(event) {
        const type = event.type();
        if (type === Clutter.EventType.BUTTON_RELEASE || type === Clutter.EventType.TOUCH_END) {
            const back = type === Clutter.EventType.BUTTON_RELEASE && event.get_button() === Clutter.BUTTON_SECONDARY;
            this._onStep(back ? -1 : 1);
            return Clutter.EVENT_STOP;
        }
        if (type === Clutter.EventType.SCROLL) {
            const dir = event.get_scroll_direction();
            if (dir === Clutter.ScrollDirection.UP)
                this._onStep(-1);
            else if (dir === Clutter.ScrollDirection.DOWN)
                this._onStep(1);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }
});

export default class TabletSwitcherExtension extends Extension {
    enable() {
        this._monitors = [];   // sorted left to right: {x, y, vendor, product, serial, name}
        this._tablets = new Map();   // "vvvv:pppp" -> Gio.Settings
        this._signals = [];
        this._fitTimer = 0;

        this._button = new TabletButton(dir => this._step(dir));
        Main.panel.addToStatusArea(this.uuid, this._button, 0, 'right');

        const seat = Clutter.get_default_backend().get_default_seat();
        this._connect(seat, 'device-added', () => this._refreshTablets());
        this._connect(seat, 'device-removed', () => this._refreshTablets());
        this._connect(Main.layoutManager, 'monitors-changed', () => {
            this._refreshMonitors();
            this._fitOtdLater(3);
        });

        this._refreshTablets();
        this._refreshMonitors();
        this._fitOtdLater(5);   // after login the dock's monitors can take a few seconds
    }

    disable() {
        if (this._fitTimer)
            GLib.source_remove(this._fitTimer);
        this._fitTimer = 0;
        for (const [obj, id] of this._signals)
            obj.disconnect(id);
        this._signals = [];
        for (const settings of this._tablets.values())
            settings.run_dispose();
        this._tablets = null;
        this._button?.destroy();
        this._button = null;
        this._monitors = null;
    }

    _connect(obj, signal, handler) {
        this._signals.push([obj, obj.connect(signal, handler)]);
    }

    // Once the monitor layout has settled, let otd-fit-screen resize OpenTabletDriver's virtual
    // pen if the screen changed (it does nothing when OpenTabletDriver isn't running)
    _fitOtdLater(seconds) {
        if (this._fitTimer)
            GLib.source_remove(this._fitTimer);
        this._fitTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            this._fitTimer = 0;
            if (GLib.file_test(FIT_SCREEN, GLib.FileTest.IS_EXECUTABLE)) {
                try {
                    Gio.Subprocess.new([FIT_SCREEN],
                        Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);
                } catch (e) {
                    logError(e, 'Tablet Switcher: could not run otd-fit-screen');
                }
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    // Every connected tablet, by USB vendor:product (the key GNOME stores its settings under)
    _refreshTablets() {
        const seat = Clutter.get_default_backend().get_default_seat();
        const found = new Set();
        for (const dev of seat.list_devices()) {
            if (dev.get_device_mode() === Clutter.InputMode.LOGICAL || !TABLET_TYPES.includes(dev.get_device_type()))
                continue;
            const vendor = dev.get_vendor_id(), product = dev.get_product_id();
            if (vendor && product)
                found.add(`${vendor}:${product}`.toLowerCase());
        }
        for (const [id, settings] of this._tablets) {
            if (found.has(id))
                continue;
            for (const [obj, sid] of this._signals) {
                if (obj === settings)
                    obj.disconnect(sid);
            }
            this._signals = this._signals.filter(([obj]) => obj !== settings);
            settings.run_dispose();
            this._tablets.delete(id);
        }
        for (const id of found) {
            if (this._tablets.has(id))
                continue;
            const settings = new Gio.Settings({schema_id: TABLET_SCHEMA, path: `${TABLETS_PATH}${id}/`});
            this._connect(settings, 'changed::output', () => this._updateLabel());   // e.g. changed in Settings
            this._tablets.set(id, settings);
        }
        this._button.visible = this._tablets.size > 0;
        this._updateLabel();
    }

    // Monitors with the EDID identity GNOME matches tablets against, numbered left to right
    _refreshMonitors() {
        Gio.DBus.session.call('org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig',
            'org.gnome.Mutter.DisplayConfig', 'GetCurrentState', null, null,
            Gio.DBusCallFlags.NONE, -1, null, (conn, res) => {
                if (!this._button)
                    return;
                try {
                    const [, monitors, logical] = conn.call_finish(res).recursiveUnpack();
                    const names = new Map(monitors.map(([spec, , props]) => [spec[0], props['display-name'] ?? spec[0]]));
                    this._monitors = logical.map(([x, y, , , , specs]) => {
                        const [connector, vendor, product, serial] = specs[0];
                        return {x, y, vendor, product, serial, name: names.get(connector)};
                    }).sort((a, b) => a.x - b.x || a.y - b.y);
                } catch (e) {
                    logError(e, 'Tablet Switcher: could not read the monitor list');
                    this._monitors = [];
                }
                this._updateLabel();
            });
    }

    // Index of the monitor the tablets are mapped to, or -1 for all monitors
    _current() {
        const first = this._tablets.values().next().value;
        if (!first)
            return -1;
        const [vendor, product, serial] = first.get_strv('output');
        return this._monitors.findIndex(m => m.vendor === vendor && m.product === product && m.serial === serial);
    }

    _updateLabel() {
        const i = this._current();
        this._button?.setLabel(i < 0 ? 'All' : `${i + 1}`);
    }

    _step(dir) {
        const n = this._monitors.length;
        if (!n || !this._tablets.size)
            return;
        // Positions 0..n-1 are monitors, n is "all"; walk them in a circle
        let pos = this._current();
        if (pos < 0)
            pos = n;
        pos = (pos + dir + n + 1) % (n + 1);

        for (const settings of this._tablets.values()) {
            if (pos === n)
                settings.reset('output');
            else
                settings.set_strv('output', [this._monitors[pos].vendor, this._monitors[pos].product, this._monitors[pos].serial]);
        }
        this._updateLabel();
        this._announce(pos === n ? null : this._monitors[pos], pos);
    }

    // Brief on-screen message on the monitor the tablet now covers (on every monitor for "all")
    _announce(monitor, pos) {
        const icon = Gio.ThemedIcon.new(ICON);
        if (!monitor) {
            Main.osdWindowManager.show(-1, icon, 'Tablet: all monitors');
            return;
        }
        const index = Main.layoutManager.monitors.findIndex(m => m.x === monitor.x && m.y === monitor.y);
        Main.osdWindowManager.show(index, icon, `Tablet: monitor ${pos + 1} of ${this._monitors.length}\n${monitor.name}`);
    }
}
