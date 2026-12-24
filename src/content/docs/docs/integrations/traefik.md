---
title: Use KrakenKey certificates with Traefik
description: Issue a KrakenKey certificate on the Traefik host, load it with the file provider, and renew it with a systemd timer or cron. Traefik picks up the new certificate without a restart.
sidebar:
  label: Traefik
---

Traefik can get its own certificates over ACME. For hosts that can't answer on port 80 or 443 from the internet, that means giving Traefik a DNS provider's API token that can edit your zone. With KrakenKey the Traefik host only makes HTTPS requests out to `api.krakenkey.io`: the DNS-01 challenge is answered through the `_acme-challenge` CNAME you set up once, and Traefik serves the result as a certificate file. See [How KrakenKey fits your stack](/docs/architecture/) for the full picture.

This guide issues one certificate for `example.com` and `www.example.com` on the Traefik host, so the private key never leaves it, loads it with Traefik's file provider, and adds a daily job that renews it. From March 15, 2027 public certificates last at most 100 days, so the job matters as much as the first certificate.

It's written for Traefik v3 with a file provider. For Traefik as an ingress controller, see [Kubernetes](/docs/integrations/kubernetes/).

## Prerequisites

- A verified domain in KrakenKey with both DNS records from [Getting started](/docs/getting-started/): the ownership TXT record and the `_acme-challenge` CNAME.
- The [KrakenKey CLI](/docs/cli/) v0.8.2 or later on the host (`krakenkey --version`).
- `openssl`.
- A KrakenKey API key from the dashboard, in a root-only file such as `/etc/krakenkey/env` (mode `0600`) containing `KK_API_KEY=...`. Issuing needs the `certs:issue` scope. After step 1 you can replace the key with one that has the **Certificate renewal** access preset and is limited to this certificate, which is all the daily job needs.

## 1. Issue the certificate on the host

`cert issue` generates the key and CSR locally and sends only the CSR. It writes the new key right away and replaces any file already at that path, so run it in a directory of its own, never on the files Traefik is using. As root:

```bash
install -d -m 0700 /etc/krakenkey/issue
cd /etc/krakenkey/issue
set -a; . /etc/krakenkey/env; set +a

krakenkey cert issue --domain example.com --san www.example.com --wait
```

Pass `--san` once per name. Issuance usually takes a few minutes. Save the certificate ID it prints, since renewals use it:

```bash
echo <id> > /etc/krakenkey/example.com.id
```

Check what you got:

```bash
openssl x509 -in example.com.fullchain.crt -noout -subject -issuer -dates -ext subjectAltName
```

Then put the full chain and the key where Traefik reads them. The group is the one Traefik runs as; use `root` if it runs as root, as the official container image does:

```bash
install -d -m 0750 -g traefik /etc/traefik/certs
install -m 0640 -g traefik example.com.key /etc/traefik/certs/example.com.key
install -m 0644 example.com.fullchain.crt /etc/traefik/certs/example.com.fullchain.pem
rm example.com.key
```

Always serve the **full chain** (leaf plus intermediates). A leaf on its own looks fine in most browsers but fails in `curl`, Go, Java and other clients that don't fetch missing intermediates.

## 2. Point Traefik at the files

Certificates belong to Traefik's dynamic configuration, so they can change while it runs. Turn on the file provider in the static configuration, `/etc/traefik/traefik.yml`, and restart Traefik once if it wasn't on before:

```yaml
# /etc/traefik/traefik.yml
entryPoints:
  websecure:
    address: ":443"
    http:
      tls: {}

providers:
  file:
    directory: /etc/traefik/dynamic
    watch: true
```

List the certificate in a file in that directory:

```yaml
# /etc/traefik/dynamic/tls.yml
tls:
  certificates:
    - certFile: /etc/traefik/certs/example.com.fullchain.pem
      keyFile: /etc/traefik/certs/example.com.key
  stores:
    default:
      defaultCertificate:
        certFile: /etc/traefik/certs/example.com.fullchain.pem
        keyFile: /etc/traefik/certs/example.com.key
```

Traefik picks a certificate from `tls.certificates` by the name the client asks for (SNI), whichever router handles the request. `tls.stores.default` is optional. It replaces the self-signed `TRAEFIK DEFAULT CERT` that Traefik sends to clients that ask for a name no certificate covers, or send no name at all, such as some health checks and older devices.

A router only needs TLS turned on. `http.tls` on the entry point above does that for every router; otherwise add `tls: {}` to the router, or the label `traefik.http.routers.<name>.tls=true`. You don't need a `certResolver` for these names.

```yaml
# /etc/traefik/dynamic/app.yml
http:
  routers:
    app:
      rule: Host(`example.com`) || Host(`www.example.com`)
      entryPoints: [websecure]
      service: app
  services:
    app:
      loadBalancer:
        servers:
          - url: http://127.0.0.1:3000
```

### What makes Traefik load a renewed certificate

Traefik reads the certificate files when it loads the dynamic configuration, and keeps the content in memory. It watches the configuration, not the files that `certFile` and `keyFile` point to. Replacing `/etc/traefik/certs/example.com.fullchain.pem` therefore changes nothing by itself: Traefik serves the old certificate until something else triggers a reload, which is how a renewed certificate still expires in production.

| What changes | Traefik loads the new certificate |
| --- | --- |
| Only the certificate file, outside the watched directory | No |
| Then `touch /etc/traefik/dynamic/tls.yml` | Yes, within seconds |
| Then a `SIGHUP` to the Traefik process | Yes, also with `watch: false` |
| The certificate file, inside `providers.file.directory` | Yes, but see below |
| The certificate file, in a subdirectory of it | No |
| The certificate file, next to the file named in `providers.file.filename` | No |

Keeping certificates in the watched directory looks like the easy way out, but then Traefik also reloads while a file is half written. A reload with a broken file is worse than no reload: when Traefik can't load a certificate and its key as a pair, it drops the good certificate it had in memory. Clients then get the self-signed certificate or, when `defaultCertificate` points to the same files, a refused handshake (`unrecognized name`).

So keep the files in a directory of their own, move the finished certificate into place, then touch the configuration. That's what the script below does.

A reload doesn't restart anything. Open connections carry on with the certificate they started with, and new ones get the new certificate.

### Running Traefik in Docker

Mount the directories, not single files:

```yaml
services:
  traefik:
    image: traefik:v3.8
    ports:
      - "443:443"
    volumes:
      - /etc/traefik:/etc/traefik:ro
```

A single-file bind mount follows the file's inode. Renewal replaces the certificate with `mv`, so the container would keep the old file. With the directory mounted, `touch` on the host reaches Traefik in the container too. Where file events don't cross the mount, as with some network filesystems and Docker Desktop, use `docker kill --signal=HUP <container>` instead.

## 3. Renew with a timer

`krakenkey cert renew` reuses the certificate's original CSR, so the key on disk stays valid and only the certificate changes. With `--if-due` it renews only inside your plan's renewal window (30 days before expiry on Pro and Business, 10 days on the free Starter plan) and otherwise exits cleanly, so it's safe to run every day.

It isn't enough on its own, though. When the certificate isn't due, the command writes no files. If KrakenKey's own auto-renew got there first, which is the default, or an earlier run was cut off, the new certificate exists but the server never gets it. So the script always downloads the certificate KrakenKey currently holds and compares it with the one in place. Save it as `/usr/local/bin/krakenkey-renew` and make it executable:

```bash
#!/usr/bin/env bash
# Renew the KrakenKey certificate when it's due, then have Traefik load it.
set -euo pipefail

NAME=example.com
ID=$(<"/etc/krakenkey/$NAME.id")
CRT="/etc/traefik/certs/$NAME.fullchain.pem"
KEY="/etc/traefik/certs/$NAME.key"
DYNAMIC=/etc/traefik/dynamic/tls.yml   # the file that lists the certificate
SERVER=127.0.0.1:443                   # where Traefik listens

export KK_OUTPUT=json
log() { echo "[krakenkey-renew] $*"; }
fingerprint() { openssl x509 -noout -fingerprint -sha256; }

# Work on the same filesystem so the final mv is atomic.
WORK=$(mktemp -d "$(dirname "$CRT")/.work.XXXXXX")
trap 'rm -rf "$WORK"' EXIT
cd "$WORK"

# Renews only inside the plan's renewal window; otherwise a no-op.
krakenkey cert renew "$ID" --if-due --wait --poll-timeout 20m >/dev/null
# Always fetch what KrakenKey holds: it may have renewed on its own.
krakenkey cert download "$ID" --format fullchain --out new.pem >/dev/null

if ! cmp -s new.pem "$CRT"; then
  [[ "$(openssl x509 -noout -pubkey -in new.pem)" == "$(openssl pkey -pubout -in "$KEY")" ]] \
    || { log "the new certificate doesn't match $KEY; nothing installed"; exit 1; }
  cp -p "$CRT" "$CRT.prev"
  chmod 0644 new.pem
  mv new.pem "$CRT"
  log "installed a new certificate"
fi

# Traefik reads the certificate again when its configuration file is touched.
touch "$DYNAMIC"

for _ in {1..15}; do
  served=$(openssl s_client -connect "$SERVER" -servername "$NAME" </dev/null 2>/dev/null | fingerprint 2>/dev/null) || true
  [[ "$served" == "$(fingerprint < "$CRT")" ]] && { log "Traefik serves the certificate expiring $(openssl x509 -noout -enddate -in "$CRT" | cut -d= -f2)"; exit 0; }
  sleep 1
done
log "Traefik doesn't serve $CRT; check its log"
exit 1
```

The script touches the configuration on every run, not only after a renewal. Traefik ignores a reload that changes nothing, and it means a run that was interrupted between the `mv` and the `touch` is put right by the next one.

Run it daily with a oneshot service and a timer:

```ini
# /etc/systemd/system/krakenkey-renew.service
[Unit]
Description=Renew the KrakenKey certificate for Traefik
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
EnvironmentFile=/etc/krakenkey/env
ExecStart=/usr/local/bin/krakenkey-renew
TimeoutStartSec=30min
```

```ini
# /etc/systemd/system/krakenkey-renew.timer
[Unit]
Description=Check the KrakenKey certificate for Traefik daily

[Timer]
OnCalendar=daily
RandomizedDelaySec=1h
Persistent=true

[Install]
WantedBy=timers.target
```

```bash
systemctl daemon-reload
systemctl enable --now krakenkey-renew.timer
systemctl start krakenkey-renew.service && journalctl -u krakenkey-renew -n 5
```

If a renewal fails, the script stops before it touches any file and Traefik keeps serving the current certificate. The service shows up as failed (`systemctl --failed`), the log has the reason, and the next day's run tries again. On the free Starter plan the window is 10 days, so look at a failed run soon.

### With cron instead

On a host without systemd, the same script runs from `/etc/cron.d/krakenkey-renew`:

```text
PATH=/usr/local/bin:/usr/bin:/bin
17 4 * * * root set -a; . /etc/krakenkey/env; set +a; krakenkey-renew 2>&1 | logger -t krakenkey-renew
```

Pick your own minute. Cron doesn't catch up on runs missed while the host was off, and nothing marks a failed run, so check the log or rely on monitoring (below).

### Renew with a new key

The daily job keeps the same private key. To replace the key as well, run this by hand, for example once a year:

```bash
cd /etc/krakenkey/issue
set -a; . /etc/krakenkey/env; set +a

krakenkey cert renew "$(cat /etc/krakenkey/example.com.id)" --new-key --wait &&
  install -m 0640 -g traefik example.com.key /etc/traefik/certs/example.com.key &&
  install -m 0644 example.com.fullchain.crt /etc/traefik/certs/example.com.fullchain.pem &&
  rm example.com.key &&
  touch /etc/traefik/dynamic/tls.yml
```

While the renewal runs, the new key is in `example.com.key.pending`, and it's only put in place once the certificate for it is there. If the command is cut off, run it again in the same directory and it carries on with that key.

If the old key may have leaked, a renewal isn't enough, because the old certificate stays valid. Issue a new certificate with step 1, save its new ID and run the script so Traefik loads it. Then revoke the old one with `krakenkey cert revoke <old id> --reason 1` (key compromise).

## 4. Verify what's served

```bash
for h in example.com www.example.com; do
  echo | openssl s_client -connect "$h:443" -servername "$h" -verify_return_error 2>/dev/null \
    | openssl x509 -noout -subject -enddate
done
```

Each name should show the KrakenKey certificate's subject and expiry. To be told when one doesn't, add the hostnames as [monitored endpoints](/docs/cli/commands/#krakenkey-endpoint). For hosts only reachable on your network, assign a connected probe running inside it.

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| Old certificate still served after renewal | Traefik wasn't told to reload. Run `touch /etc/traefik/dynamic/tls.yml`, or send Traefik a `SIGHUP`. In Docker, check that the directory is mounted and not the single file. |
| `TRAEFIK DEFAULT CERT` is served, or the handshake fails with `unrecognized name` | No loaded certificate covers the name, or Traefik couldn't load the files. Its log says which: `permission denied` means the key isn't readable by the user Traefik runs as, `private key does not match public key` means the files don't belong together. |
| The script says the new certificate doesn't match the key | The certificate was renewed with a new key somewhere else, or a [new-key renewal](#renew-with-a-new-key) was cut off before its files were installed. Run that section's commands again. |
| Issuance fails on the challenge | Run `krakenkey domain check example.com www.example.com`, or `dig CNAME _acme-challenge.example.com +short`, which should return `example-com.acme.krakenkey.io.` `krakenkey cert show <id>` gives the failure reason. |
| The script fails with a renewal error | `krakenkey cert show <id>` gives the reason. After fixing it, run `krakenkey cert retry <id>`; the next run installs the result. |
