# Project home draft: evidence and compact opening proposal (2.1.53.1)

## Native browser storage inspection, 2026-11-13

Read-only inspection of a live Chrome `chatgpt.com/g/.../project` page enumerated **names and character counts only**, without emitting draft text, credentials or stored values:

| Storage | Observed key | Value length | What it establishes |
| --- | --- | ---: | --- |
| `localStorage` | `oai/apps/lightweight-web/composerDraft/owner.v2` | 57 | A composer-draft **owner metadata** entry exists. It is not proven to hold the draft text. |
| `localStorage` | `clf-app-draft-hashes-v1` | 3,377 | Chat Marks' own fingerprints, not ChatGPT's draft. |
| `localStorage` | `clf-resume-brief-hashes-v1` | 608 | Chat Marks' earlier resume fingerprints. |
| `sessionStorage` | No key with `draft`, `composer`, `prompt`, `project`, `conversation` or `editor` in its name | — | No matching browser-session key observed. |

The browser also has IndexedDB databases; their **names and versions** were inspected, not records. No database or browser-storage key containing the native draft's exact text has been proven. The native draft may be kept in another store or restored by ChatGPT's server state. Therefore **do not remove `owner.v2`** or any other provider key: deleting owner metadata is not proof of deleting the draft, and may affect the person's own unsent content. Do not clear the origin's site data. The existing exact SHA-256/length and live DOM-lease deletion remain the supported reclamation mechanisms.

If a later live observation identifies the actual native draft record, constrain any removal to that exact record and Project identity: verify the value equals the complete app-inserted text under its recorded fingerprint; verify the current editor and navigation are still app-owned and untouched; remove that one record only; recheck both the record and visible composer. A metadata key alone is never deletion authority. The current evidence does not meet these conditions.

## Why `COS_CONTEXT` varies

`src/shared/user-prompt.ts::prependUserPrompt()` writes `[[COS_CONTEXT:n]]` with **n equal to the current instruction string's UTF-16 length**, not a fixed identifier. `src/main/session/prompt.ts::prepareSessionPrompt()` composes the Chat Marks system prompt, Core tools/capabilities, Skill catalog/selected Skill bodies, local Project identity and `AGENTS.md` (when available), plus optional Brain context and remote-mode instructions. The `fitSessionPrompt` ceiling is 96,000 UTF-16 characters for the whole message, and a long `AGENTS.md` may consume almost all remaining space. Thus a minimal opening may declare ~1,533 characters while another declares ~95,800. The values describe different prepared inputs, not a length calculation defect or constant template.

## Proposed lean mode (not implemented)

Offer an **explicit opt-in** compact opening profile: preserve the Chat Marks identity, current session/project/worktree, exact user request, permission boundaries and resume token/handoff marker in the opening itself; include a short authoritative Core overview plus references to the existing `AGENTS.md`/Skill files for on-demand reading, with their approved paths. Keep actual required selected Skill instructions and externally mandated runtime contracts when necessary. Report the resulting instruction length and whether any file was shortened before sending. Preserve the existing full mode as default until correctness across worker starts, resumed sessions and tool permissions is tested. Never shorten a Resume's exact saved briefing or strip its lineage marker.
