"""Small StatusNotifierItem adapter. Only emits fixed commands to its parent."""

import os
import sys
from pathlib import Path

try:
    from gi.repository import Gio, GLib
except ImportError:
    sys.exit("Install python-gobject for the Storybench tray icon.")

watcher = "org.kde.StatusNotifierWatcher"
item = "org.kde.StatusNotifierItem"
menu = "com.canonical.dbusmenu"
icon = str(Path(__file__).resolve().parents[2] / "web/mark.svg")
labels = ["", "Open Storybench", "Show Library", "Quit"]
actions = ["", "open", "library", "quit"]
variant = GLib.Variant
service = f"org.kde.StatusNotifierItem-{os.getpid()}-1"


def pixmap():
    # web/mark.svg in SNI's network-order ARGB, for hosts that only look up
    # IconName in system icon themes. Avoid a dependency on SVG loaders.
    pixels = bytearray()
    for y in range(34):
        for x in range(34):
            tx, ty = x + 0.5, y + 0.5
            outside = max(0, abs(tx - 17) - 8)**2 + max(0, abs(ty - 17) - 8)**2 > 81
            dx = tx - (7 if tx < 17 else 18)
            white = ((0 <= dx <= 9 and abs(ty + dx * 4 / 9 - 14.5) <= 4.5)
                     or (7 <= tx <= 27 and abs(ty + (tx - 7) / 5 - 25) <= 3))
            pixels.extend((0, 0, 0, 0) if outside else (255, 255, 255, 255)
                          if white else (255, 252, 97, 55))
    return [(34, 34, bytes(pixels))]


properties = {
    item: {
        "Category": ("s", "ApplicationStatus"),
        "Id": ("s", "storybench-next"),
        "Title": ("s", "Storybench Next"),
        "Status": ("s", "Active"),
        "IconName": ("s", icon),
        "IconPixmap": ("a(iiay)", pixmap()),
        "ItemIsMenu": ("b", False),
        "WindowId": ("u", 0),
        "Menu": ("o", "/MenuBar"),
    },
    menu: {"Version": ("u", 3), "TextDirection": ("s", "ltr"), "Status": ("s", "normal")},
}
# D-Bus signatures for a static, single-level menu.
methods = {
    item: {
        "Activate": (["i", "i"], []),
        "SecondaryActivate": (["i", "i"], []),
        "ContextMenu": (["i", "i"], []),
        "Scroll": (["i", "s"], []),
    },
    menu: {
        "GetLayout": (["i", "i", "as"], ["u", "(ia{sv}av)"]),
        "GetGroupProperties": (["ai", "as"], ["a(ia{sv})"]),
        "GetProperty": (["i", "s"], ["v"]),
        "Event": (["i", "s", "v", "u"], []),
        "EventGroup": (["a(isvu)"], ["ai"]),
        "AboutToShow": (["i"], ["b"]),
        "AboutToShowGroup": (["ai"], ["ai", "ai"]),
    },
}


def props(index):
    if not index:
        return {"children-display": variant("s", "submenu")}
    return {"label": variant("s", labels[index])}


def dispatch(method, args):
    if method in ("Activate", "SecondaryActivate"):
        print("open" if method == "Activate" else "library")
    elif method == "GetLayout":
        index, depth, _ = args
        children = []
        if not index and depth:
            children = [variant("(ia{sv}av)", (i, props(i), [])) for i in range(1, len(labels))]
        return variant("(u(ia{sv}av))", (1, (index, props(index), children)))
    elif method == "GetGroupProperties":
        ids = args[0] or range(len(labels))
        return variant("(a(ia{sv}))", ([(i, props(i)) for i in ids if 0 <= i < len(labels)],))
    elif method == "GetProperty":
        return variant("(v)", (props(args[0])[args[1]],))
    elif method == "AboutToShow":
        return variant("(b)", (False,))
    elif method == "AboutToShowGroup":
        return variant("(aiai)", ([], []))
    elif method in ("Event", "EventGroup"):
        for index, event, _, _ in ([args] if method == "Event" else args[0]):
            if event == "clicked" and 0 < index < len(actions):
                print(actions[index])
        if method == "EventGroup":
            return variant("(ai)", ([],))
    return None


def call(bus, sender, path, interface, method, params, invocation):
    try:
        invocation.return_value(dispatch(method, params.unpack()))
    except (KeyError, IndexError, ValueError):
        invocation.return_dbus_error("org.freedesktop.DBus.Error.InvalidArgs", "Unknown menu item")


def get_property(bus, sender, path, interface, prop):
    return variant(*properties[interface][prop])


def export(bus, path, interface):
    xml = f'<node><interface name="{interface}">'
    for name, (signature, value) in properties[interface].items():
        xml += f'<property name="{name}" type="{signature}" access="read"/>'
    for name, (arguments, results) in methods[interface].items():
        xml += f'<method name="{name}">'
        for direction, types in (("in", arguments), ("out", results)):
            xml += "".join(f'<arg type="{t}" direction="{direction}"/>' for t in types)
        xml += "</method>"
    info = Gio.DBusNodeInfo.new_for_xml(xml + "</interface></node>")
    bus.register_object(path, info.interfaces[0], call, get_property, None)


def register(bus, name, owner):
    bus.call(owner, "/StatusNotifierWatcher", watcher, "RegisterStatusNotifierItem",
             variant("(s)", (service,)), None, Gio.DBusCallFlags.NONE, 5000)


if __name__ == "__main__":
    try:
        bus = Gio.bus_get_sync(Gio.BusType.SESSION)
    except GLib.Error:
        sys.exit("No desktop session bus. Use the Storybench application menu to quit.")
    export(bus, "/StatusNotifierItem", item)
    export(bus, "/MenuBar", menu)
    def acquired(connection, name):
        Gio.bus_watch_name_on_connection(connection, watcher, Gio.BusNameWatcherFlags.NONE,
                                         register, None)

    Gio.bus_own_name_on_connection(bus, service, Gio.BusNameOwnerFlags.NONE, acquired, None)
    loop = GLib.MainLoop()
    # Do not leave an orphan tray icon if the server is terminated unexpectedly.
    GLib.io_add_watch(sys.stdin, GLib.PRIORITY_DEFAULT, GLib.IO_HUP, lambda *_: loop.quit())
    loop.run()
