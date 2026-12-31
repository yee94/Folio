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
            return json.loads(p.stdout)

        def put(side, title, body):
            if kind == 'markdown':
                (root / side / '目录').mkdir(exist_ok=True)
                (root / side / '目录/笔记.md').write_text(title + '\nfixed\n' + body + '\n', encoding='utf8')
            else:
                with sqlite3.connect(root / side) as db:
                    db.execute('INSERT OR REPLACE INTO calls VALUES (?,?,?,?,?)', ('session', 3, title, body, side))
                db.close()

        def check(side, title, body):
            if kind == 'markdown':
                assert (root / side / '目录/笔记.md').read_text(encoding='utf8') == title + '\nfixed\n' + body + '\n'
            else:
                db = sqlite3.connect(root / side)
                assert db.execute('SELECT title,body FROM calls').fetchall() == [(title,body)]
                assert db.execute('SELECT private FROM calls').fetchone()[0] in (side, None)
                db.close()

        assert run('capabilities')['adapter'] == kind
        scope = 'native_' + secrets.token_hex(8)
        extra = []
        if kind == 'sqlite':
            extra = ['tables.json']
            (root / 'tables.json').write_text(json.dumps([dict(name='calls', keys=['session','id'], columns=['session','id','title','body'])]))
        for side in ('a','b','c'):
            if kind == 'markdown':
                (root / side).mkdir()
            else:
                db = sqlite3.connect(root / side)
                db.execute('CREATE TABLE calls(session TEXT, id INTEGER, title TEXT, body TEXT, private TEXT, PRIMARY KEY(session,id))')
                db.close()
            join = [] if side == 'a' else ['--join','invite.secret']
            url = ['--hosted',server] if server else []
            pub = run('init',side+'.json',scope,side,*extra,*join,*url)
            (root / (side+'.pub')).write_text(json.dumps(pub))
            if side == 'a':
                run('invite','a.json','invite.secret')
                invite = json.loads((root / 'invite.secret').read_text())
                assert list(invite['identity']) == ['publicKey'] and 'path' not in invite
                if os.name != 'nt':
                    for name in ('a.json','invite.secret'):
                        assert (root / name).stat().st_mode & 0o077 == 0
        for side in 'abc':
            for peer in 'abc':
                if side != peer:
                    run('trust',side+'.json',peer+'.pub')
        if server:
            run('provision','a.json',admin[0],admin[1])
        target = '--server' if server else 'exchange'

        def observed(side,*args,items=False,fail=False):
            flag = '--progress-items' if items else '--progress'
            proc = subprocess.run([exe,'sync',side+'.json',target,*args,flag], cwd=td,env=env,capture_output=True,timeout=45)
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
            new_url=restart()
            for side in 'abc':
                file = root / (side+'.json')
                config=json.loads(file.read_text())
                config['url']=new_url
                file.write_text(json.dumps(config))
        assert sync('b','--bootstrap',snap)['received']==0
        check('b','原文','before')
        assert sync('b')['received']==0
        if not server:
            block=next((root/target/scope).glob('*.journal'))
            data=block.read_bytes()
            assert hashlib.sha256(data).hexdigest()==block.stem and b'before' not in data
            block.write_bytes(data[:-1]+bytes([data[-1]^1]))
            assert run('sync','c.json',target,fail=True)=='corrupt_block'
            block.write_bytes(data)
        put('a','edited','before'); put('b','原文','after')
        sync('a'); sync('b'); sync('a')
        for side in 'ab':
            check(side,'edited','after')
        put('a','one','after'); put('b','two','after')
        sync('a'); sync('b'); sync('a')
        conflicts=run('conflicts','a.json')
        assert len(conflicts)==1 and conflicts==run('conflicts','b.json')
        assert 'ops' not in conflicts[0]
        assert len(run('conflicts','a.json','--values')[0]['ops'])==2
        choice=conflicts[0]
        (root/'decision').write_text(json.dumps(dict(choice,value=None,branches=[])))
        assert run('resolve','a.json','decision',fail=True)=='stale_conflict'
        (root/'decision').write_text(json.dumps(dict(choice,value=None)))
        run('resolve','a.json','decision');sync('a');sync('b');sync('c')
        for side in 'abc':
            assert run('status',side+'.json')['conflicts']==0
            if kind=='markdown':
                assert not (root / side / '目录/笔记.md').exists()
            else:
                db=sqlite3.connect(root / side)
                assert db.execute('SELECT count(*) FROM calls').fetchone()[0]==0
                db.close()
        if not server and kind=='markdown':
            (root/'fresh').mkdir()
            run('init','fresh.json',scope,'fresh','--join','invite.secret')
            body=base64.b64encode(secrets.token_bytes(2300000))
            (root/'a/large.md').write_bytes(body)
            manifest=sync('a','--snapshot')['snapshot']
            parts=list((root/target/scope).glob('*.blob'))
            assert len(parts)>=3
            last=min(parts,key=lambda p:p.stat().st_size)
            last.rename(root/'missing')
            observed('fresh','--bootstrap',manifest,fail=True)
            assert not (root/'fresh/large.md').exists()
            assert len(list((root/'fresh.json.folio').glob('*.part')))==len(parts)-1
            (root/'missing').rename(last)
            for part in parts:
                if part!=last:
                    part.unlink()
            assert sync('fresh','--bootstrap',manifest)['received']==0
            assert (root/'fresh/large.md').read_bytes()==body
        print(f'{kind}: {target}, three processes, bootstrap, replay, merge, conflict, resolution and deletion passed')


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('kind',choices=['markdown','sqlite','both'],nargs='?',default='both')
    parser.add_argument('--bin',type=Path,default=Path('build'))
    parser.add_argument('--server')
    parser.add_argument('--admin',nargs=2,metavar=('TOKEN_FILE','URL'))
    options=parser.parse_args()
    if options.server and not options.admin:
        parser.error('--admin is required with --server for temporary test spaces')
    for kind in (['markdown','sqlite'] if options.kind=='both' else [options.kind]):
        exe=(options.bin/('folio-'+kind+('.exe' if os.name=='nt' else ''))).resolve(strict=True)
        exercise(kind,exe,options.server,options.admin)
