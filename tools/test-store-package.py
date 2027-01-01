#!/usr/bin/env python3
"""Structure/selection regressions. Synthetic ELF is never executed or signed."""
import hashlib
import io
from pathlib import Path
import runpy
import struct
import tarfile
import tempfile
import unittest

P=runpy.run_path(str(Path(__file__).with_name('store-package.py')))

def archive(files):
    out=io.BytesIO()
    with tarfile.open(fileobj=out,mode='w:gz') as t:
        for name,(b,mode) in files.items():
            m=tarfile.TarInfo(name); m.size=len(b); m.mode=mode; t.addfile(m,io.BytesIO(b))
    return out.getvalue()


class Candidate(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.folder=Path(self.tmp.name)

    def build(self, variant='plain', arch='x86_64', mutate=None, rename=None):
        app, display=P['APPS'][variant]; version='1.3.9'
        fields=P['template_fields'](variant,arch,version)
        spec=P['expected'](variant,arch,version)
        outer={k:(v,0o755 if k.startswith('cmd/') else 0o644) for k,v in spec.items() if not k.startswith('app/')}
        inner={k[4:]:(v,0o644) for k,v in spec.items() if k.startswith('app/')}
        # Only what the selection/ELF classifier needs for this structural test.
        core=bytearray(b'\x7fELF\x02\x01'+bytes(58))
        struct.pack_into('<H',core,18,P['PLATFORM'][arch][1])
        core+=b'GLIBC_2.31\0NWT_STORE_PROFILE_1\0'+('NWT_STORE_EDITION_'+variant.upper()+'_1').encode()
        inner['server/nas-webterm-'+arch]=(bytes(core),0o755)
        inner.update({
            'ui/index.html':(b'<meta name="nas-webterm-profile" content="store"><script src="__FN_BASE_RAW__assets/index-abc.js"></script>',0o644),
            'ui/assets/index-abc.js':(b'console.info(0)',0o644),
            'ui/assets/index-abc.css':(b':root { color: blue }',0o644),
            'ui/assets/addon-webgl-abc.js':(b'export {}',0o644),
            'ui/legal/licenses/RUST-STDLIB-COPYRIGHT.html.txt':(b'license '+b'x'*1024,0o644),
        })
        if mutate: mutate(fields,outer,inner)
        payload=archive(inner); fields['checksum']=hashlib.md5(payload,usedforsecurity=False).hexdigest()
        outer['manifest']=(''.join(f'{k} = {v}\n' for k,v in fields.items()).encode(),0o644)
        outer['app.tgz']=(payload,0o644)
        p=self.folder/(rename or f'{app}-{version}-store-{arch}-unsigned.fpk')
        p.write_bytes(archive(outer)); return p

    def test_editions_and_cpus(self):
        for variant in P['APPS']:
            for arch in P['PLATFORM']:
                with self.subTest(variant=variant,arch=arch):
                    kind,*_=P['inspect'](self.build(variant,arch))
                    self.assertEqual(kind,'unsigned')

    def test_only_verified_files_reconstructed_for_local_signer(self):
        source=self.build(); target=self.folder/'stage'
        P['unpack'](source,target)
        self.assertEqual((target/'cmd/main').stat().st_mode & 0o777,0o755)
        self.assertTrue((target/'app/ui/legal/privacy.md').is_file())
        self.assertFalse((target/'app.tgz').exists())
        self.assertFalse((target/'app/config').exists())

    def test_appid_platform_and_filename(self):
        for field,value in [('appname','nas-webterm-ai'),('platform','all'),('platform','arm')]:
            with self.subTest(field=field,value=value),self.assertRaisesRegex(ValueError,'wrong store manifest'):
                P['inspect'](self.build(mutate=lambda f,o,i:f.update({field:value})))
        with self.assertRaisesRegex(ValueError,'original'):
            P['inspect'](self.build(rename='nas-webterm-1.3.9.fpk'))

    def test_arch_package_boundaries(self):
        key='server/nas-webterm-x86_64'
        for b,error in [(b'invalid','wrong CPU'),(b'NWT_MANUAL_PROFILE_1','privilege profile'),
                        (b'NWT_STORE_EDITION_AI_1','compiled edition'),(b'GLIBC_2.40','glibc')]:
            def mutate(f,o,i):
                old=i[key][0]
                i[key]=(b if b==b'invalid' else old+b,0o755)
            with self.subTest(error=error), self.assertRaisesRegex(ValueError,error):
                P['inspect'](self.build(mutate=mutate))

    def test_no_manual_hook_privilege_or_unexpected_payload(self):
        cases=[
            (lambda f,o,i:o.update({'config/privilege':(b'{"defaults":{"run-as":"root"}}',0o644)}),'unreviewed'),
            (lambda f,o,i:o.update({'cmd/old-root-hook':(b'not used',0o755)}),'outer FPK'),
            (lambda f,o,i:i.update({'config/privilege':(b'{}',0o644)}),'modified store resource'),
            (lambda f,o,i:i.update({'server/nas-webterm-aarch64':(b'test',0o755)}),'unexpected payload'),
            (lambda f,o,i:i.update({'ui/assets/nerd-abc.woff2':(b'not redistributable',0o644)}),'unexpected payload'),
            (lambda f,o,i:i.update({'ui/assets/index-abc.css':(b'@font-face {}',0o644)}),'device fonts'),
            (lambda f,o,i:i.pop('ui/legal/privacy.md'),'modified store resource'),
            (lambda f,o,i:i.update({'ui/index.html':(b'<script src="__FN_BASE_RAW__assets/index-abc.js"></script>',0o644)}),'store Vite profile'),
            (lambda f,o,i:i.pop('ui/legal/licenses/RUST-STDLIB-COPYRIGHT.html.txt'),'toolchain notices'),
            (lambda f,o,i:i.update({'ui/assets/index-abc.js':(b'execute_command',0o644)}),'AI UI'),
            (lambda f,o,i:i.update({'ui/assets/index-other.js':(b'',0o644)}),'stale store assets'),
        ]
        for fn,error in cases:
            with self.subTest(error=error), self.assertRaisesRegex(ValueError,error):
                P['inspect'](self.build(mutate=fn))

    def test_unsigned_cannot_be_renamed_signed(self):
        p=self.build(); signed=p.with_name(p.name.replace('-unsigned.','-signed.')); p.rename(signed)
        with self.assertRaisesRegex(ValueError,'signature'): P['inspect'](signed)

if __name__=='__main__':
    unittest.main()
