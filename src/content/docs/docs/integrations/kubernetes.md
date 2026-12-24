---
title: Use KrakenKey certificates in Kubernetes
description: Keep a kubernetes.io/tls Secret up to date with the KrakenKey CLI and kubectl, from a CronJob in the cluster or from CI, with access to that one Secret only.
sidebar:
  label: Kubernetes
---

Ingress controllers and Gateway API implementations read certificates from Secrets of type `kubernetes.io/tls`. This guide creates one with a KrakenKey certificate for `example.com` and `www.example.com`, then keeps it renewed with a daily job. From March 15, 2027 public certificates last at most 100 days, so the job matters as much as the first certificate.

The cluster needs no DNS credentials and no inbound ports for this: the DNS-01 challenge is answered through the `_acme-challenge` CNAME you set up once, and the job only makes HTTPS requests out to `api.krakenkey.io`. See [How KrakenKey fits your stack](/docs/architecture/) for the full picture.

There are two ways to run the daily job, and you need only one:

- **[A CronJob in the cluster](#3-renew-with-a-cronjob)**, if pods can reach `api.krakenkey.io`. Nothing outside the cluster needs access to it.
- **[A script outside the cluster](#4-or-renew-from-outside-the-cluster)**, such as a scheduled CI job, if you'd rather keep the KrakenKey API key out of the cluster.

If cert-manager already gets your certificates, you don't need this. To follow native Kubernetes support in KrakenKey, see [KrakenKey/app#124](https://github.com/KrakenKey/app/issues/124).

## Where the private key lives

`krakenkey cert renew` reuses the certificate's original CSR, so a renewal changes the certificate and keeps the key. That makes the job simple: the key stays in the Secret, the job only changes `tls.crt`, and there is no key to store between runs. To change the key as well, see [Renew with a new key](#renew-with-a-new-key).

## Prerequisites

- A verified domain in KrakenKey with both DNS records from [Getting started](/docs/getting-started/): the ownership TXT record and the `_acme-challenge` CNAME.
- The [KrakenKey CLI](/docs/cli/) v0.9.1 or later on your workstation, signed in, and `kubectl` with access to the namespace. The guide uses the namespace `web`.
- A KrakenKey API key for the job. In the dashboard, choose the **Certificate renewal** access preset; once the certificate exists you can also limit the key to that certificate. Such a key can't issue other certificates or change your account.

## 1. Issue the certificate and create the Secret

Issue on your workstation, in a new directory. `cert issue` writes the private key right away and replaces any file already at that path:

```bash
mkdir -m 0700 example-com-tls && cd example-com-tls

krakenkey cert issue --domain example.com --san www.example.com --wait
```

Pass `--san` once per name, and write down the certificate ID it prints: the job needs it. Then create the Secret from the full chain and the key, and delete the local key:

```bash
kubectl -n web create secret tls example-com-tls \
  --cert=example.com.fullchain.crt --key=example.com.key &&
  rm example.com.key
```

Use the **full chain** (leaf plus intermediates) for `tls.crt`. A leaf on its own looks fine in most browsers but fails in `curl`, Go, Java and other clients that don't fetch missing intermediates.

The Secret now holds the only copy of the key. Everyone who can read Secrets or create pods in the namespace can get at it, so keep that group small. If you lose it, repeat this step: that issues a new certificate with a new key and a new ID.

## 2. Use the Secret

In an Ingress, name it under `tls`. The Secret has to be in the same namespace as the Ingress:

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: web
  namespace: web
spec:
  ingressClassName: traefik
  tls:
    - hosts: [example.com, www.example.com]
      secretName: example-com-tls
  rules:
    - host: example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: web
                port:
                  number: 80
```

With Traefik, `tls` in the Ingress loads the certificate, but the router needs TLS turned on as well. The Helm chart does that on its `websecure` entry point. Otherwise, add the annotation `traefik.ingress.kubernetes.io/router.tls: "true"` to the Ingress.

With the Gateway API, name it in the listener. A Gateway in another namespace than the Secret also needs a [ReferenceGrant](https://gateway-api.sigs.k8s.io/api-types/referencegrant/):

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: web
  namespace: web
spec:
  gatewayClassName: envoy
  listeners:
    - name: https
      port: 443
      protocol: HTTPS
      tls:
        mode: Terminate
        certificateRefs:
          - name: example-com-tls
```

### What happens when the Secret changes

Controllers watch the Secrets their Ingresses and Gateways refer to, so a renewed certificate is served within seconds, without a restart, and open connections carry on. We checked this with Traefik (Ingress and Gateway), ingress-nginx and Envoy Gateway. You don't have to touch the Ingress or the Gateway.

Pods that mount the Secret as a volume are different. The kubelet updates the mounted files, usually within a minute or two, but the program in the pod has to read them again: most servers need a reload. Files mounted with `subPath` and environment variables never change in a running pod, so those pods need a restart.

## 3. Renew with a CronJob

Put the API key in a Secret of its own. Write it to a file first, so it doesn't end up in your shell history:

```bash
# krakenkey.env contains one line: KK_API_KEY=kk_...
kubectl -n web create secret generic krakenkey-api --from-env-file=krakenkey.env &&
  rm krakenkey.env
```

The job updates the Secret with its own ServiceAccount. Its Role allows one verb on one Secret:

```yaml
# krakenkey-rbac.yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: krakenkey-renew
  namespace: web
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: krakenkey-renew
  namespace: web
rules:
  - apiGroups: [""]
    resources: [secrets]
    resourceNames: [example-com-tls]
    verbs: [patch]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: krakenkey-renew
  namespace: web
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: krakenkey-renew
subjects:
  - kind: ServiceAccount
    name: krakenkey-renew
    namespace: web
```

With this Role the job can't create Secrets, list them, or read or change any other one. It isn't write-only, though: the API server answers a patch with the whole object, so treat the ServiceAccount's token like the key itself.

The CronJob runs three steps in order. Replace `<id>` with the certificate ID, in both places:

```yaml
# krakenkey-renew.yaml
apiVersion: batch/v1
kind: CronJob
metadata:
  name: krakenkey-renew
  namespace: web
spec:
  schedule: "17 4 * * *"
  concurrencyPolicy: Forbid
  startingDeadlineSeconds: 3600
  jobTemplate:
    spec:
      backoffLimit: 0
      activeDeadlineSeconds: 3600
      template:
        spec:
          serviceAccountName: krakenkey-renew
          restartPolicy: Never
          securityContext:
            runAsNonRoot: true
            runAsUser: 65532
            seccompProfile:
              type: RuntimeDefault
          initContainers:
            # Renews only inside the plan's renewal window; otherwise a no-op.
            - name: renew
              image: ghcr.io/krakenkey/cli:v0.9.1
              args: [cert, renew, "<id>", --if-due, --wait, --poll-timeout, 20m]
              workingDir: /work
              env: &cli-env
                - name: KK_OUTPUT
                  value: json
              envFrom: &api-key
                - secretRef:
                    name: krakenkey-api
              securityContext: &locked-down
                allowPrivilegeEscalation: false
                readOnlyRootFilesystem: true
                capabilities:
                  drop: [ALL]
              volumeMounts: &work
                - name: work
                  mountPath: /work
            # Always fetches what KrakenKey holds: it may have renewed on its own.
            - name: download
              image: ghcr.io/krakenkey/cli:v0.9.1
              args: [cert, download, "<id>", --format, fullchain, --out, /work/tls.crt]
              env: *cli-env
              envFrom: *api-key
              securityContext: *locked-down
              volumeMounts: *work
          containers:
            - name: update-secret
              image: alpine/k8s:1.37.4
              command: [bash, -euo, pipefail, -c]
              args:
                - |
                  if cmp -s /work/tls.crt /current/tls.crt; then
                    echo "The Secret already has the current certificate"
                    exit 0
                  fi
                  # "create secret tls" refuses a certificate that doesn't match the key.
                  kubectl create secret tls example-com-tls --dry-run=client -o yaml \
                    --cert=/work/tls.crt --key=/current/tls.key |
                    kubectl apply --server-side --force-conflicts -f -
              env:
                - name: HOME
                  value: /work
              securityContext: *locked-down
              volumeMounts:
                - name: work
                  mountPath: /work
                - name: current
                  mountPath: /current
                  readOnly: true
          volumes:
            - name: work
              emptyDir: {}
            - name: current
              secret:
                secretName: example-com-tls
```

Any image with a shell and `kubectl` works for the last step. The KrakenKey image has neither, which is why it runs on its own first. Pick a `kubectl` within one minor version of your cluster.

A few things are there for a reason:

- **The download step.** When the certificate isn't due, `cert renew --if-due` writes no files. If KrakenKey's own auto-renew got there first, which is the default, or an earlier run was cut off, the new certificate exists but the cluster doesn't have it yet. Downloading every time and comparing covers all of those.
- **`backoffLimit: 0`.** If a renewal fails, the Job fails and stays visible. After a failed renewal, KrakenKey answers `--if-due` with "not due" for some hours, so an automatic retry would succeed without doing anything and hide the failure.
- **The key as a mounted file.** The job compares and checks against the mounted Secret, so its Role doesn't need `get`.
- **`--force-conflicts`.** The Secret was created by `kubectl create`, which the API server records as another owner of the same fields.

Apply both files and start a run by hand:

```bash
kubectl apply -f krakenkey-rbac.yaml -f krakenkey-renew.yaml

kubectl -n web create job --from=cronjob/krakenkey-renew krakenkey-renew-test
kubectl -n web wait --for=condition=complete job/krakenkey-renew-test --timeout=5m
kubectl -n web logs job/krakenkey-renew-test --all-containers
kubectl -n web delete job krakenkey-renew-test
```

If a renewal fails, the first step stops the Job before it touches the Secret, and the current certificate keeps serving. `kubectl -n web get jobs` shows the failed Job, its `renew` container logs the reason, and the next day's run tries again. On the free Starter plan renewal starts 10 days before expiry instead of 30, so look at a failed Job soon.

## 4. Or renew from outside the cluster

The same three steps fit in a script for a scheduled CI job or an admin host. It needs `krakenkey`, `kubectl` and `openssl`, the API key in `KK_API_KEY`, and a kubeconfig:

```bash
#!/usr/bin/env bash
# Renew the KrakenKey certificate when it's due and update the TLS Secret.
# Needs: KK_API_KEY, KUBECONFIG
set -euo pipefail

ID=<id>
NAMESPACE=web
SECRET=example-com-tls

export KK_OUTPUT=json
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
cd "$WORK"

# Renews only inside the plan's renewal window; otherwise a no-op.
krakenkey cert renew "$ID" --if-due --wait --poll-timeout 20m >/dev/null
# Always fetch what KrakenKey holds: it may have renewed on its own.
krakenkey cert download "$ID" --format fullchain --out new.pem >/dev/null

kubectl -n "$NAMESPACE" get secret "$SECRET" -o jsonpath='{.data.tls\.crt}' | base64 -d > current.pem
if cmp -s new.pem current.pem; then
  echo "The Secret already has the current certificate"
  exit 0
fi

# Same public key as the certificate in place, so it fits the key in the Secret.
if [[ "$(openssl x509 -noout -pubkey -in new.pem)" != "$(openssl x509 -noout -pubkey -in current.pem)" ]]; then
  echo "The new certificate was issued for another key; nothing changed" >&2
  exit 1
fi

kubectl -n "$NAMESPACE" patch secret "$SECRET" --type merge \
  -p "{\"data\":{\"tls.crt\":\"$(base64 < new.pem | tr -d '\n')\"}}"
```

The private key isn't written to the runner. The script reads the Secret first, so its Role needs `get` as well:

```yaml
    verbs: [get, patch]
```

That's the last line of the Role in step 3; the ServiceAccount and RoleBinding are the same, and the CronJob and `krakenkey-api` Secret aren't needed. For the kubeconfig, use your cloud's short-lived CI login (OIDC) if it has one, bound to this Role. On a cluster without that, create a token for the ServiceAccount:

```yaml
# krakenkey-token.yaml
apiVersion: v1
kind: Secret
metadata:
  name: krakenkey-renew-token
  namespace: web
  annotations:
    kubernetes.io/service-account.name: krakenkey-renew
type: kubernetes.io/service-account-token
```

```bash
kubectl apply -f krakenkey-token.yaml

SERVER=$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}')
kubectl -n web get secret krakenkey-renew-token -o jsonpath='{.data.ca\.crt}' | base64 -d > ca.crt
TOKEN=$(kubectl -n web get secret krakenkey-renew-token -o jsonpath='{.data.token}' | base64 -d)

( umask 077; export KUBECONFIG=$PWD/krakenkey-renew.kubeconfig
  kubectl config set-cluster web --server="$SERVER" --certificate-authority=ca.crt --embed-certs
  kubectl config set-credentials krakenkey-renew --token="$TOKEN"
  kubectl config set-context web --cluster=web --user=krakenkey-renew --namespace=web
  kubectl config use-context web )
```

Store the file as a CI secret and delete your copy. The token doesn't expire: deleting the `krakenkey-renew-token` Secret revokes it. On GitHub Actions, the [KrakenKey action](/docs/integrations/github-actions/) can do the renewal and download instead of the CLI.

Check what the ServiceAccount may do, whichever way you run the job:

```bash
SA=system:serviceaccount:web:krakenkey-renew
kubectl -n web auth can-i patch secret/example-com-tls --as=$SA   # yes
kubectl -n web auth can-i patch secret/krakenkey-api --as=$SA     # no
kubectl -n web auth can-i list secrets --as=$SA                   # no
```

## Renew with a new key

The daily job keeps the same private key. To replace the key as well, run this from your workstation, for example once a year:

```bash
mkdir -p -m 0700 example-com-new-key && cd example-com-new-key

krakenkey cert renew <id> --new-key --wait &&
  kubectl -n web create secret tls example-com-tls --dry-run=client -o yaml \
    --cert=example.com.fullchain.crt --key=example.com.key |
  kubectl apply --server-side --force-conflicts -f - &&
  rm example.com.key
```

The certificate and key change in one write, so controllers never see a pair that doesn't match. If the renewal is cut off, run it again in the same directory: the new key waits in `example.com.key.pending` until its certificate is there, and the Secret keeps the old pair until then. Don't add `--new-key` to the CronJob. Its files are gone after each run, so a run that's cut off would lose the only copy of the new key.

If the old key may have leaked, a renewal isn't enough, because the old certificate stays valid. Issue a new certificate with `cert issue` as in step 1, put it in the Secret with the same `kubectl create ... | kubectl apply` command as above, and change the ID in the job. Then revoke the old one with `krakenkey cert revoke <old id> --reason 1` (key compromise).

## 5. Verify what's served

```bash
for h in example.com www.example.com; do
  echo | openssl s_client -connect "$h:443" -servername "$h" -verify_return_error 2>/dev/null \
    | openssl x509 -noout -subject -enddate
done
```

Each name should show the KrakenKey certificate's subject and expiry. To be told when one doesn't, including when the job has stopped running, add the hostnames as [monitored endpoints](/docs/cli/commands/#krakenkey-endpoint). For hosts only reachable on your network, assign a connected probe running inside it.

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| The pod stays in `Init:0/2` | `kubectl -n web describe pod` says why. `secret "example-com-tls" not found` means step 1 was skipped or the Secret was deleted; the job updates it but can't create it. |
| `tls: private key does not match public key`, or the script says the certificate was issued for another key | The certificate was renewed with a new key that isn't in the Secret, for example because a new-key renewal was cut off. Run [Renew with a new key](#renew-with-a-new-key) again. |
| `secrets "example-com-tls" is forbidden` | The Role doesn't cover this Secret: check `resourceNames` and the namespace, and `get` for the script outside the cluster. |
| The Secret goes back to an older certificate | Something else manages it too. Leave it out of Argo CD or Flux, and remove any `cert-manager.io` annotation from the Ingress or Gateway. |
| The Secret is new but the old certificate is served | A pod has the Secret mounted and needs a reload, or another Secret covers the same name in the same controller. |
| Issuance fails on the challenge | Run `krakenkey domain check example.com www.example.com`, or `dig CNAME _acme-challenge.example.com +short`, which should return `example-com.acme.krakenkey.io.` `krakenkey cert show <id>` gives the failure reason. |
