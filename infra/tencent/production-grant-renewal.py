#!/usr/bin/python3
"""Renew only the three root-pinned CISME business grants, never a provider token."""
import datetime as dt
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import stat
import tempfile

GRANTS = Path('/etc/cisme-wechat-pay')
STATE = Path('/var/lib/cisme-grant-renewal')
WINDOW = dt.timedelta(days=30)
TERM = dt.timedelta(days=365)
LABELS = ('shipping', 'commerce', 'recovery')


def terms(grant):
    fields = {key: value for key, value in grant.items() if key != 'expiresAt'}
    return hashlib.sha256(json.dumps(fields, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()).hexdigest()


def atomic(path, value, owner, group):
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix='.renew-')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as output:
            json.dump(value, output, ensure_ascii=False, indent=2)
            output.write('\n')
            output.flush()
            os.fchown(output.fileno(), owner, group)
            os.fchmod(output.fileno(), 0o600)
            os.fsync(output.fileno())
        os.replace(temporary, path)
        directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        Path(temporary).unlink(missing_ok=True)


def protected(path, uid):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as source:
        info = os.fstat(source.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != uid or info.st_nlink != 1
                or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 65536):
            raise ValueError('protected_file_changed')
        return json.load(source), info


def renew(label, now, grants, state, service_uid, pin_uid):
    pin_file = state / (label + '.json')
    pin, pin_info = protected(pin_file, pin_uid)
    name = pin['name']
    if Path(name).name != name or not name.endswith('.json'):
        raise ValueError('invalid_pinned_name')
    path = grants / name
    grant, info = protected(path, service_uid)
    if grant.get('environment') != 'production' or terms(grant) != pin['termsSha256']:
        raise ValueError('grant_terms_changed')
    expires = grant['expiresAt']
    deadline = dt.datetime.fromisoformat(expires.replace('Z', '+00:00'))
    if deadline <= now:
        raise ValueError('grant_expired')
    # A crash can leave either side of the atomic grant replacement on disk.
    pending = pin.get('pending')
    if pending is not None and expires == pending:
        pin['expected'] = expires
        pin.pop('pending')
        atomic(pin_file, pin, pin_info.st_uid, pin_info.st_gid)
        return 'renewed'
    if expires != pin['expected']:
        raise ValueError('grant_deadline_changed')
    if deadline - now > WINDOW:
        return 'current'
    following = (deadline + TERM).isoformat().replace('+00:00', 'Z')
    if pending is not None and pending != following:
        raise ValueError('renewal_journal_changed')
    pin['pending'] = following
    atomic(pin_file, pin, pin_info.st_uid, pin_info.st_gid)
    original, current = protected(path, service_uid)
    if original != grant or (current.st_ino, current.st_gid) != (info.st_ino, info.st_gid):
        raise ValueError('grant_changed_during_renewal')
    atomic(path, {**grant, 'expiresAt': following}, info.st_uid, info.st_gid)
    pin['expected'] = pin.pop('pending')
    atomic(pin_file, pin, pin_info.st_uid, pin_info.st_gid)
    return 'renewed'


def main():
    if os.geteuid() != 0:
        raise SystemExit(1)
    for directory in (GRANTS, STATE):
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise SystemExit('invalid_protected_directory')
    now = dt.datetime.now(dt.timezone.utc)
    uid = pwd.getpwnam('cisme').pw_uid
    failed = False
    with Path('/opt/cisme/.production-upgrade.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        for label in LABELS:
            try:
                print(label, renew(label, now, GRANTS, STATE, uid, 0))
            except (OSError, ValueError, KeyError, TypeError):
                print(label, 'requires_review')
                failed = True
    return int(failed)


if __name__ == '__main__':
    raise SystemExit(main())
