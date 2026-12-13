import argparse
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--ports-file', required=True)
    parser.add_argument('--log-file', required=True)
    args = parser.parse_args()
    log_lock = threading.Lock()

    def handler(role):
        class FixtureHandler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                record = {'role': role, 'path': self.path, 'cookie': self.headers.get('Cookie', '')}
                with log_lock:
                    with open(args.log_file, 'a', encoding='utf-8') as stream:
                        stream.write(json.dumps(record) + '\n')
                if role == 'app' and self.path.startswith('/app'):
                    body = b'<html><title>app fixture</title><body>app</body></html>'
                    self.send_response(200)
                    self.send_header('Content-Type', 'text/html; charset=utf-8')
                    self.send_header('Set-Cookie', 'lile_secret=app-secret; HttpOnly; SameSite=Lax; Path=/')
                elif role == 'external' and self.path.startswith(('/external', '/next', '/cookie-check')):
                    body = b'<html><title>external fixture</title><body>external</body></html>'
                    self.send_response(200)
                    self.send_header('Content-Type', 'text/html; charset=utf-8')
                elif role == 'app' and self.path.startswith('/blocked'):
                    body = b'<html><body>should not be reached</body></html>'
                    self.send_response(200)
                    self.send_header('Content-Type', 'text/html; charset=utf-8')
                else:
                    body = b'not found'
                    self.send_response(404)
                    self.send_header('Content-Type', 'text/plain')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)
        return FixtureHandler

    app = ThreadingHTTPServer(('127.0.0.1', 0), handler('app'))
    external = ThreadingHTTPServer(('127.0.0.1', 0), handler('external'))
    threads = [threading.Thread(target=server.serve_forever, daemon=True) for server in (app, external)]
    for thread in threads:
        thread.start()
    Path(args.ports_file).write_text(json.dumps({'app': app.server_port, 'external': external.server_port}), encoding='utf-8')
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        pass
    finally:
        app.shutdown()
        external.shutdown()
        app.server_close()
        external.server_close()


if __name__ == '__main__':
    main()
