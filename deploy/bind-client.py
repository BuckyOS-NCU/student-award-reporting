from pathlib import Path
import subprocess,os,sys,stat
# The client's two approved environment records stay on the server. Never print values.
source=Path('/etc/ncu-smart-academics-020.env')
target=Path('/run/ncu-student-achievements-sso.env')
with source.open('rb') as stream:
    info=os.fstat(stream.fileno())
    if not stat.S_ISREG(info.st_mode) or info.st_uid!=0 or info.st_mode & 0o077 or source.is_symlink():
        sys.exit('Expected protected client configuration')
    chosen=subprocess.run(['/usr/bin/grep','-E','^IAADP_APP_(KEY|SECRET)=.+$'],stdin=stream,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,env={'LC_ALL':'C'},timeout=3)
lines=chosen.stdout.splitlines()
if chosen.returncode or len(lines)!=2 or {s.partition(b'=')[0] for s in lines}!={b'IAADP_APP_KEY',b'IAADP_APP_SECRET'} or any(s.endswith(b'\\') or b'\0' in s for s in lines):
    sys.exit('Expected two one-line IAADP settings')
os.umask(0o077)
with target.open('xb') as stream:
    for line in lines:
        stream.write(b'ACHIEVEMENTS_'+line+b'\n')
        # The approved IAADP client is also used for the counselor-directory
        # OpenAPI. Keep the secret in the short-lived root-only environment
        # file and never place it in source, logs, or release archives.
        if line.startswith(b'IAADP_APP_KEY='):
            stream.write(b'IAADP_OPEN_APP_KEY='+line.partition(b'=')[2]+b'\n')
        elif line.startswith(b'IAADP_APP_SECRET='):
            stream.write(b'IAADP_OPEN_APP_SECRET='+line.partition(b'=')[2]+b'\n')
