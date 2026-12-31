"""Verify the release container or an upgrade from an existing server image."""
import hashlib
import json
import os
import secrets
import subprocess
import time
from urllib.request import Request, urlopen
from urllib.error import HTTPError


def docker(*args, stdin=None):
    return subprocess.check_output(['docker', *args], text=True, input=stdin).strip()


def call(path, token=None, data=None, method='GET', kind=None, status=200):
    headers = {}
    if token:
        headers['Authorization'] = 'Bearer ' + token
    if kind:
        headers['x-folio-kind'] = kind
    if isinstance(data, dict):
        headers['content-type'] = 'application/json'
        data = json.dumps(data).encode()
    try:
        res = urlopen(Request(base+path, data, headers, method=method), timeout=6)
    except HTTPError as e:
        res = e
    with res:
        body = res.read()
        assert res.status == status, (path, res.status, body[:160])
        if res.headers.get_content_type() == 'application/octet-stream':
            return body
        return json.loads(body)


def start(image, with_admin, existing=False):
    global base
    opts = ['--init', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
            '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m', '-p', '127.0.0.1::8080', '-v', volume+':/data']
    if with_admin:
        opts += ['-e', 'FOLIO_ADMIN_TOKEN_FILE=/keys/token', '-v', keys+':/keys:ro']
    if existing:
        opts += ['-e', 'FOLIO_REQUIRE_EXISTING_IDENTITY=1']
    docker('run', '--name', name, '-d', *opts, image)
    base = 'http://' + docker('port',name,'8080/tcp').splitlines()[0]
    deadline=time.monotonic()+40
    while True:
        health=docker('inspect','-f','{{.State.Health.Status}}',name)
        if health=='healthy':
            break
        if time.monotonic()>deadline or docker('inspect','-f','{{.State.Running}}',name)!='true':
            raise RuntimeError('Container readiness failed: '+health)
        time.sleep(.5)
    assert docker('exec',name,'id','-u')=='1000'
    if image==candidate:
        docker('exec',name,'sh','-ec','test -x /usr/local/bin/folio-server && test -x /usr/local/bin/folio-admin && ! command -v bun && ! command -v node')
        assert 'folio-server' in docker('inspect','-f','{{json .Config.Cmd}}',name)
        if with_admin:
            overview=json.loads(docker('exec',name,'folio-admin','overview','--url','http://127.0.0.1:8080','--admin-token-file','/keys/token'))
            assert overview['instanceFingerprint']==call('/readyz')['instanceFingerprint']
    return call('/readyz')['instanceFingerprint']


def stop():
    logs = subprocess.check_output(['docker','logs',name],stderr=subprocess.STDOUT,text=True)
    assert all(secret not in logs for secret in [admin,*tokens])
    docker('rm','-f',name)


name='folio-smoke-'+secrets.token_hex(6)
volume,keys=name+'-data', name+'-keys'
candidate=os.getenv('FOLIO_IMAGE','folio-server:ci')
source=os.getenv('FOLIO_UPGRADE_FROM',candidate)
admin=secrets.token_hex(32)
tokens=[secrets.token_hex(32) for _ in range(2)]
block=secrets.token_bytes(40000)
digest=hashlib.sha256(block).hexdigest()
path='/v1/spaces/alpha/blocks/'+digest
try:
    docker('volume','create',volume)
    docker('volume','create',keys)
    docker('run','--rm','-i','--user','0:0','-v',keys+':/keys',candidate,'sh','-ec',
           'umask 077; cat >/keys/token; chown 1000:1000 /keys/token',stdin=admin)
    fingerprint=start(source,True)
    for space,token in zip(['alpha','beta'],tokens):
        config=dict(space=space,mode='hosted',maxBytes=1048576,tokenHash=hashlib.sha256(token.encode()).hexdigest())
        call('/v1/spaces',admin,config,'POST',status=201)
    call(path,tokens[0],block,'PUT','journal',201)
    call(path,tokens[1],status=401)
    call(path,tokens[0],b'corrupt','PUT','journal',400)
    stop()
    assert start(candidate,False,True)==fingerprint
    assert call(path,tokens[0])==block
    call(path,tokens[1],status=401)
    call('/v1/spaces',admin,status=404)
    call(path,tokens[0],block,'PUT','journal',200)
    assert call('/v1/spaces/alpha/status',tokens[0])['usedBytes']==len(block)
    assert call('/v1/spaces/beta/blocks',tokens[1])['blocks']==[]
    stop()
    print(f'PASS {source} -> {candidate}: no JS runtime, identity, ciphertext, quota, auth and admin isolation')
finally:
    for args in [['rm','-f',name],['volume','rm',volume,keys]]:
        subprocess.run(['docker',*args],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
