#!/usr/bin/env python3
"""Stage only the store profile; independently inspect its actual fnpack bytes.

Use on the same reviewed checkout as the candidate. Packaging policy below is
shared by CI and the offline signer; crossing manual/store boundaries is an
error, not an inferred migration. Signing keys never enter this program.
"""
import argparse
import hashlib
import io
import json
import re
import runpy
import struct
import subprocess
import sys
import tarfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HEADERS = runpy.run_path(str(ROOT / 'tools/verify-fpk-headers.py'))
PLATFORM = {'x86_64': ('x86', 62), 'aarch64': ('arm', 183)}
APPS = {'plain': ('nas-webterm', 'Nas终端'), 'ai': ('nas-webterm-ai', 'Nas终端 AI')}
FILENAME = re.compile(r'(nas-webterm(?:-ai)?)-(\d+\.\d+\.\d+)-store-(x86_64|aarch64)-(unsigned|signed)\.fpk')
ASSETS = re.compile(r'ui/assets/(?:index-[a-zA-Z0-9_-]+\.(?:js|css)|addon-webgl-[a-zA-Z0-9_-]+\.js)')
LEGAL = ('terms.md', 'privacy.md', 'permissions.md', 'THIRD_PARTY_NOTICES.md')
SIGN_FILES = {'META-INF/signature.json', 'META-INF/checksums.json', 'META-INF/developer.crt'}
MAX = 128 * 1024 * 1024


def need(cond, message):
    if not cond:
        raise ValueError(message)


def filebytes(p):
    need(p.is_file() and not p.is_symlink(), f'missing/non-regular input: {p}')
    return p.read_bytes()


def entries(path):
    need(path.is_dir() and not path.is_symlink(), f'missing/indirect directory: {path}')
    return sorted(p for p in path.rglob('*') if p.is_symlink() or not p.is_dir())


def template_fields(variant, arch, version):
    """Do not ship the manual manifest's root identity / AI policy descriptions."""
    app, display = APPS[variant]
    fields = HEADERS['manifest_fields'](filebytes(ROOT / 'manifest'))
    fields.update(appname=app, display_name=display, platform=PLATFORM[arch][0], version=version,
                  desktop_applaunchname=app+'.Application',
                  desc='从飞牛管理员桌面进入多标签终端。服务与终端使用独立的应用账户，不切换系统用户，不开放额外 TCP 端口。支持分屏、搜索、重连与触屏键栏。'
                       + (' 可选 AI 助手在你配置服务商后使用；请先阅读应用内的隐私声明。' if variant == 'ai' else ''),
                  changelog='商店专用构建：应用账户运行，普通版与 AI 版分别安装。不支持从手动管理员版就地升级。')
    fields.pop('checksum', None)
    return fields


def expected(variant, arch, version):
    """Exact, reviewed control files and legal documents; no manual hooks."""
    app, display = APPS[variant]
    result = {}
    for part in ('cmd', 'config', 'wizard'):
        root = ROOT/'packaging/store'/part
        for src in entries(root):
            data = filebytes(src).decode('utf-8')
            for key, value in {'@APP_ID@':app, '@DISPLAY_NAME@':display, '@VERSION@':version}.items():
                data = data.replace(key, value)
            need(not re.search(r'@[A-Z_]+@', data), f'unexpanded token: {src.name}')
            key = part + '/' + src.relative_to(root).as_posix()
            result[key] = data.encode()
    for f in ('cmd/main', 'cmd/install_callback', 'cmd/upgrade_callback', 'config/resource',
              'config/privilege', 'wizard/install'):
        need(f in result, f'missing store component {f}')
    privilege = json.loads(result['config/privilege'])
    need(privilege.get('defaults') == {'run-as': 'package'}
         and set(privilege) <= {'defaults', 'username', 'groupname'}
         and all(privilege.get(k, app) == app for k in ('username', 'groupname')),
         'store requires a distinct package user, no privilege overrides or extra groups')
    desktop = json.loads(filebytes(ROOT/'app/ui/config'))['.url']['nas-webterm.Application']
    desktop.update(title=display, gatewayPrefix='/app/'+app, url='/app/'+app, allUsers=False)
    result['app/ui/config'] = (json.dumps({'.url': {app+'.Application': desktop}},
                                          ensure_ascii=False, indent=2)+'\n').encode()
    for f in ('ICON.PNG', 'ICON_256.PNG', 'LICENSE'):
        result[f] = filebytes(ROOT/f)
    result['app/ui/legal/LICENSE'] = result['LICENSE']
    for f in ('icon_64.png', 'icon_256.png'):
        result['app/ui/images/'+f] = filebytes(ROOT/'app/ui/images'/f)
    doc = ROOT/'docs/store'
    for f in LEGAL:
        result['app/ui/legal/'+f] = filebytes(doc/f)
    for src in entries(doc/'licenses'):
        key = src.relative_to(doc).as_posix()
        need(not any(part.startswith('.') for part in Path(key).parts) and
             src.suffix.lower() not in {'.key','.pem','.crt','.zip','.gz'},
             f'invalid license inventory path: {key}')
        data = filebytes(src)
        need(0 < len(data) <= 2048*1024 and b'PRIVATE KEY-----' not in data,
             f'invalid license text {key}')
        data.decode('utf-8')
        result['app/ui/legal/'+key] = data
    need(any('/legal/licenses/' in k for k in result), 'empty third-party license directory')
    return result


def check_ui(ui, variant):
    need('ui/index.html' in ui and b'__FN_BASE_RAW__assets/' in ui['ui/index.html'], 'missing gateway UI')
    need(b'name="nas-webterm-profile" content="store"' in ui['ui/index.html'],
         'not the store Vite profile')
    seen = {k for k in ui if k.startswith('ui/assets/')}
    for pat in ('index-*.js', 'index-*.css', 'addon-webgl-*.js'):
        need(sum(Path(k).match(pat) for k in seen) == 1, 'missing or stale store assets: '+pat)
    for k in seen:
        need(ASSETS.fullmatch(k), 'unapproved UI asset: '+k)
        b = ui[k]
        need(b'data:font/' not in b and b'nerd.woff2' not in b and b'@font-face' not in b,
             'only device fonts may be used in this store package')
    need(re.search(rb'__FN_BASE_RAW__assets/index-[\w-]+\.js',ui['ui/index.html']),
         'missing application entrypoint')
    for ref in re.findall(rb'__FN_BASE_RAW__(assets/[\w.-]+)',ui['ui/index.html']):
        need('ui/'+ref.decode() in seen, 'unresolved UI entrypoint')
    if variant == 'plain':
        for b in [ui['ui/index.html'], *(ui[k] for k in seen)]:
            for token in (b'api/ai', b'execute_command', b'ai-settings-dialog', b'id="ai-input"'):
                need(token not in b, 'AI UI in plain package')


def check_core(data, arch, variant):
    need(data[:6] == b'\x7fELF\x02\x01' and len(data) >= 64 and
         struct.unpack_from('<H', data, 18)[0] == PLATFORM[arch][1], 'wrong CPU or invalid ELF')
    need(b'NWT_STORE_PROFILE_1' in data and b'NWT_MANUAL_PROFILE_1' not in data,
         'wrong compiled privilege profile')
    markers={v:('NWT_STORE_EDITION_'+v.upper()+'_1').encode() for v in APPS}
    need(all((marker in data)==(v==variant) for v,marker in markers.items()),
         'wrong compiled edition')
    versions = [tuple(map(int, v.split(b'.'))) for v in re.findall(rb'GLIBC_([0-9]+(?:\.[0-9]+)+)', data)]
    need(versions and max(versions) <= (2,34), 'unverified or excessive glibc requirement')


def write(p, b, mode=0o644):
    p.parent.mkdir(parents=True, exist_ok=True)
    with p.open('xb') as f:
        f.write(b)
    p.chmod(mode)


def stage(args):
    variant, arch, version = args.edition, args.arch, args.version
    base, target = args.built, args.directory
    need(re.fullmatch(r'\d+\.\d+\.\d+',version), 'invalid version')
    target.mkdir()  # refuse stale/colliding targets
    fields = template_fields(variant,arch,version)
    spec = expected(variant,arch,version)
    for k, data in spec.items():
        write(target/k,data,0o755 if k.startswith('cmd/') else 0o644)
    write(target/'manifest',''.join(f'{k} = {v}\n' for k,v in fields.items()).encode())
    # Exact toolchain inventory, served as plain .txt rather than active HTML.
    sysroot = Path(subprocess.check_output(['rustc','--print','sysroot'],text=True).strip())
    notices = filebytes(sysroot/'share/doc/rust/COPYRIGHT-library.html')
    write(target/'app/ui/legal/licenses/RUST-STDLIB-COPYRIGHT.html.txt',notices)
    src = base/'.ui'/variant/'ui'
    ui = {'ui/'+p.relative_to(src).as_posix():filebytes(p) for p in entries(src)}
    need(all(k=='ui/index.html' or ASSETS.fullmatch(k) for k in ui), 'unexpected Vite output')
    check_ui(ui,variant)
    for k,b in ui.items():
        if k=='ui/index.html':
            b=re.sub(rb'<title>[^<]*</title>', ('<title>'+APPS[variant][1]+'</title>').encode(), b, count=1)
        write(target/'app'/k,b)
    binname='nas-webterm-'+arch
    data=filebytes(base/'.bins'/variant/binname)
    check_core(data,arch,variant)
    write(target/'app/server'/binname,data,0o755)


def contents(t, label):
    files = HEADERS['check'](t,label)
    need(len(files)<2048 and sum(m.size for m in files.values())<=MAX, 'archive too large')
    need(all(m.mode==0o755 for m in files.values() if m.isdir() and not m.name.startswith('META-INF')), 'package directory must be traversable (0755)')
    return {n:(t.extractfile(m).read(),m.mode) for n,m in files.items() if m.isfile()}


def inspect(path):
    m=FILENAME.fullmatch(path.name)
    need(m and path.is_file() and not path.is_symlink() and path.stat().st_size<=MAX,
         'need original, single-architecture store filename and regular FPK')
    app, version, arch, kind=m.groups()
    variant='plain' if app=='nas-webterm' else 'ai'
    with tarfile.open(path,'r:gz') as tar:
        outer=contents(tar, 'FPK')
    def get(name):
        need(name in outer,name+' missing')
        return outer[name][0]
    manifest=HEADERS['manifest_fields'](get('manifest'))
    payload=get('app.tgz')
    checksum=manifest.pop('checksum',None)
    need(hashlib.md5(payload, usedforsecurity=False).hexdigest()==checksum, 'fnpack payload checksum mismatch')
    need(manifest==template_fields(variant,arch,version),'wrong store manifest/app/platform/version')
    with tarfile.open(fileobj=io.BytesIO(payload),mode='r:gz') as tar:
        inner=contents(tar,'app.tgz')
    spec=expected(variant,arch,version)
    outspec={k:b for k,b in spec.items() if not k.startswith('app/')}
    need(set(outer)==outspec.keys()|{'app.tgz','manifest'}|(SIGN_FILES if kind=='signed' else set()), 'unexpected or missing outer FPK contents/signature')
    for k,b in outspec.items():
        need(outer[k]==(b,0o755 if k.startswith('cmd/') else 0o644),'unreviewed packaging control file or mode: '+k)
    if kind=='signed':
        for k in SIGN_FILES: need(0<len(get(k))<=2*1024*1024,'missing or oversized signature metadata')
    inspec={k[4:]:b for k,b in spec.items() if k.startswith('app/')}
    # Official fnpack 1.2.x also duplicates config inside app.tgz. If present,
    # require an exact match rather than letting a shadow control file through.
    for k in inner:
        if k.startswith('config/'):
            need(k in outspec,'unexpected shadow config '+k)
            inspec[k]=outspec[k]
    for k,b in inspec.items():
        need(k in inner and inner[k]==(b,0o644),'missing or modified store resource: '+k)
    binary='server/nas-webterm-'+arch
    for k,(b,mode) in inner.items():
        if k in inspec: continue
        if k=='ui/legal/licenses/RUST-STDLIB-COPYRIGHT.html.txt':
            need(mode==0o644 and 1024 < len(b) <= 16*1024*1024 and b'license' in b.lower(), 'missing toolchain license inventory')
            continue
        if k==binary:
            need(mode==0o755,'wrong executable mode')
        else:
            need((k=='ui/index.html' or ASSETS.fullmatch(k)) and mode==0o644,'unexpected payload path/mode: '+k)
    need('ui/legal/licenses/RUST-STDLIB-COPYRIGHT.html.txt' in inner,'missing toolchain notices')
    need(binary in inner,'missing architecture-specific core')
    check_core(inner[binary][0],arch,variant)
    check_ui({k:b for k,(b,_) in inner.items()},variant)
    return (kind,manifest,outer,inner)


def unpack(path,target):
    kind,fields,outer,inner=inspect(path)
    need(kind=='unsigned','will only sign the original unsigned candidate')
    target.mkdir()
    write(target/'manifest',''.join(f'{k} = {v}\n' for k,v in fields.items()).encode())
    for k,(b,mode) in outer.items():
        if k not in ('app.tgz','manifest'):
            write(target/k,b,mode)
    for k,(b,mode) in inner.items():
        if not k.startswith('config/'): write(target/'app'/k,b,mode)
    for p in target.rglob('*'):
        if p.is_dir(): p.chmod(0o755)


def same(unsigned,signed):
    a,m1,o1,i1=inspect(unsigned); b,m2,o2,i2=inspect(signed)
    need(a=='unsigned' and b=='signed' and m1==m2 and i1==i2,'signed payload differs from accepted candidate')
    omit={'app.tgz','manifest'}|SIGN_FILES
    need({k:v for k,v in o1.items() if k not in omit}=={k:v for k,v in o2.items() if k not in omit},
         'signed controls differ from accepted candidate')


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    sub=parser.add_subparsers(dest='cmd', required=True)
    s=sub.add_parser('stage'); s.add_argument('edition',choices=APPS); s.add_argument('arch',choices=PLATFORM)
    s.add_argument('version'); s.add_argument('built',type=Path); s.add_argument('directory',type=Path)
    for command in ('verify','unpack-for-signing','compare-signed'):
        p=sub.add_parser(command); p.add_argument('candidate',type=Path)
        if command!='verify': p.add_argument('target',type=Path)
    args=parser.parse_args()
    if args.cmd=='stage': stage(args)
    elif args.cmd=='verify': inspect(args.candidate); print('Verified store candidate: '+args.candidate.name)
    elif args.cmd=='unpack-for-signing': unpack(args.candidate,args.target)
    else: same(args.candidate,args.target)

if __name__=='__main__':
    try: main()
    except (KeyError,ValueError,OSError,EOFError,UnicodeError,tarfile.TarError) as e:
        sys.exit('Store packaging check failed: '+str(e))
