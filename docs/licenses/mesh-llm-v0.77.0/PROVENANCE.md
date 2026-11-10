# Mesh-LLM v0.77.0 provenance record

Audit date: 2026-10-31. This record is based on public GitHub API metadata and
source inspection. No release asset bytes were downloaded.

## Upstream source and installer subject

| Field | Publisher-reported value |
| --- | --- |
| Repository | `Mesh-LLM/mesh-llm` |
| Release tag | `v0.77.0` |
| Source commit | `4ae1ace57dbbe28d0c3d10a05ee542328e8e64e7` |
| Asset | `mesh-llm-v0.77.0-x86_64-unknown-linux-gnu.tar.gz` |
| Asset size | `68,655,107` bytes |
| Asset SHA-256 | `775ee7611a99da18b14cb2eebe81a8e278b83809273ea70a27c898304fc12940` |
| Checksum sidecar asset | `mesh-llm-v0.77.0-x86_64-unknown-linux-gnu.tar.gz.sha256` (115 bytes) |
| Release published | `2026-09-28T09:57:39Z` |

Source commit message: `v0.77.0: prepare release source`, dated
`2026-09-28T09:53:32Z`.

## Packaging release

| Field | Value |
| --- | --- |
| Repository | `Mesh-LLM/mesh-packaging` |
| Release tag | `packaging-v0.77.0` |
| Packaging commit | `d004918a26f86f0e040df3ffed3078bfb22a2fe6` |
| Release published | `2026-09-28T10:16:29Z` |
| Release asset count | 49 |
| Aggregate `provenance.json` SHA-256 (GitHub API digest) | `d1e2b97bc251057123ae2bbd5f53e987d1ad0a72244bd9e912fd5013366057e5` |
| `SHA256SUMS` SHA-256 (GitHub API digest) | `9642b647e1ced5598e997a0d95fddc42d4056c30785ce026cc9e3b9ca04bcdaf` |

The 11 package SPDX assets are `arch-cpu-amd64.spdx.json`,
`arch-cuda-13.3.1-amd64.spdx.json`, `arch-vulkan-amd64.spdx.json`,
`ubuntu-cpu-amd64.spdx.json`, `ubuntu-cpu-arm64.spdx.json`,
`ubuntu-cuda-12.9.2-amd64.spdx.json`, `ubuntu-cuda-12.9.2-arm64.spdx.json`,
`ubuntu-cuda-13.1.2-amd64.spdx.json`, `ubuntu-cuda-13.1.2-arm64.spdx.json`,
`ubuntu-rocm-7.0-amd64.spdx.json`, and `ubuntu-vulkan-amd64.spdx.json`.
Each corresponds to a downstream native package build lane. None is identified
as the SPDX subject for the upstream tarball above.

## What the inspected pipeline proves

- `scripts/upstream-archive.ts` parses a single SHA-256 checksum sidecar and
  verifies archive bytes against it before extraction. It validates archive
  members and the product manifest, then writes `upstream-provenance.json`
  with archive name, flavor, archive digest, source URL, version, host digest,
  runtime ID and runtime tree digest.
- `.github/workflows/package-image-row.yml` creates a Syft SPDX-2.3 SBOM for
  each exact downstream native package and calls
  `scripts/verify-sbom-subject.ts` to require a matching package filename and
  SHA-256 subject.
- `scripts/release-evidence.ts` binds each native package, its SBOM and its
  upstream provenance into release evidence; `provenance.json` aggregates the
  native package subjects and their build statements.
- `.github/workflows/images-release.yml` uses
  `actions/attest-build-provenance` with `package-subjects.sha256`. Those
  subjects are native package files, not the upstream tarball.

The GitHub API lookup for an artifact attestation by the upstream tarball
SHA-256 returned HTTP 404 during this audit. This is only the result of that
lookup, not proof that no other attestations exist.

## Evidence boundary

The tarball's digest and size above are publisher-reported GitHub release
metadata. The sidecar, SPDX files, provenance JSON files and aggregate
attestation subjects were not fetched. No local digest recomputation, SPDX
subject inspection, signature verification or cryptographic provenance
verification was performed. Do not present this record as an attestation.

