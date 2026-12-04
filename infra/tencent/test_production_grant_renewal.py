import datetime as dt
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('renewal', Path(__file__).with_name('production-grant-renewal.py'))
renewal = importlib.util.module_from_spec(spec)
spec.loader.exec_module(renewal)


class GrantRenewal(unittest.TestCase):
    def test_expiry_only_restart_revocation_and_scope(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            grants, pins = base / 'grants', base / 'pins'
            grants.mkdir()
            pins.mkdir()
            uid, gid = os.getuid(), os.getgid()
            expiry = '2027-12-04T06:27:57Z'
            end = dt.datetime.fromisoformat(expiry.replace('Z', '+00:00'))
            grant = {'environment': 'production', 'expiresAt': expiry, 'capabilities': ['shipping.query'], 'amountLimit': 300}
            pin = {'name': 'example.json', 'termsSha256': renewal.terms(grant), 'expected': expiry}
            def write(path, data):
                renewal.atomic(path, data, uid, gid)
            def run(when):
                return renewal.renew('shipping', when, grants, pins, uid, uid)
            file, anchor = grants / 'example.json', pins / 'shipping.json'
            write(file, grant)
            write(anchor, pin)
            self.assertEqual(run(end - dt.timedelta(days=31)), 'current')
            self.assertEqual(run(end - dt.timedelta(days=30)), 'renewed')
            updated = json.loads(file.read_text())
            self.assertEqual(updated, {**grant, 'expiresAt': (end + renewal.TERM).isoformat().replace('+00:00', 'Z')})
            write(anchor, {**pin, 'pending': updated['expiresAt']})
            self.assertEqual(run(end), 'renewed')
            self.assertEqual(run(end), 'current')
            write(file, {**updated, 'amountLimit': 301})
            with self.assertRaisesRegex(ValueError, 'terms_changed'):
                run(end)
            write(file, {**grant, 'expiresAt': expiry})
            with self.assertRaisesRegex(ValueError, 'deadline_changed'):
                run(end - dt.timedelta(days=1))
            with self.assertRaisesRegex(ValueError, 'expired'):
                run(end)
            file.unlink()
            with self.assertRaises(FileNotFoundError):
                run(end)


if __name__ == '__main__':
    unittest.main()
