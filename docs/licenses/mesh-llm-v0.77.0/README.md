# Mesh-LLM v0.77.0 — supply-chain and license gate

Status: **NOT CLEARED FOR INSTALLATION OR EXECUTION**.

## Exact artifact pinned by Chat Marks

- Upstream project: <https://github.com/Mesh-LLM/mesh-llm>
- Upstream tag: `v0.77.0`
- Upstream source revision reported by the official packaging release:
  `4ae1ace57dbbe28d0c3d10a05ee542328e8e64e7`
- Artifact: `mesh-llm-v0.77.0-x86_64-unknown-linux-gnu.tar.gz`
- SHA-256 pinned in `src/main/mesh-llm.ts`:
  `775ee7611a99da18b14cb2eebe81a8e278b83809273ea70a27c898304fc12940`

The official `Mesh-LLM/mesh-packaging` release `packaging-v0.77.0`
identifies the source revision above and publishes 49 release assets. The
packaging repository documents SPDX SBOMs, provenance records, checksums and
artifact attestations as outputs of its packaging release process:

- <https://github.com/Mesh-LLM/mesh-packaging/releases/tag/packaging-v0.77.0>
- <https://github.com/Mesh-LLM/mesh-packaging>

## Why this is not yet an attestation

The public packaging release exposes **11 SPDX-2.3 SBOMs for downstream
native packages** (three Arch variants and eight Ubuntu variants), plus
package-specific `*.upstream-provenance.json` records, package checksums, an
aggregate `provenance.json`, and `SHA256SUMS`. It does not publish an SPDX SBOM
whose subject is the exact upstream `.tar.gz` pinned by Chat Marks.

The packaging workflow generates each SPDX document from the native package
with Syft and verifies that the SPDX file/package subject name and SHA-256
match that exact package. Its upstream archive step verifies the upstream
archive against its official checksum sidecar, validates the product manifest,
and records archive name, flavor, archive SHA-256, source URL, version, host
digest and runtime digest in `upstream-provenance.json`. The packaging release
then aggregates package subjects and attests those package hashes. These are
useful chain-of-custody records, but the SBOM and release attestation subjects
are the downstream package files, not the upstream tarball itself.

The official GitHub Release API metadata reports the target tarball as
68,655,107 bytes with SHA-256
`775ee7611a99da18b14cb2eebe81a8e278b83809273ea70a27c898304fc12940`.
The official sidecar asset exists, but its contents were not downloaded or
independently parsed. The GitHub artifact-attestation lookup by this tarball
digest returned HTTP 404. The asset's metadata digest is therefore recorded
as publisher-reported evidence, not as a locally recomputed digest.

The SBOM files and provenance sidecars were not downloaded, and the tarball
was not downloaded or inspected, as explicitly prohibited. Their published
asset names, sizes and GitHub API digests were read from release metadata only.

Consequently no SPDX document is fabricated or copied from a different
distribution lane. No transitive Rust/native library license is inferred
from the top-level project's license. A top-level Apache-2.0 declaration is
not a substitute for the license inventory of the exact executable bundle.

## Enforcement

`MeshLlmModule` receives `supplyChainVerified() === false` in production.
Install, update, start and restart are rejected; module status reports unsupported so
the renderer disables the controls. Unit fixtures may inject a verified
attestation to test the otherwise isolated code paths. Do not change the
production gate to `true` until all of the following are committed here:

1. The exact upstream tarball SHA-256 is independently verified against the
   official release checksum/attestation.
2. An SPDX SBOM describes that exact tarball (or a provenance chain proves
   the SBOM's subject and all included executable/native payloads).
3. Every transitive native/runtime component has an identified SPDX license
   and required NOTICE/attribution text; incompatible or unclear terms block
   distribution.
4. The SBOM and provenance checksums/signatures and source revision are
   retained in this directory and referenced from `THIRD-PARTY-NOTICES.txt`.

No Mesh binary, archive, model, installer, GPU or daemon was used to prepare
this record. The only external reads were public GitHub release/repository
metadata and raw source files for workflow logic and project license metadata.
