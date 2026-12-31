"""Check native hosts against an isolated Docker relay, including a restart."""
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
from test_native import exercise


def docker(*args, stdin=None):
    return subprocess.check_output(['docker',*args],input=stdin,text=True).strip()


def endpoint(port):
    return 'http://' + docker('port',name,str(port)+'/tcp').splitlines()[0]


def local_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0))
        return sock.getsockname()[1]


def wait_ready():
    return json.loads(subprocess.check_output(['curl','-fsS','--retry','5','--retry-all-errors',endpoint(8080)+'/readyz']))['instanceFingerprint']


name='folio-blood-'+secrets.token_hex(8)
image=os.environ.get('FOLIO_IMAGE','folio-server:ci')
with tempfile.TemporaryDirectory() as td:
    admin=Path(td)/'admin'
    admin.write_text(secrets.token_hex(32))
    try:
        docker('volume','create',name)
        docker('volume','create',name+'-keys')
        docker('run','--rm','-i','--user','0:0','-v',name+'-keys:/keys',image,'sh','-ec',
               'umask 077; cat >/keys/admin; chown 1000:1000 /keys/admin',stdin=admin.read_text())
        docker('run','-d','--name',name,'-v',name+':/data','-v',name+'-keys:/keys:ro',
               '-e','FOLIO_ADMIN_TOKEN_FILE=/keys/admin','-e','FOLIO_ADMIN_HOST=0.0.0.0','-e','FOLIO_ADMIN_PORT=8081',
               '-p',f'127.0.0.1:{local_port()}:8080','-p','127.0.0.1::8081',image)
        fingerprint=wait_ready()
        def restart():
            docker('restart',name)
            assert wait_ready()==fingerprint
            return endpoint(8080)
        for kind in ['file','sqlite']:
            exercise(kind,Path('build/folio-'+kind).resolve(),endpoint(8080),[admin,endpoint(8081)],restart)
        def files(*args):
            return subprocess.check_output([Path('build/folio-file').resolve(),*args],cwd=td,timeout=40).decode().strip()
        a,b=Path(td)/'one',Path(td)/'two'
        a.mkdir()
        b.mkdir()
        files('init',a,'--hosted',endpoint(8080))
        files('provision',a,admin,endpoint(8081))
        files('invite',a,files('request',b),'key.folio-invite')
        files('join',b,'key.folio-invite','--hosted',endpoint(8080))
        photo=secrets.token_bytes(1100000)
        (b/'photo.png').write_bytes(photo)
        snapshot=json.loads(files('sync',b,'--snapshot'))['snapshot']
        files('sync',a,'--bootstrap',snapshot)
        assert (a/'photo.png').read_bytes()==photo
        print('file: signed member snapshot and binary restore passed')
    finally:
        subprocess.run(['docker','rm','-f',name],check=False)
        subprocess.run(['docker','volume','rm',name,name+'-keys'],check=False)
