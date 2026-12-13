# Docs MCP Server Helm chart

This chart deploys one unified Docs MCP Server container. It does not deploy the distributed worker, MCP, and web topology from `docker-compose.yml`.

## Install

The chart deploys the published `ghcr.io/arabold/docs-mcp-server` image, tagged
with the chart's `appVersion`, which each release sets to its own version. Set
`image.tag` for another version, or `image.digest` to pin an immutable build.
Private registries require `imagePullSecrets`; both the Deployment and the Helm
test Pod use these secrets. Run from the repository root:

```bash
helm upgrade --install docs-mcp ./deployment/helm/docs-mcp-server \
  --namespace docs-mcp --create-namespace
```

The default release creates persistent claims for `/data` and `/config` and exposes port 6280 through a ClusterIP Service. Run the smoke test after the workload becomes ready:

```bash
helm test docs-mcp --namespace docs-mcp
```

## Names

Resources take the release name, so release `docs-mcp` creates the Deployment
`docs-mcp` and the claims `docs-mcp-data` and `docs-mcp-config`. A release name
that neither contains nor begins the chart name gets the chart name appended,
so release `prod` gives `prod-docs-mcp-server`. `nameOverride` or
`fullnameOverride` replaces the name exactly, without the release name.

## Storage

Use existing claims when storage is provisioned separately:

```yaml
dataPersistence:
  existingClaim: docs-mcp-data
configPersistence:
  existingClaim: docs-mcp-config
```

Set either persistence block's `enabled` value to `false` to use an ephemeral `emptyDir`. Mounted volumes replace the permissions built into the image. On Kubernetes the pod runs as the image's `node` user (uid 1000, gid 1000) with `fsGroup: 1000`, so storage drivers that support ownership management make fresh volumes writable for it. Storage drivers that do not need pre-provisioned permissions. On OpenShift, see [OpenShift](#openshift).

### NFS persistent volumes

NFS preserves the ownership and mode configured on the server. A PVC bound to
an existing NFS PV therefore keeps the export directory's numeric UID, GID, and
permissions; mounting it over `/data` or `/config` hides the permissions from
the container image. Kubernetes `fsGroup` ownership changes are not reliable
for NFS, and a root init container may still be blocked by `root_squash`.

Inspect the mounted directory and the pod identity:

```bash
oc exec <pod> -- id
oc exec <pod> -- stat -c '%A %a %u:%g %n' /data
```

When the export is group-writable, grant the pod that existing numeric GID
through the generic pod security context. For example, an export owned by GID
`1000000` with mode `0770` uses:

```yaml
podSecurityContext:
  supplementalGroups:
    - 1000000
```

The number is an installation value, not an image or chart default. OpenShift's
default `restricted-v2` SCC permits requested supplemental groups, but cluster
administrators may install stricter policies. Recreate the pod after changing
the value, then verify that `id` includes the export GID and that a direct write
succeeds:

```bash
oc exec <pod> -- id
oc exec <pod> -- sh -c 'touch /data/write-test && rm /data/write-test'
```

If the group is present but the write still fails, prepare the export on the
NFS server with a writable owner/group and compatible SELinux/export settings.
There is no safe universal GID to hard-code because independently provisioned
NFS exports can use different groups.

An `extraVolumeMount` targeting `/data` or `/config` replaces the chart-managed
mount and claim for that path. This allows one volume, including one PVC, to
back both paths:

```yaml
extraVolumes:
  - name: storage
    persistentVolumeClaim:
      claimName: docs-mcp-storage
extraVolumeMounts:
  - { name: storage, mountPath: /data, subPath: data }
  - { name: storage, mountPath: /config, subPath: config }
```

Disabled resources only require their enablement flag; their remaining settings
can be omitted:

```yaml
serviceAccount:
  enabled: false
ingress:
  enabled: false
route:
  enabled: false
```

For backward compatibility, `serviceAccount.create: false` also disables service
account creation. When disabled, the Deployment uses the namespace's `default`
service account and ignores any configured name.

The unified server runs one embedded worker against a SQLite store. The chart
requires `replicaCount: 1` and uses `Recreate` upgrades so two workers do not
overlap and ReadWriteOnce volumes can detach before the replacement starts.
Upgrades briefly interrupt service.

## OpenShift

Install with `openshift.enabled: true`:

```bash
helm upgrade --install docs-mcp ./deployment/helm/docs-mcp-server   --namespace docs-mcp --create-namespace --set openshift.enabled=true
```

The pod then leaves `runAsUser`, `runAsGroup`, and `fsGroup` unset, so the
`restricted-v2` SCC assigns a uid from the namespace's range. That uid always
runs in group 0. The image's `/data` and `/config` belong to group 0 with the
owner's permissions. The SCC also assigns an `fsGroup` from the namespace's
range, which makes volumes that support ownership management writable. NFS is
the exception; see [NFS persistent volumes](#nfs-persistent-volumes).

The chart uses `readOnlyRootFilesystem: true`, requires a non-root process,
drops all capabilities, and disables privilege escalation. It mounts writable
volumes at `/data`, `/config`, `/tmp`, and `/home/node`, and sets `HOME` to
`/home/node` because an assigned uid has no home directory of its own.

| Path | Purpose |
| --- | --- |
| `/data` | SQLite database and application data |
| `/config` | Application and Chromium configuration |
| `/home/node` | Home-relative caches |
| `/tmp` | Temporary files and browser profiles |

Enable an OpenShift Route with:

```yaml
route:
  enabled: true
  host: docs-mcp.apps.example.com
  tls:
    enabled: true
    termination: edge
    insecureEdgeTerminationPolicy: Redirect
```

Only edge TLS termination is supported: the server's backend port speaks HTTP.
Passthrough and re-encrypt routes require a TLS-enabled backend.

## Extra resources

`extraResources` accepts additional Kubernetes objects and evaluates Helm expressions in the release context:

```yaml
extraResources:
  - apiVersion: v1
    kind: ConfigMap
    metadata:
      name: '{{ include "docs-mcp-server.fullname" . }}-extra'
    data:
      example: value
```

This is an administrator-controlled escape hatch. The chart cannot validate the semantics or security of arbitrary resources.

## Local documents

Mount a document source with `extraVolumes` and `extraVolumeMounts`, then add that in-container path to `DOCS_MCP_SCRAPER_SECURITY_FILE_ACCESS_ALLOWED_ROOTS`. The default `$DOCUMENTS` token refers to the runtime user's `Documents` directory and usually does not resolve in a container.
