#!/usr/bin/env python3
"""Verify the actual fnpack headers, not post-extraction stat on the CI runner."""
import io
import pathlib
import re
import sys
import tarfile


def check(archive, label):
    members = {}
    for m in archive:
        p = pathlib.PurePosixPath(m.name)
        if p.is_absolute() or '..' in p.parts or not p.parts or str(p) != m.name:
            raise ValueError(f'{label}: non-canonical path {m.name!r}')
        if m.name in members:
            raise ValueError(f'{label}: duplicate archive entry {m.name!r}')
        if not (m.isfile() or m.isdir()):
            raise ValueError(f'{label}/{m.name}: expected regular file or directory')
        # Extraction by names and by numeric IDs must agree. Do not permit
        # group/world write or elevated mode bits on root-operated app files.
        if (m.uid, m.gid) != (0, 0) or m.uname not in ('', 'root') or m.gname not in ('', 'root'):
            raise ValueError(f'{label}/{m.name}: owner must be root:root (0:0), got {m.uid}:{m.gid} ({m.uname!r}:{m.gname!r})')
        if m.mode & 0o7022 or (m.isdir() and not (m.mode & 0o100)):
            raise ValueError(f'{label}/{m.name}: unsafe permissions {m.mode:o}')
        members[m.name] = m
    return members


def manifest_fields(data):
    # fnpack reads INI and serializes a literal unquoted semicolon as a
    # detached comment line. The final package (not just the source
    # template) must have one unambiguous field per line. This is our own
    # release budget, not an undocumented limit attributed to fnOS.
    fields = {}
    for line in data.decode('utf-8').splitlines():
        if not line.strip():
            continue
        m = re.fullmatch(r'([a-zA-Z_][a-zA-Z0-9_]*)[ \t]*=[ \t]*(.*)', line)
        if not m or m[1] in fields:
            raise ValueError('manifest: expected an unambiguous key=value per line')
        fields[m[1]] = m[2]
    note = fields.get('changelog', '')
    if not note or len(note.encode('utf-8')) > 4096:
        raise ValueError('manifest: keep the current changelog between 1 and 4096 bytes; archive older notes in documentation')
    return fields


def main(path):
    with tarfile.open(path, 'r:gz') as outer:
        entries = check(outer, 'FPK')
        payload = entries.get('app.tgz')
        if payload is None or not payload.isfile() or not (0 < payload.size <= 128 * 1024 * 1024):
            raise ValueError('missing or invalid app.tgz')
        manifest = entries.get('manifest')
        if manifest is None or not manifest.isfile() or not (0 < manifest.size <= 65536):
            raise ValueError('missing or oversized manifest')
        manifest_fields(outer.extractfile(manifest).read())
        inner_file = outer.extractfile(payload)
        with tarfile.open(fileobj=io.BytesIO(inner_file.read()), mode='r:gz') as inner:
            inner_members = check(inner, 'app.tgz')
        print(f'FPK ownership/modes verified: {len(entries)} outer and {len(inner_members)} payload entries')


if __name__ == '__main__':
    try:
        main(sys.argv[1])
    except (ValueError, KeyError, OSError, EOFError, tarfile.TarError) as e:
        sys.exit(f'Invalid FPK headers: {e}')
