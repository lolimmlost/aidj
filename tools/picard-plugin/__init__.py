"""AIDJ Save: a small web API inside Picard 3 (written for 3.0.6), for AIDJ's Admin > Fix tags.

New downloads wait in one folder (the inbox). AIDJ says what a song is, and this writes the tags and moves the file
into the music folder, named by Picard's own naming script. It works beside Picard's window: nothing is loaded there,
nothing is matched, and no setting is changed.

    GET  /songs                  the newest files in the inbox
    POST /save  {path, tags}     tags it and moves it: {id, path}. An empty tag is removed.
    POST /undo  {id}             puts the original file back, byte for byte

Every request needs "Authorization: Bearer <key>". Paths are relative to the music folder. Settings, as environment
variables: AIDJ_PICARD_KEY (nothing starts without it), AIDJ_PICARD_ROOT (/storage), AIDJ_PICARD_INBOX (_metube),
AIDJ_PICARD_PORT (8765), AIDJ_PICARD_BACKUPS (/config/aidj-originals).
"""

import hmac
import json
import os
import re
import shutil
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from picard.config import get_config

KEEP = 30  # originals kept for undo
LIST = 200
TAG = re.compile(r'^[a-z0-9_]{1,40}$')

_server = None
_lock = threading.Lock()  # one change at a time


class Refused(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


class MoveSettings:
    """Picard's settings, except that a file is renamed and goes to the music folder."""

    def __init__(self, root):
        self._own = {'rename_files': True, 'move_files': True, 'move_files_to': root}

    def __getitem__(self, name):
        return self._own[name] if name in self._own else get_config().setting[name]


class Inbox:
    def __init__(self, api):
        env = os.environ.get
        self.api = api
        self.root = os.path.realpath(env('AIDJ_PICARD_ROOT') or '/storage')
        self.inbox = os.path.realpath(os.path.join(self.root, env('AIDJ_PICARD_INBOX') or '_metube'))
        self.backups = env('AIDJ_PICARD_BACKUPS') or '/config/aidj-originals'
        if not self._inside(self.inbox, self.root):
            raise ValueError('AIDJ_PICARD_INBOX must be a folder inside AIDJ_PICARD_ROOT')

    @staticmethod
    def _inside(path, folder):
        return path != folder and os.path.commonpath([path, folder]) == folder

    def _relative(self, path):
        return os.path.relpath(path, self.root).replace(os.sep, '/')

    def _open(self, path):
        """A Picard file that its window doesn't know, and its tags."""
        file = self.api.tagger.format_registry.open(path)
        if not file:
            raise Refused(415, 'Picard does not know this kind of file.')
        metadata = file._load(path)
        file.orig_metadata.copy(metadata)
        return file, metadata

    def songs(self):
        found = []
        for folder, dirs, names in os.walk(self.inbox):
            dirs[:] = [d for d in dirs if not d.startswith('.')]
            for name in names:
                path = os.path.join(folder, name)
                if not name.startswith('.') and not os.path.islink(path):
                    found.append((os.path.getmtime(path), path))
        songs = []
        for added, path in sorted(found, reverse=True):
            try:
                _file, metadata = self._open(path)
            except Exception:  # a picture, a part of a download, a broken file
                continue
            songs.append({
                'path': self._relative(path), 'added': int(added), 'duration': round((metadata.length or 0) / 1000),
                **{tag: metadata[tag] for tag in ('title', 'artist', 'album', 'genre')},
            })
            if len(songs) == LIST:
                break
        return songs

    def save(self, relative, tags):
        path = os.path.realpath(os.path.join(self.root, relative))
        if not self._inside(path, self.inbox) or not os.path.isfile(path):
            raise Refused(404, 'This song is no longer among the new downloads.')
        file, metadata = self._open(path)
        for tag, value in tags.items():
            metadata[tag] = value
        target = os.path.realpath(file.make_filename(path, metadata, MoveSettings(self.root)))
        if not self._inside(target, self.root) or self._inside(target, self.inbox):
            raise Refused(409, "Picard's naming script does not lead into the music folder.")
        if os.path.exists(target):
            raise Refused(409, f'There is a file already: {self._relative(target)}')

        # The original first, so that whatever goes wrong can be put right.
        change = uuid.uuid4().hex
        os.makedirs(self.backups, exist_ok=True)
        original = os.path.join(self.backups, change)
        shutil.copy2(path, original)
        try:
            file._save(path, metadata)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            shutil.move(path, target)
        except Exception:
            shutil.copy2(original, path)
            os.remove(original)
            raise
        with open(original + '.json', 'w', encoding='utf-8') as f:
            json.dump({'from': path, 'to': target}, f)
        self._forget_old()
        return {'id': change, 'path': self._relative(target)}

    def undo(self, change):
        original = os.path.join(self.backups, change)
        if not re.fullmatch(r'[0-9a-f]{32}', change) or not os.path.isfile(original + '.json'):
            raise Refused(404, 'This can no longer be undone.')
        with open(original + '.json', encoding='utf-8') as f:
            moved = json.load(f)
        if os.path.exists(moved['from']):
            raise Refused(409, 'There is a new file where this one was.')
        if not os.path.isfile(moved['to']):
            raise Refused(409, 'The file has been moved or renamed since.')
        os.makedirs(os.path.dirname(moved['from']), exist_ok=True)
        shutil.copy2(original, moved['from'])
        os.remove(moved['to'])
        folder = os.path.dirname(moved['to'])
        while self._inside(folder, self.root) and not os.listdir(folder):
            os.rmdir(folder)
            folder = os.path.dirname(folder)
        os.remove(original)
        os.remove(original + '.json')
        return {'path': self._relative(moved['from'])}

    def _forget_old(self):
        notes = [os.path.join(self.backups, n) for n in os.listdir(self.backups) if n.endswith('.json')]
        for note in sorted(notes, key=os.path.getmtime, reverse=True)[KEEP:]:
            os.remove(note[: -len('.json')])
            os.remove(note)


def _tags(value):
    if not isinstance(value, dict) or not value.get('title') or not value.get('artist'):
        raise Refused(400, 'A song needs a title and an artist.')
    if not all(isinstance(k, str) and TAG.match(k) and isinstance(v, str) and len(v) <= 1000 for k, v in value.items()):
        raise Refused(400, 'These are not tags.')
    return value


def _handler(inbox, key, log):
    class Handler(BaseHTTPRequestHandler):
        timeout = 30

        def _answer(self, work):
            try:
                given = self.headers.get('Authorization') or ''
                if not hmac.compare_digest(given.encode(), f'Bearer {key}'.encode()):
                    raise Refused(401, 'Wrong key.')
                status, body = 200, work()
            except Refused as why:
                status, body = why.status, {'message': str(why)}
            except Exception as why:
                log.error('%s failed: %s', self.path, why, exc_info=True)
                status, body = 500, {'message': "Picard couldn't do this. Its log says why."}
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _body(self):
            size = int(self.headers.get('Content-Length') or 0)
            if not 0 < size <= 100_000:
                raise Refused(400, 'Send JSON.')
            try:
                body = json.loads(self.rfile.read(size))
            except ValueError:
                body = None
            if not isinstance(body, dict):
                raise Refused(400, 'Send JSON.')
            return body

        def do_GET(self):
            def work():
                if self.path != '/songs':
                    raise Refused(404, 'Unknown.')
                return {'songs': inbox.songs()}

            self._answer(work)

        def do_POST(self):
            def work():
                body = self._body()
                with _lock:
                    if self.path == '/save':
                        return inbox.save(str(body.get('path') or ''), _tags(body.get('tags')))
                    if self.path == '/undo':
                        return inbox.undo(str(body.get('id') or ''))
                raise Refused(404, 'Unknown.')

            self._answer(work)

        def log_message(self, *args):
            pass

    return Handler


def enable(api):
    global _server
    key = os.environ.get('AIDJ_PICARD_KEY') or ''
    if len(key) < 16:
        api.logger.error('AIDJ_PICARD_KEY is missing or shorter than 16 characters: not started')
        return
    port = int(os.environ.get('AIDJ_PICARD_PORT') or 8765)
    _server = ThreadingHTTPServer(('0.0.0.0', port), _handler(Inbox(api), key, api.logger))
    _server.daemon_threads = True
    threading.Thread(target=_server.serve_forever, daemon=True).start()
    api.logger.info('Listening on port %d', port)


def disable():
    global _server
    if _server:
        _server.shutdown()
        _server.server_close()
        _server = None
