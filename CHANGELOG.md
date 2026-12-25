<!-- Copyright 2026 Neural Inverse -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Changelog

## 1.2.0 - 2026-12-26

New methods; nothing existing changed shape. Compute activity needs Sandscale server 67.13.29c
or later.

- Compute activity per UTC day with the vCPU-hours each day used (`sandboxes.computeActivity`,
  `scope` `me` or `organization`).
- Network: the network service (`network`), private networks (`privateNetworks`, and
  `sandboxes.joinPrivateNetwork` / `leavePrivateNetwork`), the network of a sandbox and its
  refused hosts (`sandboxes.network`, `addHosts`, `removeHost`) and the organization egress
  policy (`egress`).
- Parallel work: many boxes at once (`sandboxes.createMany`) and `parallel` for fan out, wait and
  test shards.
- Bytes: downloads, event streams and uploads (`blobs`; `sandboxes.uploadLink`, `fillUploadLink`,
  `uploadFolder`).
- Sandbox services (`sandboxes.services`, `setServices`), opening a sandbox (`open`), waiting for a
  restore (`waitRestored`), publishing through git (`gitPublish`) and the repositories a source
  connection offers (`sourceAvailableRepositories`).
- Public preview status and policy (`publicPreviewStatus`, `publicPreviewPolicy`,
  `setPublicPreview`).
- Issue trackers and Discord from a sandbox (`issueTrackers`, `linkIssue`, `issueLinks`,
  `unlinkIssue`, `discordConnections`, `discordChannels`, `postDiscordMessage`).
- Build hosts: run commands on a lease host in the background and read their output.
- Workstations: a wake answers `waking` instead of timing out (`wake`).

## 1.1.0 - 2026-12-13

New methods; nothing existing changed shape.

- A sandbox handle: `sandboxes.start` and `connect` return a handle with `files`, `commands` and
  `sessions`, `isRunning`, `kill`, `setTimeout`, `previewUrl`, `metrics`, `fork` and `listForks`.
  File operations: `read`, `readStream`, `write`, `writeStream`, `writeFiles`, `list`, `stat`,
  `exists`, `remove`, `rename`, `makeDir`. `commands.start` returns a `CommandHandle` (`wait`,
  `kill`, `output`, `view`).
- Interactive sessions on a PTY or pipes with standard input open (`sessions`), and browser
  tickets for the live view of a session (`sessionTicket`).
- Several commands at once in one sandbox: `commands.runBatch` and `commands.batch`.
- Output views of a run: tail, head, range, search and errors, with numbered lines.
- Test results as data from a finished run or a report file (`testResults`).
- Templates built from a Dockerfile: `templates.build`, `buildStatus`, `buildLogs`, `waitForBuild`.
- Git through the source connection of the organization: `box.git.grant`, `grants`, `end`,
  `pullRequest`.
- Clone a repository into a sandbox through a source connection (`sandboxes.gitClone`).
- Remote Desktop into a workstation (`workstations.remoteDesktop`).
- A monthly spend cap per connected AI agent (`agentPermissions.connectorSpendCap`, `setConnectorSpendCap`,
  `removeConnectorSpendCap`).
- Sandbox activity per day (`sandboxes.activity`).
- Fork a running sandbox into several, and fork one for a teammate.
  Fork for a teammate requires Sandscale server 67.12.
- Notices on run results (session ending, timeouts, memory, disk, egress refusals, spend caps).
- Grow the disk of a running sandbox (`growDisk`), team preview links (`createPreviewLink`),
  workstations, agent approvals and connectors (`agentPermissions`), workstation limits in the
  capabilities answer, and `ready` on new object storage access keys.
- Regions: `client.regions()`; a `421 wrong_region` is followed once and remembered; an unknown
  region names the regions there are.

## 1.0.0 - 2026-11-18

First public release of @sandscale/sdk under the Apache-2.0 licence: sandboxes (create, run with live
output, logs, files, pause, resume, snapshot, stop, list), ports, preview links and SSH,
organization snapshots, templates and sandbox policy, webhooks with a signature verifier,
run traces and OTLP export, object storage, workspaces, build hosts, lab hosts, Agent Cloud
tasks and the account (plan, usage, regions, API keys), with typed errors for every coded API
error, a region per client and per call, and retries of safe calls only.
