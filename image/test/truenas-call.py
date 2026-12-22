#!/usr/bin/env python3
"""Talks to TrueNAS over its web socket, before anyone can sign in with SSH.

truenas-call.py install PASSWORD       asks the installer CD to install on the only disk.
truenas-call.py open PASSWORD KEYFILE  signs in on the new system, lets the key in with SSH.

Both wait until the machine answers. It is reached on port 8080 of this computer.
"""

import json
import sys
import threading
import time

import websocket

ADDRESS = "ws://127.0.0.1:8080"


def call(socket, method, *params):
    """Calls one method, prints the progress that comes in between, and returns the result."""
    call.number += 1
    socket.send(json.dumps({"jsonrpc": "2.0", "id": call.number, "method": method, "params": params}))
    while True:
        answer = json.loads(socket.recv())
        if answer.get("id") == call.number:
            if answer.get("error"):
                raise RuntimeError(f"{method}: {answer['error']}")
            return answer["result"]
        if answer.get("method") == "installation_progress":
            print(answer["params"][0]["progress"], answer["params"][0]["message"], flush=True)


call.number = 0


def keep_open(socket):
    """The installer's web server hangs up after a minute of silence, so this breaks it."""
    while True:
        time.sleep(15)
        try:
            socket.ping()
        except Exception:
            return


def wait_for(path, first, seconds=600):
    """Connects as soon as FIRST, a function that gets the socket, works. Returns the socket."""
    limit = time.monotonic() + seconds
    while True:
        try:
            socket = websocket.create_connection(ADDRESS + path, timeout=10)
            first(socket)
            socket.settimeout(1500)
            threading.Thread(target=keep_open, args=[socket], daemon=True).start()
            return socket
        except Exception as error:
            if time.monotonic() > limit:
                raise SystemExit(f"TrueNAS does not answer on {path}: {error}")
            time.sleep(4)  # It refuses people who sign in too often.


def install(password):
    socket = wait_for("/ws", lambda s: print(call(s, "system_info")))
    disks = call(socket, "list_disks")
    print(disks)
    call(socket, "install", {
        "disks": [disks[0]["name"]],
        "set_pmbr": True,
        "authentication": {"username": "truenas_admin", "password": password},
    })
    print("installed")


def sign_in(socket, password):
    login = {"mechanism": "PASSWORD_PLAIN", "username": "truenas_admin", "password": password}
    answer = call(socket, "auth.login_ex", login)
    if answer["response_type"] != "SUCCESS":
        raise RuntimeError(answer["response_type"])
    if not call(socket, "system.ready"):
        raise RuntimeError("still starting")


def open_ssh(password, key_file):
    socket = wait_for("/api/current", lambda s: sign_in(s, password))
    print(call(socket, "system.version"))
    user = call(socket, "user.query", [["username", "=", "truenas_admin"]], {"get": True})
    with open(key_file) as key:
        call(socket, "user.update", user["id"], {"sshpubkey": key.read(), "sudo_commands_nopasswd": ["ALL"]})
    call(socket, "service.update", "ssh", {"enable": True})
    call(socket, "service.control", "START", "ssh")


{"install": install, "open": open_ssh}[sys.argv[1]](*sys.argv[2:])
