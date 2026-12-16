"""Serve Paper Reader on http://localhost:8770 and open it in the browser.

Opening index.html directly (a file:// address) does not work: browsers block the
app's scripts there. Run this (or double-click "Start Paper Reader.cmd") instead.
Add --no-browser to start the server without opening a browser window.
"""
import functools
import http.server
import os
import sys
import webbrowser

PORT = 8770
URL = f'http://localhost:{PORT}/'
ROOT = os.path.dirname(os.path.abspath(__file__))


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        '.js': 'text/javascript',
        '.mjs': 'text/javascript',
        '.webmanifest': 'application/manifest+json',
        '.wasm': 'application/wasm',
    }

    def end_headers(self):
        self.send_header('Cache-Control', 'no-cache')
        super().end_headers()

    def log_message(self, *args):
        pass


class Server(http.server.ThreadingHTTPServer):
    # On Windows, address reuse would let a second copy share the port silently.
    allow_reuse_address = os.name != 'nt'


def main():
    open_browser = '--no-browser' not in sys.argv
    try:
        server = Server(('127.0.0.1', PORT), functools.partial(Handler, directory=ROOT))
    except OSError:
        print(f'Port {PORT} is already in use: Paper Reader is probably running already.')
        if open_browser:
            webbrowser.open(URL)
        return
    print(f'Paper Reader is running at {URL}')
    print('Keep this window open while you use it. Close it (or press Ctrl+C) to stop.')
    if open_browser:
        webbrowser.open(URL)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
