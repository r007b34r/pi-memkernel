"""Local MemKernel store. Reuse weights, reopen project data under a process lock."""
import json
import os
import re
import shutil
import sys
import time
import unicodedata
from datetime import date, datetime, timezone
from functools import lru_cache
from hashlib import sha256
from pathlib import Path

from memkernel.config import MemKernelConfig
from memkernel.embed import build_retrieval_stack
from memkernel.serve import lock_data_dir, prepare_data_dir, project_key
from memkernel.store import MemKernelStore


def normalized(text):
    return ' '.join(unicodedata.normalize('NFKC', text).casefold().split()).rstrip('。.！!')


def split_fact(text):
    match = re.fullmatch(r'([\w .-]{1,48})\s*[:=：]\s*(?![/=])(.+)', text)
    return normalized(match[1]) if match else None


def unpack(text):
    stamp, _, fact = text.partition(' ')
    return date.fromisoformat(stamp), fact


@lru_cache(maxsize=1)
def models():
    cfg = MemKernelConfig.from_preset()
    cfg.retrieval.use_cache = False
    return build_retrieval_stack(cfg.retrieval, lazy=False)


def open_store(path, capacity):
    store = MemKernelStore(*models(), config=MemKernelConfig.from_preset(capacity).store)
    if path.exists():
        store.load(path)
    return store


def save(store, path):
    store.verify_invariants()
    tmp = path.with_suffix('.tmp')
    store.save(tmp)
    with tmp.open('rb') as handle:
        os.fsync(handle.fileno())
    os.replace(tmp, path)


def write(store, text, src, today):
    text = unicodedata.normalize('NFKC', text)
    key = split_fact(text)
    for row in store.active_items(include_history=False):
        stamp, old = unpack(row['text'])
        if row['src'] != src:
            continue
        same = normalized(old) == normalized(text)
        if same and stamp == today:
            return False
        if same or (key and split_fact(old) == key):
            if not store.delete_item(row['item_id']):
                raise ValueError('previous record could not be replaced')
    # Native day is a 12-bit logical clock, not a calendar timestamp.
    value = f'{today.isoformat()} {text}'
    idx = store.write_item(value, src=src, owner='user' if src == 'U' else 'tool')
    if store.read_item_text(idx) != value:
        raise ValueError('memory was truncated')
    return True


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


class MigrationError(ValueError):
    """Only constant, user-facing diagnostics may cross the worker boundary."""


def migrate(path, request, capacity, today):
    # Never replace existing curated data or mutate a running service's file.
    source = path.parent.parent / (project_key(request['project']) + '.npz')
    backup = path.with_suffix('.legacy.bak')
    receipt = path.with_suffix('.receipt')
    if request['op'] == 'rollback':
        if not receipt.exists() or not path.exists() or digest(path) != receipt.read_text():
            raise MigrationError('Refusing rollback: missing migration or later writes')
        archive = path.with_suffix(f".{time.time_ns()}.rolled-back.npz")
        os.replace(path, archive)
        return {'rolledBack': True}
    if not source.is_file():
        raise MigrationError('No legacy snapshot for this project')
    if path.exists():
        raise MigrationError('Curated store exists; refusing overwrite')
    if request['op'] == 'inspect':
        before = digest(source)
        rows = open_store(source, capacity).active_items(include_history=False)
        if before != digest(source):
            raise ValueError('Legacy snapshot changed; retry')
        return {'digest': before, 'total': len(rows), 'facts': [r['text'] for r in rows if r['src'] == 'U']}
    facts = request['facts']
    if not facts:
        raise MigrationError('No eligible facts')
    if backup.exists() and digest(backup) != request['digest']:
        raise MigrationError('Previous backup differs; preserve it before retrying')
    if not backup.exists():
        tmp = backup.with_suffix('.copying')
        shutil.copyfile(source, tmp)
        if digest(tmp) != request['digest']:
            raise ValueError('Legacy snapshot changed; retry')
        os.replace(tmp, backup)
    if digest(source) != request['digest']:
        raise ValueError('Legacy snapshot changed; retry')
    store = open_store(path, capacity)
    for fact in facts:
        write(store, fact, 'U', today)
    count = len(store.active_items(include_history=False))
    if count != len(facts):
        raise MigrationError('Conflicting keys or insufficient capacity; no data imported')
    # Publish the new store last, so a failed receipt write cannot strand a partial import.
    staged = path.with_suffix('.import.npz')
    save(store, staged)
    receipt.write_text(digest(staged))
    os.replace(staged, path)
    return {'imported': count, 'backup': backup.name}


def run(root, request, capacity, today):
    project = request['project']
    if not re.fullmatch(r'pi-[0-9a-f]{16}', project):
        raise ValueError('invalid project')
    path = root / (project + '.npz')
    op = request['op']
    if op in ('inspect', 'import', 'rollback'):
        return migrate(path, request, capacity, today)
    store = open_store(path, capacity)
    rows = store.active_items(include_history=False)
    if op == 'state':
        return dict(items=len(rows), pressure=store.pressure(), capacity_kb=capacity, pending=0)
    if op == 'recall':
        # Exclude expired records before ranking, so they cannot displace live matches.
        for row in rows:
            stamp, _ = unpack(row['text'])
            ttl = request.get('userDays', 180) if row['src'] == 'U' else request.get('toolDays', 7)
            if not 0 <= (today - stamp).days < ttl or (request.get('userOnly') and row['src'] != 'U'):
                if not store.delete_item(row['item_id']):
                    raise ValueError('Cannot filter expired record')
        hits = store.read(request['query'], max_items=request['max_items'], include_history=False,
                          include_src_a=False, record_hits=False)
        if not isinstance(hits, list):
            raise TypeError('Unexpected MemKernel trace response')
        items = []
        for hit in hits:
            stamp, text = unpack(hit.text)
            items.append(dict(text=text, src=hit.src.name, date=stamp.isoformat(), score=hit.rerank_score))
        return dict(items=items, profile=[], failing=False)
    if op not in ('turn', 'report'):
        raise ValueError('invalid operation')
    stored = write(store, request['text'], 'U' if op == 'turn' else 'T', today)
    if stored:
        save(store, path)
    return dict(pending=0, stored=stored)


def acquire(root):
    # The upstream lock is nonblocking and supports both POSIX and Windows.
    deadline = time.monotonic() + 10
    while True:
        try:
            return lock_data_dir(root)
        except RuntimeError:
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.05)


if __name__ == '__main__':
    os.umask(0o077)
    root = prepare_data_dir(Path(sys.argv[1]))
    try:
        capacity = int(sys.argv[2])
    except (ValueError, IndexError) as exc:
        raise SystemExit('Invalid capacity') from exc
    for line in sys.stdin:
        try:
            request = json.loads(line)
            with acquire(root):
                result = run(root, request, capacity, datetime.now(timezone.utc).date())
            print(json.dumps({'result': result}, allow_nan=False), flush=True)
        except MigrationError as exc:
            print(json.dumps({'error': str(exc)}), flush=True)
        except Exception as exc:
            # Native errors may quote the original fact or prompt.
            print(json.dumps({'error': 'Local memory operation failed: ' + type(exc).__name__}), flush=True)
