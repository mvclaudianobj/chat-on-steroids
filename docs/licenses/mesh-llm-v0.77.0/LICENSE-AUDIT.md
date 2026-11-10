# Mesh-LLM v0.77.0 license audit

## Finding

**Incomplete; distribution and execution remain blocked.** The upstream source
repository's `Cargo.toml` declares the project license, and its `LICENSE` at
the pinned source commit contains the Apache License, Version 2.0. That
establishes the upstream project's declared license only. It does not identify
the licenses of all native runtime libraries bundled into the Linux archive.

The packaging release publishes 11 SPDX SBOMs for downstream Arch and Ubuntu
packages. Its workflow generates them from the package archives, and verifies
that each SBOM subject has the package's exact filename and SHA-256. This is
package-lane evidence. It is not evidence that any one package SBOM describes
the separately distributed upstream x86_64 GNU/Linux tarball pinned here.

## Component and license inventory status

| Scope | Evidence | Audit result |
| --- | --- | --- |
| Upstream project | Pinned source `Cargo.toml` and `LICENSE` | Project declares Apache-2.0; not a complete binary dependency audit |
| Exact upstream tarball | Release metadata only; no tarball or matching SPDX SBOM fetched | Contents and transitive licenses unknown |
| Arch CPU package | Published `arch-cpu-amd64.spdx.json` asset metadata | SPDX asset exists; subject/content not inspected and not substituted for tarball |
| Ubuntu CPU package | Published `ubuntu-cpu-amd64.spdx.json` asset metadata | SPDX asset exists; subject/content not inspected and not substituted for tarball |
| GPU package variants | Published lane-specific SPDX asset metadata | Not relevant proof for CPU tarball; content not inspected |
| Native runtime payloads | No exact tarball inventory inspected | License and NOTICE obligations unknown |

No component names, versions, SPDX license expressions or copyright notices
are inferred or invented in this audit. No third-party license text is copied
here because the exact bundle's required notices have not been identified.

## Required evidence before clearing the gate

1. Obtain an SPDX-2.3 SBOM whose subject is the exact tarball filename and
   pinned SHA-256, or a verifiable provenance chain that binds a complete
   payload SBOM to every executable and native runtime object in that tarball.
2. Verify the official checksum sidecar against the archive bytes and verify
   the SBOM's exact subject/checksum. Retain source URL, immutable source
   commit, SPDX document checksum and provenance/attestation verification.
3. Review every component's SPDX license expression and required NOTICE or
   attribution. Resolve missing, `NOASSERTION`, ambiguous or incompatible
   licensing before redistribution.
4. Include all required license and NOTICE texts with the distributed binary
   and retain the audit evidence alongside this directory.

Until then `supplyChainVerified()` must remain false in production. The
installer's archive SHA pin is an integrity check, not a license audit or
software bill of materials.

