"""Linux application menu and tray supervisor for the native Storybench CLI."""

import fcntl
import os
from pathlib import Path
import selectors
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time

resources = Path(__file__).resolve().parents[2]
storybench = resources / "storybench"
base = Path.home() / ".local/share/storybench-next"
endpoint = base / "desktop.sock"


def desktop_entry(current):
    if "\r" in current or "\n" in current:
        raise ValueError("Unsupported home directory")
    script = current + "/scripts/linux/desktop.py"
    quoted = "".join("\\" + char if char in '"$`\\' else char for char in script)
    quoted = quoted.replace("\\", "\\\\").replace("%", "%%")
    command = f'/usr/bin/python3 -IB "{quoted}"'
    icon = (current + "/web/mark.svg").replace("\\", "\\\\")
    return f"""[Desktop Entry]
Type=Application
Name=Storybench Next
Comment=Plan and review videos and slide decks
Icon={icon}
Exec={command}
Terminal=false
StartupNotify=false
Categories=AudioVideo;Video;
Actions=Library;Quit;

[Desktop Action Library]
Name=Show Library
Exec={command} library

[Desktop Action Quit]
Name=Quit
Exec={command} quit"""


def open_local(target):
    subprocess.Popen(["xdg-open", target], stdin=subprocess.DEVNULL,
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                     start_new_session=True)


def command_args(root, port):
    return ["--root", root, "--port", str(port)]


def probe(root, port):
    result = subprocess.run([storybench, "probe", *command_args(root, port)],
                            capture_output=True, text=True, check=False)
    if result.returncode:
        raise RuntimeError(result.stderr.strip() or "Storybench could not check its port.")
    state = result.stdout.strip()
    if state not in ("start", "open"):
        raise RuntimeError("Unexpected response from Storybench probe.")
    return state


def discard_socket(original):
    try:
        current = endpoint.lstat()
        if (current.st_dev, current.st_ino) == (original.st_dev, original.st_ino):
            endpoint.unlink()
    except FileNotFoundError:
        pass


def remote(command):
    try:
        original = endpoint.lstat()
    except FileNotFoundError:
        return False
    if not stat.S_ISSOCK(original.st_mode) or original.st_uid != os.getuid():
        raise RuntimeError(f"Unexpected file at {endpoint}")
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(8)
        try:
            client.connect(str(endpoint))
        except (ConnectionRefusedError, FileNotFoundError):
            discard_socket(original)
            return False
        try:
            client.sendall(command.encode() + b"\n")
            with client.makefile("rb") as messages:
                reply = messages.read(4096)
        except TimeoutError as error:
            raise RuntimeError("Storybench is busy. Please try again.") from error
    if reply != b"ok":
        raise RuntimeError(reply.decode(errors="replace") or "Lost connection to Storybench.")
    return True


def launch(root, port):
    process = subprocess.Popen(
        [sys.executable, "-IB", __file__, "session", root, str(port)],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    with process.stdout:
        status = process.stdout.readline().decode(errors="replace").strip()
    if status != "ready":
        process.wait()
        raise RuntimeError(status or "Storybench could not start.")


def start_server(root, port, errors):
    return subprocess.Popen(
        [storybench, "serve", *command_args(root, port), "--shutdown-on-stdin-close"],
        stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=errors,
    )


def await_server(server, root, port, errors):
    while True:
        if server.poll() is not None:
            errors.seek(0)
            raise RuntimeError(errors.read().decode(errors="replace").strip() or
                               "Storybench could not start.")
        # The native server binds before it finishes refreshing installed plugins.
        # Its identity endpoint can time out during that warmup.
        try:
            if probe(root, port) == "open":
                return
        except RuntimeError:
            pass
        time.sleep(0.05)


def tray_process():
    try:
        return subprocess.Popen(
            ["/usr/bin/python3", "-IBu", Path(__file__).with_name("tray.py")],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
    except FileNotFoundError:
        return None


def shutdown(server):
    server.stdin.close()
    server.wait()


def control_session(control, server, tray, root, url):
    tray_input = b""
    with selectors.DefaultSelector() as events:
        events.register(control, selectors.EVENT_READ)
        if tray:
            events.register(tray.stdout, selectors.EVENT_READ)
        while server.poll() is None:
            for key, _ in events.select(0.2):
                if key.fileobj == control:
                    client, _ = control.accept()
                    with client:
                        client.settimeout(5)
                        try:
                            with client.makefile("rb") as messages:
                                command = messages.readline(64).strip()
                            if command == b"quit":
                                shutdown(server)
                                client.sendall(b"ok")
                                return
                            if command == b"library":
                                open_local(root)
                            reply = b"ok" if command in (b"ping", b"library") else b"Unknown command"
                            client.sendall(reply)
                        except OSError as error:
                            try:
                                client.sendall(str(error).encode())
                            except OSError:
                                pass
                    continue
                chunk = os.read(key.fd, 4096)
                if not chunk:
                    events.unregister(key.fileobj)
                    continue
                tray_input += chunk
                while b"\n" in tray_input:
                    command, _, tray_input = tray_input.partition(b"\n")
                    if command == b"quit":
                        return
                    if command in (b"open", b"library"):
                        try:
                            open_local(url if command == b"open" else root)
                        except OSError as error:
                            notify(error)


def serve_session(root, port):
    def interrupted(*_):
        raise SystemExit(0)

    os.umask(0o077)
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    with tempfile.TemporaryFile() as errors, socket.socket(socket.AF_UNIX) as control:
        original = None
        server = None
        tray = None
        try:
            server = start_server(root, port, errors)
            await_server(server, root, port, errors)
            control.bind(str(endpoint))
            original = endpoint.lstat()
            control.listen()
            tray = tray_process()
            print("ready", flush=True)
            control_session(control, server, tray, root, f"http://127.0.0.1:{port}")
        finally:
            if tray:
                tray.terminate()
                tray.wait()
                tray.stdin.close()
                tray.stdout.close()
            if server:
                shutdown(server)
            if original:
                discard_socket(original)


def notify(error):
    try:
        subprocess.Popen(["notify-send", "Storybench Next", str(error)], stdin=subprocess.DEVNULL,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except FileNotFoundError:
        pass


def main(args):
    action = args[0] if args else "open"
    if action == "entry":
        print(desktop_entry(args[1]))
        return
    if action == "quit":
        remote("quit")
        return
    root = os.path.abspath(os.environ.get("STORYBENCH_ROOT") or Path.home() / "Storybench")
    if action == "library":
        if not remote("library"):
            Path(root).mkdir(parents=True, exist_ok=True)
            open_local(root)
        return
    if action != "open":
        raise ValueError("Expected open, library or quit.")
    try:
        port = int(os.environ.get("SC_DEV_PORT", "4716"), 10)
    except ValueError:
        port = 0
    if not 1 <= port <= 65535:
        raise ValueError("Invalid desktop port.")
    base.mkdir(parents=True, exist_ok=True, mode=0o700)
    # Serialize launches, including when several menu clicks probe the same empty port.
    directory = os.open(base, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(directory, fcntl.LOCK_EX)
        if probe(root, port) == "start":
            if len(os.fsencode(endpoint)) > 107:
                raise RuntimeError("Home directory path too long for desktop socket.")
            if remote("ping"):
                raise RuntimeError(
                    "A different Storybench desktop session is active. Quit it before opening this library."
                )
            launch(root, port)
    finally:
        os.close(directory)
    open_local(f"http://127.0.0.1:{port}")


if __name__ == "__main__":
    try:
        if len(sys.argv) == 4 and sys.argv[1] == "session":
            serve_session(sys.argv[2], int(sys.argv[3]))
        else:
            main(sys.argv[1:])
    except (OSError, RuntimeError, ValueError) as error:
        print(str(error), file=sys.stderr, flush=True)
        if sys.argv[1:2] not in (["session"], ["entry"]):
            notify(error)
        sys.exit(1)
