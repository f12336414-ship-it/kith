"""Use the connected Freefall desktop instead of silently running a simulation."""
import asyncio
import json
import os
from pathlib import Path
from freefall.mcp import build
from freefall.server import socket_path


class ConnectedApp:
    async def close(self):
        pass

    async def call(self, op, **args):
        if (Path.home() / ".freefall").is_symlink():
            raise RuntimeError("Expected a private control directory")
        port = os.getenv("FREEFALL_PORT")
        ports = [int(port)] if port else range(8765, 8776)
        endpoints = [p for p in map(socket_path, ports) if p.is_socket()]
        if len(endpoints) != 1:
            raise RuntimeError("Open one Freefall app or specify FREEFALL_PORT")
        reader, writer = await asyncio.open_unix_connection(endpoints[0], limit=16 << 20)
        try:
            writer.write(json.dumps(dict(op=op, **args)).encode() + b"\n")
            await writer.drain()
            reply = json.loads(await reader.readline())
        finally:
            writer.close()
            await writer.wait_closed()
        if "error" in reply:
            raise ValueError(reply["error"])
        if "value" not in reply:
            raise RuntimeError("Freefall app offline")
        return reply["value"]


if __name__ == "__main__":
    build(bridge=ConnectedApp()).run()
