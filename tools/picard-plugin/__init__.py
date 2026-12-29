"""AIDJ Save: a small web API inside Picard 3 (written for 3.0.6), for AIDJ's Admin > Fix tags.

New downloads wait in one folder (the inbox). AIDJ says what a song is, and this writes the tags and moves the file
into the music folder, named by Picard's own naming script. It changes and deletes songs in the music folder as well. It works beside Picard's window: nothing is loaded there,
nothing is matched, and no setting is changed.

    GET  /songs                  the newest files in the inbox
    POST /save  {path, tags}     tags it and moves it: {id, path}. An empty tag is removed.
    POST /change {path, tags, move}  the same for a song in the music folder, which stays where it is without `move`
    POST /delete {path}          takes a file away: {id}. It is kept for 30 days.
    GET  /deleted                what can be put back: [{id, path, at}]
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
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from picard.config import get_config

KEEP = 30  # originals of changed songs kept for undo
KEEP_DELETED = 30 * 24 * 3600  # seconds a deleted song is kept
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

    def _find(self, relative, folder):
        path = os.path.realpath(os.path.join(self.root, relative))
        if not self._inside(path, folder) or not os.path.isfile(path):
            raise Refused(404, f'Picard finds no such file: {relative}')
        return path

    def _keep(self, path):
        """The original first, so that whatever goes wrong can be put right."""
        os.makedirs(self.backups, exist_ok=True)
        change = uuid.uuid4().hex
        original = os.path.join(self.backups, change)
        try:
            shutil.copy2(path, original)
            if os.path.getsize(original) != os.path.getsize(path):
                raise OSError('the copy is not complete')
        except OSError:
            if os.path.exists(original):
                os.remove(original)
            raise
        return change, original

    def _note(self, original, **what):
        with open(original + '.json', 'w', encoding='utf-8') as f:
            json.dump({'at': int(time.time()), **what}, f)

    def _tidy(self, folder):
        """Takes away the folders a file leaves empty."""
        try:
            while self._inside(folder, self.root) and folder != self.inbox and not os.listdir(folder):
                os.rmdir(folder)
                folder = os.path.dirname(folder)
        except OSError:  # an empty folder does no harm, and the song is done
            pass

    @staticmethod
    def _stamp(path):
        stat = os.stat(path)
        return [stat.st_size, stat.st_mtime_ns]

    def save(self, relative, tags):
        return self._write(self._find(relative, self.inbox), tags, True)

    def change(self, relative, tags, move):
        return self._write(self._find(relative, self.root), tags, move)

    def _write(self, path, tags, move):
        file, metadata = self._open(path)
        for tag, value in tags.items():
            metadata[tag] = value
        target = path
        if move:
            target = os.path.realpath(file.make_filename(path, metadata, MoveSettings(self.root)))
            if not self._inside(target, self.root) or self._inside(target, self.inbox):
                raise Refused(409, "Picard's naming script does not lead into the music folder.")
            if os.path.exists(target) and not os.path.samefile(path, target):
                raise Refused(409, f'There is a file already: {self._relative(target)}')

        change, original = self._keep(path)
        try:
            file._save(path, metadata)
            if target != path:
                os.makedirs(os.path.dirname(target), exist_ok=True)
                shutil.move(path, target)
        except Exception:
            shutil.copy2(original, path)
            os.remove(original)
            raise
        self._note(original, **{'from': path, 'to': target, 'stamp': self._stamp(target)})
        self._tidy(os.path.dirname(path))
        self.forget_old()
        return {'id': change, 'path': self._relative(target)}

    def delete(self, relative):
        path = self._find(relative, self.root)
        self._open(path)  # songs only
        change, original = self._keep(path)
        self._note(original, **{'from': path, 'to': None})
        try:
            os.remove(path)
        except OSError:
            os.remove(original + '.json')
            os.remove(original)
            raise
        self._tidy(os.path.dirname(path))
        self.forget_old()
        return {'id': change}

    def deleted(self):
        gone = [(id, note) for id, note in self._notes() if note['to'] is None]
        return [{'id': id, 'path': self._relative(note['from']), 'at': note['at']} for id, note in gone]

    def undo(self, change):
        original = os.path.join(self.backups, change)
        if not re.fullmatch(r'[0-9a-f]{32}', change) or not os.path.isfile(original + '.json'):
            raise Refused(404, 'This can no longer be undone.')
        with open(original + '.json', encoding='utf-8') as f:
            note = json.load(f)
        home, now = note['from'], note['to']
        if now is not None:
            if not os.path.isfile(now):
                raise Refused(409, 'The file has been moved or renamed since.')
            if 'stamp' in note and note['stamp'] != self._stamp(now):
                raise Refused(409, 'The file has been changed again since.')
        if home != now and os.path.exists(home):
            raise Refused(409, 'There is a new file where this one was.')
        os.makedirs(os.path.dirname(home), exist_ok=True)
        shutil.copy2(original, home)
        if now is not None and now != home:
            os.remove(now)
            self._tidy(os.path.dirname(now))
        os.remove(original)
        os.remove(original + '.json')
        return {'path': self._relative(home)}

    def _notes(self):
        """What was changed, the newest first."""
        notes = []
        for name in os.listdir(self.backups) if os.path.isdir(self.backups) else []:
            if name.endswith('.json'):
                try:
                    with open(os.path.join(self.backups, name), encoding='utf-8') as f:
                        note = json.load(f)
                except (OSError, ValueError):  # a full disk can leave half a note
                    continue
                note.setdefault('at', int(os.path.getmtime(os.path.join(self.backups, name))))  # from version 1.0
                notes.append((name[: -len('.json')], note))
        return sorted(notes, key=lambda n: n[1]['at'], reverse=True)

    def forget_old(self):
        notes = self._notes()
        old = [id for id, note in [n for n in notes if n[1]['to'] is not None][KEEP:]]
        old += [id for id, note in notes if note['to'] is None and time.time() - note['at'] > KEEP_DELETED]
        for id in old:
            for name in (id, id + '.json'):
                try:
                    os.remove(os.path.join(self.backups, name))
                except OSError:
                    pass


def _tags(value, whole=True):
    if not isinstance(value, dict) or (whole and not (value.get('title') and value.get('artist'))):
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
                if self.path == '/songs':
                    return {'songs': inbox.songs()}
                if self.path == '/deleted':
                    with _lock:
                        return {'deleted': inbox.deleted()}
                raise Refused(404, 'Unknown.')

            self._answer(work)

        def do_POST(self):
            def work():
                body = self._body()
                with _lock:
                    if self.path == '/save':
                        return inbox.save(str(body.get('path') or ''), _tags(body.get('tags')))
                    if self.path == '/change':
                        return inbox.change(str(body.get('path') or ''), _tags(body.get('tags'), whole=False), body.get('move') is True)
                    if self.path == '/delete':
                        return inbox.delete(str(body.get('path') or ''))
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
    inbox = Inbox(api)
    inbox.forget_old()
    _server = ThreadingHTTPServer(('0.0.0.0', port), _handler(inbox, key, api.logger))
    _server.daemon_threads = True
    threading.Thread(target=_server.serve_forever, daemon=True).start()
    api.logger.info('Listening on port %d', port)


def disable():
    global _server
    if _server:
        _server.shutdown()
        _server.server_close()
        _server = None
