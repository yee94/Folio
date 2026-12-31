"""Time actual signed transfers using their wire sizes, not input file sizes."""
import argparse
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
import time
from contextlib import contextmanager


def binary(name):
    return Path('build', 'folio-' + name + ('.exe' if os.name == 'nt' else '')).resolve()


@contextmanager
def service(root, command, **settings):
    env = {key: value for key, value in os.environ.items() if not key.startswith('FOLIO_')}
    with subprocess.Popen(command, cwd=root, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          env={**env, **settings}) as proc:
        try:
            line = proc.stdout.readline()
            assert line, proc.stderr.read()
            yield json.loads(line)
        finally:
            proc.kill()


def check(http, long_transfer=False):
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        exe = binary('file')
        for side in ['a','b']:
            (root/side).mkdir()

        def run(*args, invalid=False):
            res = subprocess.run([exe,*args],cwd=root,capture_output=True,timeout=90)
            if invalid:
                assert res.returncode == 1 and json.loads(res.stderr)['error']=='invalid_limit_kib',res.stderr
                return
            assert res.returncode == 0,(args[0],res.stderr[-400:])
            if args[0]=='request':
                return res.stdout.decode().strip()
            if args[-1]=='--progress':
                events = [json.loads(line) for line in res.stderr.splitlines()]
                assert events[-1]['state']=='completed'
                return events[-1]
            return json.loads(res.stdout)

        def measured(side,rate,*args):
            start=time.monotonic()
            event=run('sync',side,*args,'--progress')
            elapsed=time.monotonic()-start
            assert event['limitKiB']==rate, event
            size=(event['bytesIn']+event['bytesOut'])/1024
            assert size>0
            print(f"{event['transport']} {side}: {size:.1f} KiB in {elapsed:.2f}s = {size/elapsed:.1f} KiB/s (limit {rate})")
            if rate:
                assert elapsed >= size/rate*0.97
            return event

        if http:
            (root/'admin').write_text(secrets.token_hex(32))
            server=service(root,[binary('server')],FOLIO_PORT='0',FOLIO_ADMIN_TOKEN_FILE=str(root/'admin'))
        else:
            run('init','a')
            server=service(root,[exe,'listen','a','127.0.0.1:0'])
        with server as info:
            target=['--hosted',info['url']] if http else ['--peer',f"127.0.0.1:{info['port']}"]
            if http:
                run('init','a',*target)
                run('provision','a','admin',info['url'])
            assert run('bandwidth','a')['limitKiB']==0
            run('bandwidth','a','128')
            for value in ['-1','1','63','16385','1.0','oops']:
                run('bandwidth','a',value,invalid=True)
            assert run('status','a')['limitKiB']==128
            run('invite','a',run('request','b'),'b.folio-invite')
            assert 'limitKiB' not in json.loads((root/'b.folio-invite').read_bytes())
            run('join','b','b.folio-invite',*target)
            assert run('status','b')['limitKiB']==0
            # Several short blocks must not receive a fresh allowance each time.
            for i in range(6):
                (root/'b'/f'{i}.bin').write_bytes(secrets.token_bytes(16000))
                run('capture','b')
            if http:
                run('bandwidth','b','128')
                measured('b',128)
                measured('a',128)
            else:
                assert measured('b',128)['bytesOut']>0
            assert (root/'a/5.bin').read_bytes()==(root/'b/5.bin').read_bytes()
            run('bandwidth','b','64')
            (root/'a/large.bin').write_bytes(secrets.token_bytes(4100000 if long_transfer else 170000))
            if http:
                if long_transfer: run('bandwidth','a','64')
                measured('a',64 if long_transfer else 128)
            if http:
                assert measured('b',64)['bytesIn']>0
            else:
                with subprocess.Popen([exe,'sync','b','--progress'],cwd=root,
                                      stdout=subprocess.PIPE,stderr=subprocess.PIPE) as sync:
                    changed=False
                    for line in sync.stderr:
                        event=json.loads(line)
                        if event.get('action')=='download' and not changed:
                            for side in 'ab': assert run('bandwidth',side,'0')['limitKiB']==0
                            changed=True
                    assert sync.wait(timeout=10)==0 and changed
                    assert event['state']=='completed' and event['limitKiB']==64
                    assert event['elapsedMs']>=event['bytesIn']*970/65536
            assert (root/'a/large.bin').read_bytes()==(root/'b/large.bin').read_bytes()
            if http:
                for side in 'ab': run('bandwidth',side,'0')
            (root/'b/unlimited.bin').write_bytes(secrets.token_bytes(170000))
            measured('b',0)


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--long-http',action='store_true',help='Exercise transfers exceeding 60 seconds in both directions')
    args=parser.parse_args()
    check(False)
    check(True,args.long_http)
