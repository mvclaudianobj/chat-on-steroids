# Chat Marks 2.1.53 — P2 packaging notice verification gap

**Scope:** follow-up for packaging/release QA; this is **not** release approval.

`npm run verify:notices` invokes the notice generator with `--check` plus
native-source validation. It verifies installed production dependencies and
the associated license/source inputs, but **does not compare** the generated
`THIRD-PARTY-NOTICES.txt` against the notice file included in the distributed
installer or portable package. The generator intentionally does not write
the output when `--check` is selected.

**Required packaging gate (pending):** after assembling each target
platform/architecture package, verify that the actual staged/distributed
notice inventory is present, corresponds to the dependencies and optional
native libraries shipped for that target, and matches the freshly generated
inventory for that exact package environment. Capture the generated/staged
hashes and package path in the release evidence. Do not treat `--check`
alone as evidence that the final package contains matching notices.

The packaging pipeline already regenerates the inventory; this note records
the missing **comparison against the distributed artifact**. No packaging
scripts, release branches or published artifacts are changed in this P2.
