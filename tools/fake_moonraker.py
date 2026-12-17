"""Fake Moonraker for testing the app without a real print.
Prints for PRINT_S seconds (progress rising), then reports "complete".
Usage: python3 tools/fake_moonraker.py [port] [print seconds] [file name]"""
import json, sys, time
from http.server import BaseHTTPRequestHandler, HTTPServer

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 7125
PRINT_S = float(sys.argv[2]) if len(sys.argv) > 2 else 40
FILE = sys.argv[3] if len(sys.argv) > 3 else "test_PLA_12.3g_1h2m.gcode"
START = time.time()

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        t = time.time() - START
        p = min(1.0, t / PRINT_S)
        state = "printing" if p < 1 else "complete"
        if self.path.startswith("/printer/info"):
            r = {"state": "ready", "hostname": "fake"}
        elif self.path.startswith("/server/files/metadata"):
            r = {"estimated_time": PRINT_S}
        else:
            r = {"status": {
                "webhooks": {"state": "ready"},
                "print_stats": {"state": state, "filename": FILE, "print_duration": t,
                                "info": {"current_layer": int(p * 100), "total_layer": 100}},
                "display_status": {"progress": p}, "virtual_sdcard": {"progress": p},
                "extruder": {"temperature": 215.0, "target": 215.0},
                "heater_bed": {"temperature": 60.0, "target": 60.0}}}
        body = json.dumps({"result": r}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a):
        sys.stderr.write("%s %s\n" % (time.strftime("%H:%M:%S"), self.path[:60]))

HTTPServer(("0.0.0.0", PORT), H).serve_forever()
