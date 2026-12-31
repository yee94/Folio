"""Black-box tests of the installed source-first CLIs, without a JS host."""
import argparse
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile


def check(exe, kind):
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        def run(*args, error=None):
            proc = subprocess.run([exe, *args], cwd=root, capture_output=True, timeout=40,
                                  env={**os.environ, 'PATH': ''})
            if error:
                assert proc.returncode == 1 and json.loads(proc.stderr)['error'] == error, proc.stderr
                return
            assert proc.returncode == 0, (args[0], proc.stderr[-256:])
            if args[0] == 'request':
                return proc.stdout.decode().strip()
            return json.loads(proc.stdout)

        (root/'exchange').mkdir()
        caps = run('capabilities')
        assert caps['version'] == 3 and 'trust' not in caps['commands']
        run('trust','a','device.pub',error='invalid_command')
        config = root/'legacy.json'
        config.write_text('{"adapter":"sqlite"}')
        run('status','legacy.json',error='invalid_source' if kind=='file' else 'space_missing')
        assert not (root/'legacy.json.folio').exists()
        def direct(listener,client):
            with subprocess.Popen([exe,'listen',listener,'127.0.0.1:0','--once'],cwd=root,
                                  env={**os.environ,'PATH':''}, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
                try:
                    line = proc.stdout.readline()
                    assert line, proc.stderr.read()
                    port = json.loads(line)['port']
                    result = run('sync',client,'--peer',f'127.0.0.1:{port}')
                    out,err = proc.communicate(timeout=10)
                    assert proc.returncode == 0, (out,err)
                    return result
                finally:
                    if proc.poll() is None: proc.kill()
        for device in 'abcde':
            if kind == 'file':
                (root/device).mkdir()
            else:
                db = sqlite3.connect(root/device)
                db.executescript('CREATE TABLE records(k TEXT, id INTEGER, data BLOB, PRIMARY KEY(id,k)); CREATE TABLE local(secret TEXT);')
                db.close()
        opts = ['--tables', 'records'] if kind == 'sqlite' else []
        if kind=='sqlite':
            run('init','a','--tables','records','--columns','id,data',error='missing_key_column')
            run('init','a','--tables','records','--columns','id,k,absent',error='invalid_column_selection')
        run('init','a','--join','old.secret',error='invalid_init_option')
        run('init','a','--exchange','exchange',*opts)
        run('resolve','a','decision.json',error='invalid_arguments')
        for device in 'bcde':
            public = run('request',device)
            invitation = device+'.folio-invite'
            run('invite','a',public,invitation)
            if device == 'c':
                run('join',device,'b.folio-invite',error='wrong_device')
                run('invite','b',public,'fake.folio-invite',error='owner_required')
                bad = json.loads((root/invitation).read_bytes())
                bad['certificate'] = '00'*64
                (root/'bad.folio-invite').write_text(json.dumps(bad))
                run('join',device,'bad.folio-invite',error='untrusted_writer')
            run('join',device,invitation,'--exchange','exchange')
        if kind == 'sqlite':
            db = sqlite3.connect(root/'b')
            db.executescript("INSERT INTO records VALUES ('abc',7,x'00ff'); INSERT INTO local VALUES('private');")
            db.close()
            assert direct('c','b')['sent']==1
            assert direct('d','c')['sent']==1
            run('sync','b')
            for side in 'cdea':
                run('sync',side)
                db = sqlite3.connect(root/side)
                assert db.execute('select * from records').fetchall() == [('abc',7,b'\0\xff')]
                assert not db.execute('select * from local').fetchall()
                db.close()
            return
        base = b'one\r\ntwo\r\nthree\n'
        files = {'README':base, 'a.txt':b'b:AAAA', 'test.py':base, 'settings.json':b'{"a":1,"b":2}',
                 'image.png':b'\x89PNG\r\n\x1a\n'+os.urandom(8192), 'empty':b'', 'document.pdf':b'%PDF-1.5\n',
                 'binary.md':bytes(range(256)), 'utf8.md':b'\xef\xbb\xbf'+base,
                 'photo/中文.csv':'城,市\r\n'.encode(), 'le.ini':b'\xff\xfe'+base.decode().encode('utf-16le'),
                 'be.cfg':b'\xfe\xff'+base.decode().encode('utf-16be')}
        for name,value in files.items():
            path = root/'b'/name
            path.parent.mkdir(exist_ok=True)
            path.write_bytes(value)
        for name in ['.env','secret.folio-invite','live.db','live.db-wal']:
            (root/'b'/name).write_bytes(b'private')
        snapshot = run('sync','b','--snapshot')['snapshot']
        for side in 'cdea':
            run('sync',side,*(['--bootstrap',snapshot] if side=='e' else []))
            for name,value in files.items():
                assert (root/side/name).read_bytes()==value, name
            assert not (root/side/'.env').exists() and not (root/side/'live.db').exists()
        for name in ['README','test.py','settings.json','le.ini']:
            for side in 'bc':
                if name=='settings.json':
                    value = b'{"a":3,"b":2}' if side=='b' else b'{"a":1,"b":4}'
                else:
                    value = base.replace(b'one', b'ONE') if side=='b' else base.replace(b'three', b'THREE')
                    if name=='le.ini': value=b'\xff\xfe'+value.decode().encode('utf-16le')
                (root/side/name).write_bytes(value)
            for side in 'bcb': run('sync',side)
            for side in 'bc':
                value = (root/side/name).read_bytes()
                if name=='settings.json': assert json.loads(value)=={'a':3,'b':4}
                else: assert (value.decode('utf-16') if name=='le.ini' else value.decode())=='ONE\r\ntwo\r\nTHREE\n'
        for side in 'bc': (root/side/'image.png').write_bytes(b'\0'+side.encode())
        for side in 'bcb': run('sync',side)
        for side in 'bc':
            variants = list((root/side/'.folio/space.folio/conflicts').glob('*/image.png'))
            assert {p.read_bytes() for p in variants} == {b'\0b',b'\0c'}
            assert len(run('conflicts',side)) == 1
        branch = run('conflicts','c')[0]['branches'][0]
        run('resolve','c','--keep','image.png',branch)
        for side in 'cb': assert run('sync',side)['conflicts']==0
        assert (root/'b/image.png').read_bytes()==(root/'c/image.png').read_bytes()
        (root/'b/image.png').unlink()
        (root/'c/image.png').write_bytes(b'\0edited')
        for side in 'bcb': run('sync',side)
        assert any(x.read_bytes()==b'\0edited' for x in (root/'b/.folio/space.folio/conflicts').glob('*/image.png'))
        (root/'b/b.txt').write_text('from b')
        (root/'c/c.txt').write_text('from c')
        result = direct('c','b')
        assert result['sent']==result['received']==1, result
        assert (root/'c/b.txt').read_text()=='from b' and (root/'b/c.txt').read_text()=='from c'
        result = direct('b','c')
        assert result['sent']==result['received']==0, result
        direct('b','d')
        assert (root/'d/c.txt').read_text()=='from c'


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--bin',type=Path,default=Path('build'))
    parser.add_argument('kind',nargs='?',choices=['file','sqlite'])
    args = parser.parse_args()
    for kind in [args.kind] if args.kind else ['file','sqlite']:
        check((args.bin/('folio-'+kind+('.exe' if os.name=='nt' else ''))).resolve(),kind)
        print(kind,'five-device membership and data tests passed')
