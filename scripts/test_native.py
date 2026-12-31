"""Exercise packaged executables in separate processes without JS or Blood on PATH."""

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import sqlite3
import subprocess
import tempfile


def exercise(kind, exe, server, admin, restart=None):
    with tempfile.TemporaryDirectory(prefix='folio-native-') as td:
        root = Path(td)
        env = os.environ.copy()
        env['PATH'] = ''
        if server:
            env['PATH'] = str(Path(os.environ['SYSTEMROOT']) / 'System32') if os.name == 'nt' else '/usr/bin:/bin'
        assert not shutil.which('bun', path=env['PATH'])

        def run(*args, fail=False):
            p = subprocess.run([exe, *args], cwd=td, env=env, capture_output=True, timeout=45)
            if fail:
                assert p.returncode == 1, (args[0], p.returncode, p.stderr[:180])
                return json.loads(p.stderr)['error']
            assert p.returncode == 0, (args[0], p.returncode, p.stderr[:240])
            if args[0]=='request': return p.stdout.decode().strip()
            return json.loads(p.stdout)

        def put(side, title, body):
            if kind == 'file':
                (root / side / '目录').mkdir(exist_ok=True)
                (root / side / '目录/笔记.md').write_text(title + '\nfixed\n' + body + '\n', encoding='utf8')
            else:
                with sqlite3.connect(root / side) as db:
                    db.execute('INSERT OR REPLACE INTO calls VALUES (?,?,?,?,?)', ('session', 3, title, body, side))
                db.close()

        def check(side, title, body):
            if kind == 'file':
                assert (root / side / '目录/笔记.md').read_text(encoding='utf8') == title + '\nfixed\n' + body + '\n'
            else:
                db = sqlite3.connect(root / side)
                assert db.execute('SELECT title,body FROM calls').fetchall() == [(title,body)]
                assert db.execute('SELECT private FROM calls').fetchone()[0] in (side, None)
                db.close()

        assert run('capabilities')['adapter'] == kind
        extra = ['--tables','calls','--columns','session,id,title,body'] if kind=='sqlite' else []
        url = ['--hosted',server] if server else []
        def join(side):
            invitation=side+'.folio-invite'
            run('invite','a',run('request',side),invitation)
            run('join',side,invitation,*url)
            return json.loads((root/invitation).read_bytes())
        for side in ('a','b','c'):
            if kind == 'file':
                (root / side).mkdir()
            else:
                db = sqlite3.connect(root / side)
                db.execute('CREATE TABLE calls(session TEXT, id INTEGER, title TEXT, body TEXT, private TEXT, PRIMARY KEY(session,id))')
                db.close()
            if side=='a':
                scope=run('init',side,*extra,*url)['scope']
            else:
                invite=join(side)
                assert list(invite['identity'])==['publicKey'] and 'path' not in invite
                if os.name!='nt':
                    meta=root/'a/.folio/space' if kind=='file' else root/'a.folio/space'
                    for path in (meta,root/(side+'.folio-invite')):
                        assert path.stat().st_mode & 0o077 == 0
        if server:
            run('provision','a',admin[0],admin[1])
        target = '--server' if server else 'exchange'

        def observed(side,*args,items=False,fail=False):
            flag = '--progress-items' if items else '--progress'
            proc = subprocess.run([exe,'sync',side,target,*args,flag], cwd=td,env=env,capture_output=True,timeout=45)
            assert proc.returncode == int(fail), proc.stderr[-300:]
            events = [json.loads(line) for line in proc.stderr.splitlines()]
            assert len({e['runId'] for e in events}) == 1
            assert [e['seq'] for e in events] == list(range(1,len(events)+1))
            for field in ['percent','bytesIn','bytesOut','elapsedMs']:
                values=[e[field] for e in events]
                assert values == sorted(values), (field,values)
            assert all(e['version']==1 and e['adapter']==kind and e['transport']==('http' if server else 'directory') for e in events)
            assert all(e['state']=='running' and e['percent']<100 for e in events[:-1])
            assert events[0]['etaMs'] is None
            assert all('item' not in e or items for e in events)
            assert not any(s in proc.stderr for s in [invite['token'].encode(),invite['key'].encode(),b'before'])
            last=events[-1]
            if fail:
                assert last['state']=='failed' and last['percent']<100 and last['etaMs'] is None
                return None,events
            assert last['state']=='completed' and last['percent']==100 and last['etaMs']==0
            return json.loads(proc.stdout),events

        def sync(side,*args):
            out,events=observed(side,*args)
            if side=='fresh': assert any(e.get('action')=='reuse' for e in events)
            assert out['missing'] == 0
            return out

        put('a','原文','before')
        first,events=observed('a','--snapshot',items=True)
        assert any(e.get('item') and e.get('action')=='put' for e in events)
        assert events[-1]['bytesOut']>0 and events[-1]['strategy']=='snapshot'
        snap=first['snapshot']
        if restart:
            assert restart()==server
        assert sync('b','--bootstrap',snap)['received']==0
        check('b','原文','before')
        assert sync('b')['received']==0
        if not server:
            block=next((root/target/scope).glob('*.journal'))
            data=block.read_bytes()
            assert hashlib.sha256(data).hexdigest()==block.stem and b'before' not in data
            block.write_bytes(data[:-1]+bytes([data[-1]^1]))
            assert run('sync','c',target,fail=True)=='corrupt_block'
            assert run('status','c')['vector']=={}
            block.write_bytes(data)
            if kind=='sqlite':
                # Interrupt application after receiving the journal. A fresh process must retry it.
                db=sqlite3.connect(root/'c')
                db.execute("CREATE TRIGGER pause BEFORE INSERT ON calls BEGIN SELECT RAISE(ABORT,'paused'); END")
                db.close()
                observed('c',fail=True)
                db=sqlite3.connect(root/'c')
                assert db.execute('SELECT count(*) FROM calls').fetchone()==(0,)
                db.execute('DROP TRIGGER pause')
                db.close()
                assert not sync('c')['pendingApply']
            else:
                assert sync('c')['received']==1
            check('c','原文','before')
            assert sync('c')['received']==0
            assert list(block.parent.glob('*.journal'))==[block]
        put('a','edited','before'); put('b','原文','after')
        sync('a'); sync('b'); sync('a')
        for side in 'ab':
            check(side,'edited','after')
        put('a','one','after'); put('b','two','after')
        sync('a'); sync('b'); sync('a')
        conflicts=run('conflicts','a')
        assert len(conflicts)==1 and conflicts==run('conflicts','b')
        assert 'ops' not in conflicts[0]
        assert len(run('conflicts','a','--values')[0]['ops'])==2
        choice=conflicts[0]
        assert run('resolve','a','--keep',choice['key'],'unknown',fail=True)=='unknown_branch'
        run('resolve','a','--keep',choice['key'],choice['branches'][0])
        sync('a');sync('b');sync('c')
        if kind=='file': (root/'a/目录/笔记.md').unlink()
        else:
            db=sqlite3.connect(root/'a')
            db.execute('DELETE FROM calls');db.commit();db.close()
        sync('a');sync('b');sync('c')
        for side in 'abc':
            assert run('status',side)['conflicts']==0
            if kind=='file':
                assert not (root / side / '目录/笔记.md').exists()
            else:
                db=sqlite3.connect(root / side)
                assert db.execute('SELECT count(*) FROM calls').fetchone()[0]==0
                db.close()
        if not server and kind=='file':
            (root/'fresh').mkdir()
            join('fresh')
            body=base64.b64encode(secrets.token_bytes(2300000))
            (root/'a/large.md').write_bytes(body)
            manifest=sync('a','--snapshot')['snapshot']
            parts=list((root/target/scope).glob('*.blob'))
            assert len(parts)>=3
            last=min(parts,key=lambda p:p.stat().st_size)
            last.rename(root/'missing')
            observed('fresh','--bootstrap',manifest,fail=True)
            assert not (root/'fresh/large.md').exists()
            assert len(list((root/'fresh/.folio/space.folio').glob('*.part')))==len(parts)-1
            (root/'missing').rename(last)
            for part in parts:
                if part!=last:
                    part.unlink()
            assert sync('fresh','--bootstrap',manifest)['received']==0
            assert (root/'fresh/large.md').read_bytes()==body
        print(f'{kind}: {target}, three processes, bootstrap, replay, merge, conflict, resolution and deletion passed')


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('kind',choices=['file','sqlite','both'],nargs='?',default='both')
    parser.add_argument('--bin',type=Path,default=Path('build'))
    parser.add_argument('--server')
    parser.add_argument('--admin',nargs=2,metavar=('TOKEN_FILE','URL'))
    options=parser.parse_args()
    if options.server and not options.admin:
        parser.error('--admin is required with --server for temporary test spaces')
    for kind in (['file','sqlite'] if options.kind=='both' else [options.kind]):
        exe=(options.bin/('folio-'+kind+('.exe' if os.name=='nt' else ''))).resolve(strict=True)
        exercise(kind,exe,options.server,options.admin)
