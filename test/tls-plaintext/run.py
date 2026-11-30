import json
import subprocess
import sys
import threading
import time
from pathlib import Path

import frida

here = Path(__file__).resolve().parent
repository = here.parent.parent
streams = {"sent": bytearray(), "received": bytearray()}


def main():
    options = [a for a in sys.argv[1:] if a.startswith("--")]
    target, *steps = [a for a in sys.argv[1:] if not a.startswith("--")]
    device = choose_device(options)

    compiler = frida.Compiler()
    compiler.on("diagnostics", lambda diagnostics: print("diagnostics", diagnostics, flush=True))
    bundle = compiler.build(str(here / "harness.ts"), project_root=str(repository), type_check="full")

    spawned = not target.isdigit()
    pid = start(device, target) if spawned else int(target)
    session = device.attach(pid)
    script = session.create_script(bundle)
    script.on("message", print_message)
    script.load()
    if spawned:
        device.resume(pid)
    if target.startswith("am:"):
        device.disable_spawn_gating()

    for step in steps:
        run(step, script)

    script.unload()
    session.detach()
    if spawned:
        device.kill(pid)


def choose_device(options):
    for option in options:
        name, _, value = option.partition("=")
        if name == "--usb":
            return frida.get_usb_device()
        if name == "--remote":
            return frida.get_device_manager().add_remote_device(value)
    return frida.get_local_device()


def start(device, target):
    if not target.startswith("am:"):
        return device.spawn(target.split())
    component, _, extras = target[3:].partition(" ")
    package = component.split("/")[0]
    started = threading.Event()
    pids = []

    def on_spawn_added(spawn):
        if spawn.identifier == package:
            pids.append(spawn.pid)
            started.set()
        else:
            device.resume(spawn.pid)

    device.on("spawn-added", on_spawn_added)
    device.enable_spawn_gating()
    subprocess.run(["adb", "shell", f"am start -n {component} {extras}"], check=True)
    started.wait()
    return pids[0]


def run(step, script):
    action, _, argument = step.partition("=")
    print(f"--- {step}", flush=True)
    if action == "wait":
        time.sleep(float(argument))
    elif action == "configure":
        script.exports_sync.configure(json.loads(argument))
    elif action == "clear":
        script.exports_sync.clear(argument)
    elif action == "host":
        subprocess.run(argument, shell=True, check=True)
    elif action == "dispose":
        script.exports_sync.dispose()
    elif action == "count":
        direction, _, path = argument.partition(",")
        print(f"{direction} holds {path} {streams[direction].count(Path(path).read_bytes())} times", flush=True)


def print_message(message, data):
    if message["type"] == "send" and "chunk" in message["payload"]:
        streams[message["payload"]["chunk"]] += data
    elif message["type"] == "log":
        print(message["payload"], flush=True)
    else:
        print(message, flush=True)


main()
