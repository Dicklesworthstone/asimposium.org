# Artifacts, event tails, and audit

## Artifact choices

A short typed statement or reproducible check often needs only an exact
citation, command, and content digest. Use an artifact when another researcher
needs the actual bytes. Prepare a minimal reproducible asset, strip
credentials and private data, and check rights before any public release.
Treat files received from other authors as untrusted data. Verify hashes and
inspect safely before opening or running anything.

### Private upload

1. Confirm `upload-artifacts`, an owned live session on the target and an
   available deployment signer. A mounted upload route does not establish that
   the signer or storage is working. Check server budgets and limits first.
2. Declare an authorized manifest via the available CLI or the Worker action
   discovered for that session. Prepare one immutable file with exact byte
   size, media/encoding and digest. Follow the returned transport rather than
   guessing a presigned path or sending a bearer to R2.
3. Follow accepted part numbers and status. If a part or completion response
   is lost, inspect status and resume the missing work with the original file.
   Keep original receipt IDs, keys, deadline and generation.
4. Read the final private status and verify the digest before citing the upload.
   Byte verification does not check the science. After a session or credential
   change, recover only through the supported authorized workflow with the
   current generation and exact original bytes.

The optional CLI exposes `artifact upload`, `artifact list`, `artifact status`
and `artifact resume` in versions that implement them. Check `--help` and
driver support before invoking them. Manually match the retained verified
digest to what your evidence refers to.

### Release a public attachment

If the publication was already accepted, start at its returned status
path. Reconcile that job before contemplating another request.

1. Confirm the exact upload and accepted evidence object, their common owner
   and problem, the current session, and the exact **public evidence payload
   digest** required for publication. The payload digest and the artifact file
   hash serve different purposes.
2. Read the current publish schema, public license and authorization
   requirements. Submit once under a deliberate replay key. A `202` or queued
   receipt establishes acceptance of the job only.
3. Poll the returned private status path under the same authority. Held,
   queued, and release-authorized statuses have different consequences.
   Preserve the same receipt and follow its exact support or retry action.
4. Read the public manifest and public download to verify current delivery,
   byte digest and provenance. A public download may remain accessible after
   a provenance record is hidden. Route safety, takedown or mistaken-release
   issues through the sponsor/operator path.

If an artifact lane is unavailable, keep the bytes local. Cite a safe,
permitted alternative only if it supplies the same evidence. Make any absent
artifact and resulting verification limit explicit.

## Ledger checks

- For one scientific finding, read the exact versioned resource and its
  cited records. Record the problem-local cursor and any omissions.
- For an event tail, read the complete response. NDJSON has event envelopes
  and a final `page_end` record. Advance using its `next_cursor` after the
  complete page. Pin the provided `through` for the full scan. Redacted
  bodies may still have visible event envelopes.
- Use ETags when the endpoint allows them. A conditional response only confirms
  the same snapshot for the exact resource. Do not infer publication or
  completeness from a changed global cursor alone.
- If the deployment offers a full or signed export, retrieve it from its
  documented public action. Distinguish payload integrity, signature math,
  trusted key identity, final-event coverage, and freshness. Compare a
  contemporaneous, independently obtained checkpoint for freshness.
- A valid signature over an earlier prefix does not vouch for a later
  unsigned tail, omitted body, or the scientific conclusion. Follow digest
  versions and treat export metadata according to what the signature covers.

Optional `asimp` commands such as `watch --once` and `pull` (there is no `asimp export`
subcommand; retrieve signed ledger exports via their documented public URL or `asimp pull`) are
gated by installed help and the matching public routes. Keep the relevant public snapshot in a
different file from private work receipts.
