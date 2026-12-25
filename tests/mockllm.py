"""Tiny OpenAI-compatible mock with CORS + SSE. Not a real model."""
import json, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
LOG = []
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def cors(self):
        self.send_header('Access-Control-Allow-Origin', '*'); self.send_header('Access-Control-Allow-Headers', '*'); self.send_header('Access-Control-Allow-Methods', '*')
    def do_OPTIONS(self):
        self.send_response(204); self.cors(); self.end_headers()
    def do_GET(self):
        if self.path == '/_log':
            body = json.dumps(LOG).encode()
        else:
            body = json.dumps({'object': 'list', 'data': [{'id': 'mock-model', 'object': 'model'}]}).encode()
        self.send_response(200); self.cors(); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0); raw = self.rfile.read(n).decode('utf-8', 'replace')
        try: req = json.loads(raw)
        except Exception: req = {}
        text = json.dumps(req.get('messages', ''), ensure_ascii=False)
        lore = 'LORE_SEEN' if '灯塔守则' in text else 'LORE_MISSING'
        LOG.append({'path': self.path, 'auth': (self.headers.get('Authorization') or '')[:14], 'stream': bool(req.get('stream')), 'n': len(req.get('messages') or []), 'lore': lore, 'origin': self.headers.get('Origin'), 'title': self.headers.get('X-Title'), 'keys': sorted(req.keys())})
        reply = f'莉娜把提灯放在窗台上。「你回来了。」{lore} <status>好感:5|地点:灯塔</status>'
        # A model that thinks first: asked to "想很久" with a small reply limit, the thinking uses the limit up and no text is left.
        limit = req.get('max_tokens') or req.get('max_completion_tokens') or 0
        last = next((m.get('content') for m in reversed(req.get('messages') or []) if m.get('role') == 'user'), '')
        thought = '先想想灯塔的事……' * 20 if '想很久' in json.dumps(last, ensure_ascii=False) else ''
        if thought and limit < 2000:
            reply = ''
        LOG[-1]['limit'] = limit
        LOG[-1]['card'] = '灯塔看守人' in text      # the test card's description made it into the prompt
        if req.get('stream'):
            self.send_response(200); self.cors(); self.send_header('Content-Type', 'text/event-stream'); self.end_headers()
            for i in range(0, len(thought), 40):
                chunk = {'id': 'm', 'object': 'chat.completion.chunk', 'choices': [{'index': 0, 'delta': {'reasoning_content': thought[i:i+40]}}]}
                self.wfile.write(('data: ' + json.dumps(chunk, ensure_ascii=False) + '\n\n').encode()); self.wfile.flush(); time.sleep(0.01)
            for i in range(0, len(reply), 6):
                chunk = {'id': 'm', 'object': 'chat.completion.chunk', 'choices': [{'index': 0, 'delta': {'content': reply[i:i+6]}}]}
                self.wfile.write(('data: ' + json.dumps(chunk, ensure_ascii=False) + '\n\n').encode()); self.wfile.flush(); time.sleep(0.02)
            self.wfile.write(b'data: [DONE]\n\n'); self.wfile.flush()
        else:
            body = json.dumps({'id': 'm', 'object': 'chat.completion', 'choices': [{'index': 0, 'message': {'role': 'assistant', 'content': reply, **({'reasoning_content': thought} if thought else {})}, 'finish_reason': 'stop' if reply else 'length'}]}, ensure_ascii=False).encode()
            self.send_response(200); self.cors(); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)
ThreadingHTTPServer(('127.0.0.1', int(sys.argv[1])), H).serve_forever()
