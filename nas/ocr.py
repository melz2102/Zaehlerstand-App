# -*- coding: utf-8 -*-
"""Kleiner Texterkennungs-Dienst (RapidOCR, ONNX) für die Zähler-App.
POST /ocr  (Körper: Bild als JPEG/PNG-Bytes)  ->  {"w":…, "h":…, "lines":[{"text":…, "score":…, "box":[x0,y0,x1,y1]}]}
GET  /ping ->  pong
Läuft im eigenen Container im selben Docker-Netz wie die Zähler-App; nicht nach außen freigeben."""
import io, json, os, threading, time
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler

import numpy as np
from PIL import Image, ImageOps
from rapidocr_onnxruntime import RapidOCR

ENGINE = RapidOCR()
LOCK = threading.Lock()
MAX = 25 * 1024 * 1024


def lesen(daten):
    bild = ImageOps.exif_transpose(Image.open(io.BytesIO(daten))).convert("RGB")
    w, h = bild.size
    if max(w, h) > 2000:                                  # sehr große Fotos verkleinern (Geschwindigkeit)
        f = 2000 / max(w, h)
        bild = bild.resize((int(w * f), int(h * f)))
        w, h = bild.size
    with LOCK:                                            # ein Bild nach dem anderen (CPU des NAS schonen)
        res, _ = ENGINE(np.array(bild)[:, :, ::-1])
    zeilen = []
    for box, text, score in res or []:
        xs = [p[0] for p in box]; ys = [p[1] for p in box]
        zeilen.append({"text": text, "score": round(float(score), 3),
                       "box": [round(min(xs) / w, 4), round(min(ys) / h, 4), round(max(xs) / w, 4), round(max(ys) / h, 4)]})
    return {"w": w, "h": h, "lines": zeilen}


class H(BaseHTTPRequestHandler):
    def _send(self, code, obj):
        b = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(b)))
        self.end_headers(); self.wfile.write(b)

    def do_GET(self):
        if self.path == "/ping":
            b = b"pong"; self.send_response(200); self.send_header("content-length", "4"); self.end_headers(); self.wfile.write(b)
        else:
            self._send(404, {"fehler": "nicht gefunden"})

    def do_POST(self):
        if self.path != "/ocr":
            return self._send(404, {"fehler": "nicht gefunden"})
        n = int(self.headers.get("content-length") or 0)
        if not 0 < n <= MAX:
            return self._send(400, {"fehler": "Bild fehlt oder zu groß"})
        try:
            t = time.time(); out = lesen(self.rfile.read(n)); out["ms"] = int((time.time() - t) * 1000)
            self._send(200, out)
        except Exception as e:                            # noqa: BLE001
            self._send(500, {"fehler": str(e)})

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    port = int(os.environ.get("OCR_PORT", "8090"))
    print(f"OCR-Dienst läuft auf Port {port}", flush=True)
    ThreadingHTTPServer(("0.0.0.0", port), H).serve_forever()
