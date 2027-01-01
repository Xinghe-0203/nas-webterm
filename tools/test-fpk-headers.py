#!/usr/bin/env python3
"""Regression: a valid outer UID must not hide an old runner-owned payload."""
import contextlib
import io
import pathlib
import runpy
import tarfile
import tempfile
import unittest

verify = runpy.run_path(str(pathlib.Path(__file__).with_name('verify-fpk-headers.py')))['main']


def archive(name, content, uid=0, uname='root', manifest=None):
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode='w:gz') as tar:
        member = tarfile.TarInfo(name)
        member.uid = member.gid = uid
        member.uname = member.gname = uname
        member.size = len(content)
        member.mode = 0o755
        tar.addfile(member, io.BytesIO(content))
        if manifest is not None:
            member = tarfile.TarInfo('manifest')
            member.size = len(manifest)
            tar.addfile(member, io.BytesIO(manifest))
    return out.getvalue()


class HeaderTest(unittest.TestCase):
    def verify(self, outer=0, inner=0, uname='root', manifest=b'changelog = current update\n'):
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / 'test.fpk'
            path.write_bytes(archive('app.tgz', archive('server/test', b'test', inner, uname), outer, manifest=manifest))
            with contextlib.redirect_stdout(io.StringIO()):
                verify(path)

    def test_accepted(self):
        self.verify()

    def test_truncated_changelog_reordered_comment(self):
        with self.assertRaisesRegex(ValueError, 'key=value'):
            self.verify(manifest=b'; old detached text\nchangelog = current version\n')

    def test_unbounded_changelog(self):
        with self.assertRaisesRegex(ValueError, '4096'):
            self.verify(manifest=b'changelog=' + b'x' * 4097)

    def test_old_wrapper_owner(self):
        with self.assertRaisesRegex(ValueError, 'FPK/app.tgz: owner'):
            self.verify(outer=1001)

    def test_old_payload_owner(self):
        with self.assertRaisesRegex(ValueError, 'app.tgz/server/test: owner'):
            self.verify(inner=1001)

    def test_numeric_name_disagreement(self):
        with self.assertRaisesRegex(ValueError, 'owner'):
            self.verify(uname='runner')


if __name__ == '__main__':
    unittest.main()
